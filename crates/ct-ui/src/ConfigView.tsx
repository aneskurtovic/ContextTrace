/**
 * Config: what Claude Code and Codex load, and the files behind it.
 *
 * Inspecting is always safe. Editing is deliberate: a save first runs a check
 * on the backend, shows the diff, asks for confirmation of anything that can
 * run code or widen permissions, warns about credential-shaped values, and
 * only then writes, after the backend has kept a snapshot of the previous
 * version. The view never sends a path to read or write; every file is named
 * by the target id discovery registered for it.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as api from "./api";
import { CodeEditor, DiffView } from "./ConfigEditor";
import { ConfigFileList, ConfigFileTable, DEFAULT_LIST_PREFS, type ListPrefs } from "./ConfigFileList";
import ConfigOverview, { Findings } from "./ConfigOverview";
import { describeChange } from "./configDiff";
import { SHARING_LABEL, configFiles, fileName, homeFolder, parentFolder, pathKey, samePath, shortPath, withImport, type ConfigFile } from "./configFiles";
import { hasSummary, summarise } from "./configSummary";
import { renderMarkdown } from "./markdownPreview";
import ProjectPicker from "./ProjectPicker";
import { errorMessage, formatActivity, formatBytes, projectName } from "./format";
import type {
  Agent,
  CliVersion,
  ConfigArtifact,
  ConfigArtifactKind,
  ConfigDocument,
  ConfigEvidence,
  ConfigFileAnalysis,
  ConfigFileFormat,
  ConfigInventory,
  ConfigSaveCheck,
  ConfigSnapshot,
  ConfigTemplate,
  ProjectOption,
  ResolvedConfig,
} from "./types";

/** A request from elsewhere in the app to show a folder, and optionally a file in it. */
export interface ConfigRequest {
  folder: string | null;
  focusPath: string | null;
  request: number;
}

type Panel = "overview" | "all" | "new" | "file";
type EditorMode = "read" | "edit" | "split";

/** What the view remembers between visits. */
interface Prefs {
  agent: Agent;
  mode: EditorMode;
  list: ListPrefs;
}

const PREFS_KEY = "ct.configView";

function readPrefs(): Prefs {
  const fallback: Prefs = { agent: "claude-code", mode: "read", list: DEFAULT_LIST_PREFS };
  try {
    const stored = JSON.parse(window.localStorage.getItem(PREFS_KEY) ?? "{}") as Partial<Prefs> | null;
    const list = stored?.list;
    return {
      agent: stored?.agent === "codex" ? "codex" : "claude-code",
      mode: stored?.mode === "edit" || stored?.mode === "split" ? stored.mode : "read",
      list: {
        groupBy: list?.groupBy && ["type", "place", "when", "none"].includes(list.groupBy) ? list.groupBy : "type",
        sortBy: list?.sortBy && ["load", "name", "tokens"].includes(list.sortBy) ? list.sortBy : "load",
        show: { ...DEFAULT_LIST_PREFS.show, ...list?.show },
        open: { ...list?.open },
      },
    };
  } catch {
    return fallback;
  }
}

/** How long typing must pause before the Markdown preview is parsed again. */
const PREVIEW_DELAY_MS = 200;

/** `value` once it stops changing, or at once when `key` changes. */
function useSettled(value: string, key: string | null, delay: number): string {
  const [settled, setSettled] = useState({ key, value });
  if (settled.key !== key) setSettled({ key, value });
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSettled((current) => current.value === value ? current : { key, value });
    }, delay);
    return () => window.clearTimeout(timer);
  }, [delay, key, value]);
  return settled.key === key ? settled.value : value;
}

/** Unsaved text for one file, with the disk version it started from. */
interface Draft {
  text: string;
  /** Digest the draft is based on; `null` for a file that does not exist yet. */
  base: string | null;
  original: string;
}

interface OpenFile {
  targetId: string;
  label: string;
  format: ConfigFileFormat;
  doc: ConfigDocument;
}

interface Review {
  check: ConfigSaveCheck;
  acknowledged: boolean;
  saving: boolean;
}

interface Notice {
  text: string;
  /** Set after a save, so it can be taken back. */
  undo?: { targetId: string; label: string; snapshotId: string; digest: string };
}

interface Conflict {
  disk: ConfigDocument;
}

const POLL_MS = 3000;
const CHECK_DEBOUNCE_MS = 900;

const TEMPLATE_ABOUT: Partial<Record<ConfigArtifactKind, string>> = {
  instructions: "Read at the start of every session.",
  rule: "Read only when matching files are touched.",
  skill: "Steps the agent follows when a task calls for them.",
  subagent: "A helper with its own instructions that work can be handed to.",
  command: "A prompt you run by typing its name.",
  outputStyle: "How the agent writes its replies.",
  settings: "Permissions, hooks and other settings.",
  mcpConfig: "Servers that give the agent more tools.",
  agentConfig: "Model, approval and other settings.",
  execRules: "Which commands run without asking.",
};

const agentName = (agent: Agent) => (agent === "codex" ? "Codex" : "Claude Code");

function formatOf(path: string): ConfigFileFormat {
  const lower = path.toLowerCase();
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "markdown";
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".toml")) return "toml";
  if (lower.endsWith(".rules")) return "starlark";
  return "text";
}

function isConflict(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { kind?: unknown }).kind === "conflict";
}

export default function ConfigView({ active, request }: { active: boolean; request: ConfigRequest }) {
  const [prefs, setPrefs] = useState(readPrefs);
  const [panel, setPanel] = useState<Panel>("overview");
  const [query, setQuery] = useState("");
  const [project, setProject] = useState<string | null>(null);
  const [subfolder, setSubfolder] = useState<string | null>(null);
  const [projects, setProjects] = useState<ProjectOption[]>([]);
  const [personal, setPersonal] = useState<ConfigInventory | null>(null);
  const [inventory, setInventory] = useState<ConfigInventory | null>(null);
  const [inventoryLoading, setInventoryLoading] = useState(false);
  const [resolved, setResolved] = useState<ResolvedConfig[] | null>(null);
  const [resolving, setResolving] = useState(false);
  const [evidence, setEvidence] = useState<Record<string, ConfigEvidence>>({});
  const [versions, setVersions] = useState<CliVersion[]>([]);
  const [templates, setTemplates] = useState<ConfigTemplate[]>([]);
  const [open, setOpen] = useState<OpenFile | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [newArtifacts, setNewArtifacts] = useState<ConfigArtifact[]>([]);
  const [mode, setMode] = useState<EditorMode>("read");
  const [liveAnalysis, setLiveAnalysis] = useState<ConfigFileAnalysis | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [externalChange, setExternalChange] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [snapshots, setSnapshots] = useState<ConfigSnapshot[] | null>(null);
  const [selectedSnapshot, setSelectedSnapshot] = useState<{ snapshot: ConfigSnapshot; text: string | null } | null>(null);
  const [purgeArmed, setPurgeArmed] = useState<"file" | "all" | null>(null);
  const [newTemplate, setNewTemplate] = useState("");
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pendingFocus = useRef<string | null>(null);
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const preferredMode = useRef(prefs.mode);
  preferredMode.current = prefs.mode;
  const inventoryRequest = useRef(0);
  const resolveRequest = useRef(0);
  const openRequest = useRef(0);

  const agent = prefs.agent;
  const folder = project;
  const resolveFolder = project ? subfolder ?? project : null;

  useEffect(() => {
    try { window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { /* Only the next visit's defaults are lost. */ }
  }, [prefs]);

  // One-time data: CLI versions, templates and the project list.
  useEffect(() => {
    api.configCliVersions().then(setVersions).catch(() => setVersions([]));
    api.configTemplates().then(setTemplates).catch(() => setTemplates([]));
    api.listProjects(undefined, undefined, false)
      .then((options) => setProjects(options.filter((option) => option.path != null)))
      .catch(() => setProjects([]));
  }, []);

  // Requests from the rest of the app: "Config for this folder", "Open in Config".
  useEffect(() => {
    if (request.request === 0) return;
    if (request.folder) {
      setProject(request.folder);
      setSubfolder(null);
      setPanel("overview");
    }
    pendingFocus.current = request.focusPath;
  }, [request]);

  const loadInventory = useCallback(async (quiet = false) => {
    const ticket = ++inventoryRequest.current;
    if (!quiet) setInventoryLoading(true);
    try {
      const [mine, local] = await Promise.all([api.getConfigInventory(null), folder ? api.getConfigInventory(folder) : null]);
      if (ticket === inventoryRequest.current) {
        setPersonal(mine);
        setInventory(local);
      }
    } catch (problem) {
      if (ticket === inventoryRequest.current) setError(errorMessage(problem));
    } finally {
      if (ticket === inventoryRequest.current) setInventoryLoading(false);
    }
  }, [folder]);

  const loadResolved = useCallback(async (quiet = false) => {
    const ticket = ++resolveRequest.current;
    if (!resolveFolder) {
      setResolved(null);
      setEvidence({});
      return;
    }
    if (!quiet) setResolving(true);
    try {
      const next = await api.resolveConfig(resolveFolder);
      if (ticket !== resolveRequest.current) return;
      setResolved(next);
      const ids = [...new Set(next.flatMap((agent) => agent.stack.map((entry) => entry.targetId)))].slice(0, 500);
      if (ids.length) {
        api.configEvidence(resolveFolder, ids)
          .then((items) => {
            if (ticket === resolveRequest.current) setEvidence(Object.fromEntries(items.map((item) => [item.targetId, item])));
          })
          .catch(() => undefined);
      }
    } catch (problem) {
      if (ticket === resolveRequest.current) setError(errorMessage(problem));
    } finally {
      if (ticket === resolveRequest.current) setResolving(false);
    }
  }, [resolveFolder]);

  useEffect(() => { void loadInventory(); }, [loadInventory]);
  useEffect(() => { void loadResolved(); }, [loadResolved]);

  // Files change outside the app, so look again on return rather than ask for a refresh.
  const wasActive = useRef(active);
  useEffect(() => {
    if (!active) {
      wasActive.current = false;
      return;
    }
    const refresh = () => { void loadInventory(true); void loadResolved(true); };
    if (!wasActive.current) refresh();
    wasActive.current = true;
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [active, loadInventory, loadResolved]);

  const draft = open ? drafts[open.targetId] : undefined;
  const text = draft?.text ?? open?.doc.text ?? "";
  const base = draft ? draft.base : open?.doc.digest ?? null;
  const original = draft?.original ?? open?.doc.text ?? "";
  const dirty = draft != null && draft.text !== draft.original;
  const readOnly = open?.doc.editability.kind === "readOnly";
  const canSave = open != null && !readOnly && (dirty || (!open.doc.exists && text.length > 0));

  const openTarget = useCallback(async (targetId: string, label: string, path: string, initial?: string | ((text: string) => string)) => {
    const ticket = ++openRequest.current;
    setError(null);
    setReview(null);
    setConflict(null);
    setExternalChange(false);
    setSelectedSnapshot(null);
    setSnapshots(null);
    setHistoryOpen(false);
    setLiveAnalysis(null);
    setPurgeArmed(null);
    try {
      const doc = await api.readConfig(targetId);
      if (ticket !== openRequest.current) return;
      const format = formatOf(path);
      setOpen({ targetId, label, format, doc });
      setPanel("file");
      setPrefs((current) => current.agent === doc.agent ? current : { ...current, agent: doc.agent });
      const editing = initial != null || !doc.exists || draftsRef.current[targetId] != null;
      const readable = format === "markdown" || hasSummary(doc.kind, format);
      setMode(!readable ? "edit" : editing && preferredMode.current === "read" ? "edit" : preferredMode.current);
      if (initial != null) {
        setDrafts((current) => {
          const existing = current[targetId];
          if (typeof initial === "string") return existing ? current : { ...current, [targetId]: { text: initial, base: doc.digest, original: doc.text } };
          return { ...current, [targetId]: { base: existing ? existing.base : doc.digest, original: existing?.original ?? doc.text, text: initial(existing?.text ?? doc.text) } };
        });
      }
    } catch (problem) {
      if (ticket === openRequest.current) setError(errorMessage(problem));
    }
  }, []);

  // Open the file another view asked for, once it has been discovered.
  useEffect(() => {
    const wanted = pendingFocus.current;
    if (!wanted) return;
    const artifact = [...inventory?.artifacts ?? [], ...personal?.artifacts ?? []].find((item) => samePath(item.path, wanted));
    const entry = resolved?.flatMap((agent) => agent.stack).find((item) => samePath(item.path, wanted));
    const target = artifact ?? entry;
    // Give up only once both lists describe the folder that was asked for.
    const inventoryCurrent = personal != null && (folder == null
      ? inventory == null
      : inventory?.project != null && samePath(inventory.project, folder));
    const resolvedCurrent = !resolveFolder || (resolved != null && resolved.every((agent) => samePath(agent.folder, resolveFolder)));
    if (target) {
      pendingFocus.current = null;
      void openTarget(target.targetId, fileName(target.kind, target.path, "name" in target ? target.name : null), target.path);
    } else if (inventoryCurrent && resolvedCurrent && !inventoryLoading && !resolving) {
      pendingFocus.current = null;
      setNotice({ text: "That file is not one Claude Code or Codex reads for this folder." });
    }
  }, [folder, inventory, inventoryLoading, openTarget, personal, request, resolveFolder, resolved, resolving]);

  const updateText = useCallback((next: string) => {
    if (!open) return;
    setDrafts((current) => {
      const existing = current[open.targetId];
      const startedFrom = existing?.original ?? open.doc.text;
      if (next === startedFrom && open.doc.exists) {
        const { [open.targetId]: _removed, ...rest } = current;
        return rest;
      }
      return { ...current, [open.targetId]: { text: next, base: existing ? existing.base : open.doc.digest, original: startedFrom } };
    });
  }, [open]);

  // Re-analyse while typing, so the frontmatter panel and findings stay current.
  useEffect(() => {
    if (!open || !dirty || readOnly) {
      setLiveAnalysis(null);
      return;
    }
    const targetId = open.targetId;
    const timer = window.setTimeout(() => {
      api.checkConfig(targetId, text, base)
        .then((check) => setLiveAnalysis(check.analysis))
        .catch(() => undefined);
    }, CHECK_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [base, dirty, open, readOnly, text]);

  // Notice changes made outside the editor.
  useEffect(() => {
    if (!active || !open) return;
    const targetId = open.targetId;
    const known = open.doc.digest;
    let stopped = false;
    const timer = window.setInterval(() => {
      api.probeConfig([targetId]).then(async ([probe]) => {
        if (stopped || !probe || probe.error || probe.digest === known) return;
        const pending = draftsRef.current[targetId];
        if (pending && pending.text !== pending.original) {
          setExternalChange(true);
          return;
        }
        const doc = await api.readConfig(targetId);
        if (stopped) return;
        setOpen((current) => current && current.targetId === targetId ? { ...current, doc } : current);
        setNotice({ text: `${open.label} changed on disk and was reloaded.` });
        void loadResolved(true);
      }).catch(() => undefined);
    }, POLL_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [active, loadResolved, open]);

  const showConflict = useCallback(async () => {
    if (!open) return;
    try {
      const disk = await api.readConfig(open.targetId);
      setConflict({ disk });
      setReview(null);
    } catch (problem) {
      setError(errorMessage(problem));
    }
  }, [open]);

  const startReview = useCallback(async () => {
    if (!open) return;
    setBusy(true);
    setError(null);
    try {
      const check = await api.checkConfig(open.targetId, text, base);
      if (check.conflict) {
        await showConflict();
        return;
      }
      setReview({ check, acknowledged: check.security.length === 0, saving: false });
    } catch (problem) {
      setError(errorMessage(problem));
    } finally {
      setBusy(false);
    }
  }, [base, open, showConflict, text]);

  const confirmSave = useCallback(async () => {
    if (!open || !review) return;
    setReview({ ...review, saving: true });
    try {
      const outcome = await api.saveConfig(open.targetId, text, base);
      const doc = await api.readConfig(open.targetId).catch(() => ({ ...open.doc, text, digest: outcome.digest, exists: true }));
      setOpen({ ...open, doc });
      setDrafts((current) => {
        const { [open.targetId]: _saved, ...rest } = current;
        return rest;
      });
      setReview(null);
      setExternalChange(false);
      setNotice({
        text: `Saved ${open.label}.`,
        undo: { targetId: open.targetId, label: open.label, snapshotId: outcome.snapshot.id, digest: outcome.digest },
      });
      if (historyOpen) api.configHistory(open.targetId).then(setSnapshots).catch(() => undefined);
      void loadInventory(true);
      void loadResolved(true);
    } catch (problem) {
      setReview(null);
      if (isConflict(problem)) await showConflict();
      else setError(errorMessage(problem));
    }
  }, [base, historyOpen, loadInventory, loadResolved, open, review, showConflict, text]);

  const undoSave = useCallback(async (undo: NonNullable<Notice["undo"]>) => {
    if (draftsRef.current[undo.targetId]) {
      setError(`Save or discard your edits to ${undo.label} before undoing.`);
      return;
    }
    try {
      await api.restoreConfig(undo.targetId, undo.snapshotId, undo.digest);
      const doc = await api.readConfig(undo.targetId);
      setOpen((current) => current?.targetId === undo.targetId ? { ...current, doc } : current);
      if (historyOpen) api.configHistory(undo.targetId).then(setSnapshots).catch(() => undefined);
      setNotice({ text: `${undo.label} is back to how it was.` });
      void loadInventory(true);
      void loadResolved(true);
    } catch (problem) {
      setError(isConflict(problem) ? `${undo.label} has changed since that save. Use History to go back.` : errorMessage(problem));
    }
  }, [historyOpen, loadInventory, loadResolved]);

  // Messages clear themselves; one that offers Undo stays longer.
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), notice.undo ? 15_000 : 7_000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const discardDraft = useCallback(() => {
    if (!open) return;
    // A file that was never saved has nothing left to show.
    if (!open.doc.exists) {
      setNewArtifacts((current) => current.filter((item) => item.targetId !== open.targetId));
      setPanel("overview");
      setOpen(null);
    }
    setDrafts((current) => {
      const { [open.targetId]: _discarded, ...rest } = current;
      return rest;
    });
    setReview(null);
  }, [open]);

  const useDiskVersion = useCallback(() => {
    if (!open || !conflict) return;
    setOpen({ ...open, doc: conflict.disk });
    setDrafts((current) => {
      const { [open.targetId]: _discarded, ...rest } = current;
      return rest;
    });
    setConflict(null);
    setExternalChange(false);
  }, [conflict, open]);

  const keepMine = useCallback(async () => {
    if (!open || !conflict) return;
    const disk = conflict.disk;
    setOpen({ ...open, doc: disk });
    setDrafts((current) => ({ ...current, [open.targetId]: { text, base: disk.digest, original: disk.text } }));
    setConflict(null);
    setExternalChange(false);
    setBusy(true);
    try {
      const check = await api.checkConfig(open.targetId, text, disk.digest);
      if (check.conflict) {
        await showConflict();
        return;
      }
      setReview({ check, acknowledged: check.security.length === 0, saving: false });
    } catch (problem) {
      setError(errorMessage(problem));
    } finally {
      setBusy(false);
    }
  }, [conflict, open, showConflict, text]);

  const toggleHistory = useCallback(() => {
    if (!open) return;
    const next = !historyOpen;
    setHistoryOpen(next);
    setSelectedSnapshot(null);
    setPurgeArmed(null);
    if (next) api.configHistory(open.targetId).then(setSnapshots).catch((problem) => setError(errorMessage(problem)));
  }, [historyOpen, open]);

  const selectSnapshot = useCallback(async (snapshot: ConfigSnapshot) => {
    if (!open) return;
    try {
      const content = await api.configSnapshot(open.targetId, snapshot.id);
      setSelectedSnapshot({ snapshot, text: content.text });
    } catch (problem) {
      setError(errorMessage(problem));
    }
  }, [open]);

  const restoreSnapshot = useCallback(async () => {
    if (!open || !selectedSnapshot) return;
    setBusy(true);
    try {
      await api.restoreConfig(open.targetId, selectedSnapshot.snapshot.id, open.doc.digest);
      const doc = await api.readConfig(open.targetId);
      setOpen({ ...open, doc });
      setSelectedSnapshot(null);
      setNotice({ text: selectedSnapshot.text == null
        ? `Restored: ${open.label} did not exist then, so it was removed. That is in history too.`
        : `Restored ${open.label}. The version it replaced is in history.` });
      setSnapshots(await api.configHistory(open.targetId));
      void loadInventory(true);
      void loadResolved(true);
    } catch (problem) {
      if (isConflict(problem)) await showConflict();
      else setError(errorMessage(problem));
    } finally {
      setBusy(false);
    }
  }, [loadInventory, loadResolved, open, selectedSnapshot, showConflict]);

  const purge = useCallback(async (which: "file" | "all") => {
    if (purgeArmed !== which) {
      setPurgeArmed(which);
      return;
    }
    setPurgeArmed(null);
    try {
      const count = await api.purgeConfigHistory(which === "file" && open ? open.targetId : null);
      setNotice({ text: `Deleted ${count} saved version${count === 1 ? "" : "s"}.` });
      setSelectedSnapshot(null);
      if (open) setSnapshots(await api.configHistory(open.targetId));
    } catch (problem) {
      setError(errorMessage(problem));
    }
  }, [open, purgeArmed]);

  const openFile = useCallback((file: ConfigFile) => {
    const { artifact } = file;
    if (!file.missing) {
      void openTarget(artifact.targetId, file.name, artifact.path);
      return;
    }
    const template = templates.find((item) => item.agent === artifact.agent && item.kind === artifact.kind &&
      item.scope === artifact.scope && !item.needsName);
    void openTarget(artifact.targetId, file.name, artifact.path, template?.body ?? "");
  }, [openTarget, templates]);

  const createNewFile = useCallback(async (template: ConfigTemplate) => {
    setError(null);
    try {
      const created = await api.newConfigFile(template.id, folder, template.needsName ? newName : null);
      const label = fileName(template.kind, created.path, template.needsName ? newName : null);
      setNewName("");
      if (created.exists) {
        setNotice({ text: "That file already exists, so it was opened instead." });
        await openTarget(created.targetId, label, created.path);
        return;
      }
      // Listed as a draft until it is saved, so it can be found again.
      setNewArtifacts((current) => [...current.filter((item) => item.targetId !== created.targetId), {
        targetId: created.targetId, agent: template.agent, kind: template.kind, scope: template.scope, format: formatOf(created.path),
        path: created.path, label, name: template.needsName ? newName : null, presence: { kind: "missing" }, timing: "notLoaded",
        sharing: "unknown", editability: { kind: "creatable" }, chars: null, lines: null, estimatedTokens: null, placeholder: true,
      }]);
      await openTarget(created.targetId, label, created.path, created.template.body);
    } catch (problem) {
      setError(errorMessage(problem));
    }
  }, [folder, newName, openTarget]);

  const reveal = useCallback(() => {
    if (!open) return;
    api.revealConfig(open.targetId).catch((problem) => setError(errorMessage(problem)));
  }, [open]);

  const browse = useCallback(async () => {
    try {
      const picked = await api.pickConfigFolder(project);
      if (picked) {
        setProject(picked);
        setSubfolder(null);
        setPanel("overview");
      }
    } catch (problem) {
      setError(errorMessage(problem));
    }
  }, [project]);

  const shownResolved = resolved?.find((item) => item.agent === agent) ?? null;
  const files = useMemo(() => configFiles({
    agent, personal, local: inventory, project, resolved: shownResolved, projects,
    drafts: newArtifacts.filter((item) => drafts[item.targetId] != null && (item.scope === "user" || (project != null && pathKey(item.path).startsWith(`${pathKey(project)}/`)))),
  }), [agent, drafts, inventory, newArtifacts, personal, project, projects, shownResolved]);
  const subfolders = useMemo(() => {
    const found = (inventory?.artifacts ?? [])
      .filter((artifact) => artifact.scope === "subdirectory" && artifact.presence.kind !== "missing")
      .map((artifact) => parentFolder(artifact.path));
    return [...new Set(found)].sort();
  }, [inventory]);
  const isUnsaved = useCallback((targetId: string) => drafts[targetId] != null, [drafts]);

  const choices = templates.filter((template) => template.agent === agent && (project != null || !template.relativePath.startsWith("{project}"))
    // A single file that is already there is opened from the list instead.
    && (template.needsName || !files.some((file) => !file.missing && file.artifact.kind === template.kind && file.artifact.scope === template.scope
      && samePath(file.name, template.relativePath.split("/").pop() ?? ""))));
  const chosenTemplate = choices.find((template) => template.id === newTemplate) ?? choices[0];

  const analysis = liveAnalysis ?? open?.doc.analysis ?? null;
  const settledText = useSettled(text, open?.targetId ?? null, PREVIEW_DELAY_MS);
  const summarised = open != null && hasSummary(open.doc.kind, open.format);
  const readable = open != null && (open.format === "markdown" || summarised);
  const shownMode: EditorMode = readable ? mode : "edit";
  const previewHtml = useMemo(
    () => (open?.format === "markdown" && shownMode !== "edit"
      ? renderMarkdown(settledText, { stripComments: open.doc.agent === "claude-code" })
      : ""),
    [open, settledText, shownMode],
  );
  const summary = useMemo(
    () => (open && summarised && shownMode !== "edit" ? summarise(settledText, open.format) : null),
    [open, settledText, shownMode, summarised],
  );
  const change = useMemo(() => (review ? describeChange(original, text) : ""), [original, review, text]);

  const openedFile = open ? files.find((file) => file.artifact.targetId === open.targetId) ?? null : null;
  const seen = open ? evidence[open.targetId] : undefined;
  const skillFiles = openedFile?.artifact.kind === "skill"
    ? files.filter((file) => file.artifact.kind === "skillResource" && pathKey(file.artifact.path).startsWith(`${pathKey(parentFolder(openedFile.artifact.path))}/`))
    : [];
  const facts = open ? [
    openedFile && (openedFile.place === "All projects" ? "Applies to all your projects" : openedFile.place),
    openedFile && !openedFile.missing && (openedFile.skipped ? `Not read: ${openedFile.skipped}`
      : `${openedFile.when}${openedFile.tokens ? `, about ${openedFile.tokens.toLocaleString()} tokens` : ""}`),
    SHARING_LABEL[open.doc.sharing],
    open.doc.lineEnding === "crlf" && "CRLF line endings",
    open.doc.bom && "Byte-order mark",
  ].filter(Boolean).join(" · ") : "";

  const chooseMode = (next: EditorMode) => {
    setMode(next);
    setPrefs((current) => ({ ...current, mode: next }));
  };
  const switchAgent = (next: Agent) => {
    setPrefs((current) => ({ ...current, agent: next }));
    if (panel === "file" || panel === "new") setPanel("overview");
  };
  const chooseProject = (path: string | null) => {
    setProject(path);
    setSubfolder(null);
    setPanel((current) => current === "all" ? "all" : "overview");
  };

  const working = conflict == null && review == null;
  // Text that does not parse has no settings to compare, so it asks for nothing.
  const securityAsk = review != null && review.check.blocked == null && review.check.security.length > 0;

  return (
    <section className="config-view" aria-labelledby="config-heading" hidden={!active}>
      <header className="config-header">
        <h1 id="config-heading">Config</h1>
        <ProjectPicker
          options={projects}
          value={project ? { kind: "path", path: project } : { kind: "any" }}
          onChange={(value) => chooseProject(value.kind === "path" ? value.path : null)}
          onBrowse={() => void browse()}
          ariaLabel="Config project"
          anyLabel="No project, only my files"
          compact
        />
        <div className="config-segment" role="group" aria-label="Agent">
          {(["claude-code", "codex"] as const).map((item) => (
            <button key={item} type="button" aria-pressed={agent === item} onClick={() => switchAgent(item)}>{agentName(item)}</button>
          ))}
        </div>
        <button type="button" className="config-button config-new-button" onClick={() => setPanel("new")}>New file</button>
      </header>

      {error && <div className="config-error" role="alert">
        <span>{error}</span>
        <button type="button" onClick={() => setError(null)} aria-label="Dismiss error">×</button>
      </div>}

      <div className="config-columns">
        <ConfigFileList files={files} prefs={prefs.list} onPrefs={(list) => setPrefs((current) => ({ ...current, list }))}
          query={query} onQuery={setQuery} selected={open?.targetId ?? null} panel={panel} unsaved={isUnsaved} loading={inventoryLoading}
          onOpen={openFile} onOverview={() => setPanel("overview")} onAll={() => setPanel("all")} />

        <div className="config-main">
          {panel === "overview" && <ConfigOverview agentName={agentName(agent)} files={files} resolved={shownResolved} resolving={resolving}
            folderName={project ? projectName(project) : null}
            subfolder={project && subfolders.length > 0 ? <select aria-label="Working folder" value={subfolder ?? ""} onChange={(event) => setSubfolder(event.target.value || null)}>
              <option value="">{projectName(project)}</option>
              {subfolders.map((path) => <option key={path} value={path}>{shortPath(path, null, project)}</option>)}
            </select> : null}
            versions={versions.filter((version) => version.agent === agent)}
            rulesBasis={shownResolved ? [shownResolved.rulesBasis] : personal?.rulesBasis ?? []}
            historyRoot={personal?.historyRoot ?? null}
            onOpen={openFile}
            onOpenGroup={(group) => setPrefs((current) => ({ ...current, list: { ...current.list, groupBy: "type", open: { ...current.list.open, [group]: true } } }))}
            onAddImport={(file, name) => void openTarget(file.artifact.targetId, file.name, file.artifact.path, (current) => withImport(current, name))}
            onPurgeAll={() => void purge("all")} purgeArmed={purgeArmed === "all"} />}

          {panel === "all" && <ConfigFileTable files={files} query={query} title={`All ${agentName(agent)} files`} onOpen={openFile} />}

          {panel === "new" && <form className="config-page config-new" onSubmit={(event) => { event.preventDefault(); if (chosenTemplate) void createNewFile(chosenTemplate); }}>
            <h2>New file for {agentName(agent)}</h2>
            {choices.length === 0 ? <p className="config-muted">Choose a project to add files to it.</p> : <>
              <div className="config-choices" role="radiogroup" aria-label="Type of file">
                {choices.map((template) => <label key={template.id}>
                  <input type="radio" name="config-template" checked={template.id === chosenTemplate?.id} onChange={() => setNewTemplate(template.id)} />
                  <span><strong>{template.label}</strong><small>{TEMPLATE_ABOUT[template.kind]} {template.scope === "user" ? "Applies to all your projects." : template.scope === "projectLocal" ? "Only for you, in this project." : ""}</small></span>
                </label>)}
              </div>
              {chosenTemplate?.needsName && <label className="config-name">Name
                <input type="text" placeholder="release-notes" value={newName} onChange={(event) => setNewName(event.target.value)} />
              </label>}
              <div className="config-actions">
                <button type="submit" className="config-button primary" disabled={!chosenTemplate || (chosenTemplate.needsName && !newName.trim())}>Start writing</button>
                <button type="button" className="config-quiet" onClick={() => setPanel("overview")}>Cancel</button>
                <small>The file is created when you save it.</small>
              </div>
            </>}
          </form>}

          {panel === "file" && open && <div className="config-page config-file" role="region" aria-label="File">
            <div className="config-file-head">
              <div>
                <h2>{open.label}</h2>
                <p>{facts}</p>
                <p className="config-path" title={open.doc.path}>{openedFile?.path ?? shortPath(open.doc.path, homeFolder(personal), project)}</p>
                {seen && seen.sessionsSeen > 0 && <p className="config-evidence" title="Claude Code records files it loads later and the skills it uses. Files read at the start, and Codex’s per-file loading, are not recorded.">
                  Recorded in {seen.sessionsSeen} of {seen.sessionsExamined} recent sessions
                  {seen.invocations > 0 && ` · used ${seen.invocations} time${seen.invocations === 1 ? "" : "s"}`}
                  {seen.lastSeen && ` · last ${formatActivity(seen.lastSeen)}`}
                  {seen.fingerprintMatches === true && " · matches the file now"}
                  {seen.fingerprintMatches === false && " · the file has changed since"}
                </p>}
              </div>
              <div className="config-actions">
                {readable && working && !historyOpen && <div className="config-segment" role="group" aria-label="View as">
                  <button type="button" aria-pressed={shownMode === "read"} onClick={() => chooseMode("read")}>Read</button>
                  <button type="button" aria-pressed={shownMode === "edit"} onClick={() => chooseMode("edit")}>{readOnly ? "Text" : "Edit"}</button>
                  <button type="button" aria-pressed={shownMode === "split"} onClick={() => chooseMode("split")}>Side by side</button>
                </div>}
                {working && open.doc.exists && <button type="button" className="config-quiet" onClick={toggleHistory} aria-expanded={historyOpen}>
                  {historyOpen ? "Close history" : `History${open.doc.snapshots > 0 ? ` (${open.doc.snapshots})` : ""}`}
                </button>}
                {open.doc.exists && <button type="button" className="config-quiet" onClick={reveal}>Show in folder</button>}
              </div>
            </div>
            {open.doc.editability.kind === "readOnly" && <p className="config-readonly-note">Read-only: {open.doc.editability.reason}.</p>}
            {externalChange && working && <div className="config-callout" role="alert">
              <div><strong>This file changed on disk while you were editing it</strong></div>
              <button type="button" className="config-button" onClick={() => void showConflict()}>Compare</button>
            </div>}

            {conflict ? <>
              <div className="config-body config-review" aria-label="Changed on disk">
                <h3>The file on disk changed</h3>
                <p>Something else saved this file after you opened it. Compare the two before deciding.</p>
                <DiffView before={conflict.disk.text} after={text} format={open.format} beforeLabel="On disk now" afterLabel="Your version" />
                <div className="config-actions end">
                  <button type="button" className="config-quiet" onClick={() => setConflict(null)}>Back to editing</button>
                  <button type="button" className="config-button" onClick={useDiskVersion}>Use the version on disk</button>
                  <button type="button" className="config-button primary" onClick={() => void keepMine()}>Keep mine and review</button>
                </div>
              </div>
            </> : review ? <>
              <div className="config-body config-review" aria-label="Review changes">
                <h3>{review.check.unchanged && open.doc.exists ? "No changes to save" : change}</h3>
                {review.check.blocked && <p className="config-blocked" role="alert">Can’t save: {review.check.blocked}.</p>}
                {securityAsk && <div className="config-callout stacked">
                  <strong>These changes can run code or widen what the agent may do</strong>
                  <ul>{review.check.security.map((item, index) => <li key={index}>{item.area}: {item.description}</li>)}</ul>
                </div>}
                {review.check.secrets.length > 0 && <div className={review.check.sharedSecretRisk ? "config-callout stacked bad" : "config-callout stacked"}>
                  <strong>Possible credentials on added lines</strong>
                  <ul>{review.check.secrets.map((secret, index) => <li key={index}>{secret.kind} on line {secret.line}</li>)}</ul>
                  <p>{review.check.sharedSecretRisk
                    ? `This file may reach version control (${SHARING_LABEL[review.check.sharing].toLowerCase()}). Consider an environment variable or a personal file instead.`
                    : "You can still save. This is only a warning."}</p>
                </div>}
                <DiffView unified before={original} after={text} format={open.format}
                  beforeLabel={open.doc.exists ? "On disk" : "(new file)"} afterLabel="After saving" />
                <Findings items={review.check.analysis.diagnostics} />
                <details className="config-details"><summary>What saving does</summary>
                  <ul>{(personal?.disclosure ?? []).map((line) => <li key={line}>{line}</li>)}</ul>
                </details>
              </div>
              <footer className="config-savebar">
                <span>{open.doc.exists ? "The old version stays in history." : "This creates a new file."}</span>
                <button type="button" className="config-quiet" onClick={() => setReview(null)}>Keep editing</button>
                <button type="button" className="config-button primary"
                  disabled={review.saving || review.check.blocked != null || (review.check.unchanged && open.doc.exists)}
                  onClick={() => void confirmSave()}>
                  {review.saving ? "Saving…" : securityAsk ? "Allow and save" : open.doc.exists ? "Save" : "Create file"}
                </button>
              </footer>
            </> : historyOpen && open.doc.exists ? <div className="config-body config-history" aria-label="History">
              {snapshots == null ? <p className="config-muted">Loading…</p> : snapshots.length === 0 ? (
                <p className="config-muted">No earlier versions yet. One is kept every time you save.</p>
              ) : <ul>
                {snapshots.map((snapshot) => <li key={snapshot.id}>
                  <button type="button" className="config-row" aria-pressed={selectedSnapshot?.snapshot.id === snapshot.id} onClick={() => void selectSnapshot(snapshot)}>
                    <span className="config-row-name">{new Date(snapshot.createdAt).toLocaleString()}</span>
                    <span className="config-row-side">before {snapshot.reason} · {snapshot.bytes == null ? "file did not exist" : formatBytes(snapshot.bytes)}</span>
                  </button>
                </li>)}
              </ul>}
              {selectedSnapshot && <>
                <DiffView unified before={open.doc.text} after={selectedSnapshot.text ?? ""} format={open.format}
                  beforeLabel="On disk now" afterLabel={selectedSnapshot.text == null ? "(did not exist)" : "After restoring"} />
                <div className="config-actions end">
                  {dirty && <small>Save or discard your edits before restoring.</small>}
                  <button type="button" className="config-button primary" disabled={busy || dirty || readOnly} onClick={() => void restoreSnapshot()}>
                    {selectedSnapshot.text == null ? "Restore (removes the file)" : "Restore this version"}
                  </button>
                </div>
              </>}
              {snapshots != null && snapshots.length > 0 && <div className="config-actions">
                <button type="button" className="config-button danger" onClick={() => void purge("file")}>
                  {purgeArmed === "file" ? "Confirm: delete this file’s history" : "Delete this file’s history"}
                </button>
              </div>}
            </div> : <>
              <div className={`config-body config-work ${shownMode}`}>
                {shownMode !== "read" && <CodeEditor key={open.targetId} value={text} format={open.format} readOnly={readOnly} onChange={updateText} label={`Edit ${open.label}`} />}
                {shownMode !== "edit" && <div className="config-reading">
                  {analysis?.frontmatter && analysis.frontmatter.length > 0 && <dl className="config-pairs" aria-label="Frontmatter">
                    {analysis.frontmatter.map((field) => <div key={field.key} className={field.known ? undefined : "unknown"}>
                      <dt>{field.key}</dt>
                      <dd>{field.value}{!field.known && <small> {agentName(open.doc.agent)} does not read this field.</small>}</dd>
                    </div>)}
                  </dl>}
                  {open.format === "markdown"
                    // micromark output with raw HTML disabled; images and link targets removed.
                    ? <article className="config-preview" aria-label="Preview" dangerouslySetInnerHTML={{ __html: previewHtml }} />
                    : summary == null ? <p className="config-muted">This is not valid {open.format.toUpperCase()} yet, so it cannot be summarised.</p>
                      : summary.length === 0 ? <p className="config-muted">This file does not set anything yet.</p>
                        : <dl className="config-pairs mono" aria-label="Summary">
                          {summary.map((item, index) => <div key={`${item.label}-${index}`}><dt>{item.label}</dt><dd>{item.lines.map((line, at) => <div key={at}>{line}</div>)}</dd></div>)}
                        </dl>}
                  {skillFiles.length > 0 && <section className="config-siblings"><h3>Also in this skill</h3>
                    <div>{skillFiles.map((file) => <button key={file.artifact.targetId} type="button" className="config-button" title={file.path} onClick={() => openFile(file)}>{file.name}</button>)}</div>
                  </section>}
                </div>}
              </div>
              {analysis && analysis.diagnostics.length > 0 && <div className="config-notes"><Findings items={analysis.diagnostics} /></div>}
              {canSave && <footer className="config-savebar">
                <span>{open.doc.exists ? "Unsaved changes" : "Not created yet"}</span>
                <button type="button" className="config-quiet" onClick={discardDraft}>Discard</button>
                <button type="button" className="config-button primary" disabled={busy} onClick={() => void startReview()}>Review changes</button>
              </footer>}
            </>}
          </div>}

          {notice && <div className="config-toast" role="status">
            <span>{notice.text}</span>
            {notice.undo && <button type="button" className="config-quiet" onClick={() => { const { undo } = notice; setNotice(null); if (undo) void undoSave(undo); }}>Undo</button>}
            <button type="button" className="config-quiet" onClick={() => setNotice(null)} aria-label="Dismiss notice">Close</button>
          </div>}
        </div>
      </div>
    </section>
  );
}
