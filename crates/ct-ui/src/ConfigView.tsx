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
import { renderMarkdown } from "./markdownPreview";
import ProjectPicker from "./ProjectPicker";
import { errorMessage, formatActivity, formatBytes, formatTokens, projectName } from "./format";
import type {
  Agent,
  CliVersion,
  ConfigArtifact,
  ConfigArtifactKind,
  ConfigDiagnostic,
  ConfigDocument,
  ConfigEvidence,
  ConfigFileAnalysis,
  ConfigFileFormat,
  ConfigInventory,
  ConfigLoadStatus,
  ConfigLoadTiming,
  ConfigSaveCheck,
  ConfigScope,
  ConfigSharing,
  ConfigSnapshot,
  ConfigStackEntry,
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

type AgentFilter = "all" | Agent;
type Grouping = "timing" | "scope";
type EditorMode = "preview" | "source" | "split";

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

interface Conflict {
  disk: ConfigDocument;
}

const POLL_MS = 3000;
const CHECK_DEBOUNCE_MS = 900;

const TIMING_ORDER: ConfigLoadTiming[] = ["startup", "startupMetadata", "pathScoped", "lazy", "onDemand", "settings", "notLoaded"];
const TIMING_LABEL: Record<ConfigLoadTiming, string> = {
  startup: "At startup",
  startupMetadata: "Name and description at startup",
  pathScoped: "When matching files are touched",
  lazy: "When the agent works in that folder",
  onDemand: "On demand",
  settings: "Applied by the CLI",
  notLoaded: "Not loaded",
};
const SCOPE_ORDER: ConfigScope[] = ["managed", "system", "plugin", "user", "ancestor", "project", "projectLocal", "subdirectory"];
const SCOPE_LABEL: Record<ConfigScope, string> = {
  managed: "Managed",
  system: "System",
  plugin: "Plugin",
  user: "User",
  ancestor: "Parent folder",
  project: "Project",
  projectLocal: "Project (local)",
  subdirectory: "Subfolder",
};
const KIND_LABEL: Record<ConfigArtifactKind, string> = {
  instructions: "Instructions",
  rule: "Rule",
  autoMemory: "Auto memory",
  agentMemory: "Subagent memory",
  skill: "Skill",
  skillResource: "Skill file",
  subagent: "Subagent",
  command: "Command",
  outputStyle: "Output style",
  settings: "Settings",
  mcpConfig: "MCP servers",
  agentConfig: "Config",
  execRules: "Exec rules",
  hooks: "Hooks",
  appState: "App state",
  managedPolicy: "Managed policy",
};
const SHARING_LABEL: Record<ConfigSharing, string> = {
  tracked: "Tracked by git: shared when committed",
  ignored: "Ignored by git",
  untracked: "Untracked: could be committed",
  personal: "Personal (home folder)",
  noRepository: "Not in a git repository",
  unknown: "Git status unknown",
};

const agentName = (agent: Agent) => (agent === "codex" ? "Codex" : "Claude Code");

function AgentMark({ agent }: { agent: Agent }) {
  return <span className={`agent-mark ${agent}`} aria-label={agentName(agent)}>{agent === "codex" ? "CX" : "CC"}</span>;
}

/** Paths compare without case on Windows and without slash direction anywhere. */
export function samePath(a: string, b: string): boolean {
  const fold = (path: string) => path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return fold(a) === fold(b);
}

function parentFolder(path: string): string {
  const index = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return index > 0 ? path.slice(0, index) : path;
}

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

function statusText(status: ConfigLoadStatus): string {
  switch (status.kind) {
    case "loaded": return "Loaded";
    case "truncated": return `Cut at ${formatBytes(status.keptBytes)}`;
    case "dropped": return "Dropped";
    case "shadowed": return "Shadowed";
    case "ignored": return "Ignored";
  }
}

function statusDetail(status: ConfigLoadStatus): string | undefined {
  switch (status.kind) {
    case "dropped": return status.reason;
    case "ignored": return status.reason;
    case "shadowed": return `Another file wins: ${status.by}`;
    case "truncated": return `Only the first ${formatBytes(status.keptBytes)} are loaded`;
    default: return undefined;
  }
}

function budgetValue(value: number, unit: "bytes" | "lines" | "tokens"): string {
  if (unit === "bytes") return formatBytes(value);
  if (unit === "tokens") return `${formatTokens(value)} tokens`;
  return `${value.toLocaleString()} lines`;
}

function Severity({ diagnostic }: { diagnostic: ConfigDiagnostic }) {
  return <span className={`config-severity ${diagnostic.severity}`}>{diagnostic.severity}</span>;
}

export default function ConfigView({ active, request }: { active: boolean; request: ConfigRequest }) {
  const [scope, setScope] = useState<"global" | "project">("global");
  const [project, setProject] = useState<string | null>(null);
  const [subfolder, setSubfolder] = useState<string | null>(null);
  const [agentFilter, setAgentFilter] = useState<AgentFilter>("all");
  const [grouping, setGrouping] = useState<Grouping>("timing");
  const [projects, setProjects] = useState<ProjectOption[]>([]);
  const [inventory, setInventory] = useState<ConfigInventory | null>(null);
  const [inventoryLoading, setInventoryLoading] = useState(false);
  const [resolved, setResolved] = useState<ResolvedConfig[] | null>(null);
  const [resolving, setResolving] = useState(false);
  const [evidence, setEvidence] = useState<Record<string, ConfigEvidence>>({});
  const [versions, setVersions] = useState<CliVersion[]>([]);
  const [templates, setTemplates] = useState<ConfigTemplate[]>([]);
  const [open, setOpen] = useState<OpenFile | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [mode, setMode] = useState<EditorMode>("split");
  const [liveAnalysis, setLiveAnalysis] = useState<ConfigFileAnalysis | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [externalChange, setExternalChange] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [snapshots, setSnapshots] = useState<ConfigSnapshot[] | null>(null);
  const [selectedSnapshot, setSelectedSnapshot] = useState<{ snapshot: ConfigSnapshot; text: string | null } | null>(null);
  const [purgeArmed, setPurgeArmed] = useState<"file" | "all" | null>(null);
  const [newFileOpen, setNewFileOpen] = useState(false);
  const [newTemplate, setNewTemplate] = useState("");
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pendingFocus = useRef<string | null>(null);
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const inventoryRequest = useRef(0);
  const resolveRequest = useRef(0);
  const openRequest = useRef(0);

  const folder = scope === "project" ? project : null;
  const resolveFolder = scope === "project" && project ? subfolder ?? project : null;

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
      setScope("project");
      setProject(request.folder);
      setSubfolder(null);
    }
    pendingFocus.current = request.focusPath;
  }, [request]);

  const loadInventory = useCallback(async (quiet = false) => {
    const ticket = ++inventoryRequest.current;
    if (scope === "project" && !project) {
      setInventory(null);
      return;
    }
    if (!quiet) setInventoryLoading(true);
    try {
      const next = await api.getConfigInventory(folder);
      if (ticket === inventoryRequest.current) setInventory(next);
    } catch (problem) {
      if (ticket === inventoryRequest.current) setError(errorMessage(problem));
    } finally {
      if (ticket === inventoryRequest.current) setInventoryLoading(false);
    }
  }, [folder, project, scope]);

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

  const draft = open ? drafts[open.targetId] : undefined;
  const text = draft?.text ?? open?.doc.text ?? "";
  const base = draft ? draft.base : open?.doc.digest ?? null;
  const original = draft?.original ?? open?.doc.text ?? "";
  const dirty = draft != null && draft.text !== draft.original;
  const readOnly = open?.doc.editability.kind === "readOnly";
  const canSave = open != null && !readOnly && (dirty || (!open.doc.exists && text.length > 0));

  const openTarget = useCallback(async (targetId: string, label: string, path: string, initial?: string) => {
    const ticket = ++openRequest.current;
    setError(null);
    setReview(null);
    setConflict(null);
    setExternalChange(false);
    setSelectedSnapshot(null);
    setSnapshots(null);
    setLiveAnalysis(null);
    setPurgeArmed(null);
    try {
      const doc = await api.readConfig(targetId);
      if (ticket !== openRequest.current) return;
      const format = formatOf(path);
      setOpen({ targetId, label, format, doc });
      setMode(format === "markdown" ? "split" : "source");
      if (initial != null) {
        setDrafts((current) => current[targetId] ? current : { ...current, [targetId]: { text: initial, base: doc.digest, original: doc.text } });
      }
    } catch (problem) {
      if (ticket === openRequest.current) setError(errorMessage(problem));
    }
  }, []);

  // Open the file another view asked for, once it has been discovered.
  useEffect(() => {
    const wanted = pendingFocus.current;
    if (!wanted) return;
    const artifact = inventory?.artifacts.find((item) => samePath(item.path, wanted));
    const entry = resolved?.flatMap((agent) => agent.stack).find((item) => samePath(item.path, wanted));
    const target = artifact ?? entry;
    // Give up only once both lists describe the folder that was asked for.
    const inventoryCurrent = inventory != null && (inventory.project == null
      ? folder == null
      : folder != null && samePath(inventory.project, folder));
    const resolvedCurrent = !resolveFolder || (resolved != null && resolved.every((agent) => samePath(agent.folder, resolveFolder)));
    if (target) {
      pendingFocus.current = null;
      void openTarget(target.targetId, target.label, target.path);
    } else if (inventoryCurrent && resolvedCurrent && !inventoryLoading && !resolving) {
      pendingFocus.current = null;
      setNotice("That file is not one Claude Code or Codex reads for this folder.");
    }
  }, [folder, inventory, inventoryLoading, openTarget, request, resolveFolder, resolved, resolving]);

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
        setNotice(`${open.label} changed on disk and was reloaded.`);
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
      setNotice(`Saved ${open.label}. The previous version is kept in history.`);
      if (historyOpen) api.configHistory(open.targetId).then(setSnapshots).catch(() => undefined);
      void loadInventory(true);
      void loadResolved(true);
    } catch (problem) {
      setReview(null);
      if (isConflict(problem)) await showConflict();
      else setError(errorMessage(problem));
    }
  }, [base, historyOpen, loadInventory, loadResolved, open, review, showConflict, text]);

  const discardDraft = useCallback(() => {
    if (!open) return;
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
      setNotice(selectedSnapshot.text == null
        ? `Restored: ${open.label} did not exist then, so it was removed. That is in history too.`
        : `Restored ${open.label}. The version it replaced is in history.`);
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
      setNotice(`Deleted ${count} snapshot${count === 1 ? "" : "s"}.`);
      setSelectedSnapshot(null);
      if (open) setSnapshots(await api.configHistory(open.targetId));
    } catch (problem) {
      setError(errorMessage(problem));
    }
  }, [open, purgeArmed]);

  const createFromPlaceholder = useCallback((artifact: ConfigArtifact) => {
    const template = templates.find((item) => item.agent === artifact.agent && item.kind === artifact.kind &&
      item.scope === artifact.scope && !item.needsName);
    void openTarget(artifact.targetId, artifact.label, artifact.path, template?.body ?? "");
  }, [openTarget, templates]);

  const createNewFile = useCallback(async () => {
    const template = templates.find((item) => item.id === newTemplate);
    if (!template) return;
    setError(null);
    try {
      const created = await api.newConfigFile(template.id, folder, template.needsName ? newName : null);
      setNewFileOpen(false);
      setNewName("");
      const label = created.path.split(/[\\/]/).slice(-2).join("/");
      if (created.exists) {
        setNotice("That file already exists, so it was opened instead.");
        await openTarget(created.targetId, label, created.path);
      } else {
        await openTarget(created.targetId, label, created.path, created.template.body);
      }
    } catch (problem) {
      setError(errorMessage(problem));
    }
  }, [folder, newName, newTemplate, openTarget, templates]);

  const reveal = useCallback(() => {
    if (!open) return;
    api.revealConfig(open.targetId).catch((problem) => setError(errorMessage(problem)));
  }, [open]);

  const browse = useCallback(async () => {
    try {
      const picked = await api.pickConfigFolder(project);
      if (picked) {
        setScope("project");
        setProject(picked);
        setSubfolder(null);
      }
    } catch (problem) {
      setError(errorMessage(problem));
    }
  }, [project]);

  const shownAgents = (agent: Agent) => agentFilter === "all" || agentFilter === agent;
  const artifacts = useMemo(
    () => (inventory?.artifacts ?? []).filter((artifact) => agentFilter === "all" || artifact.agent === agentFilter),
    [agentFilter, inventory],
  );
  const groups = useMemo(() => {
    const order: string[] = grouping === "timing" ? TIMING_ORDER : SCOPE_ORDER;
    const keyOf = (artifact: ConfigArtifact) => (grouping === "timing" ? artifact.timing : artifact.scope);
    return order
      .map((key) => ({
        key,
        label: grouping === "timing" ? TIMING_LABEL[key as ConfigLoadTiming] : SCOPE_LABEL[key as ConfigScope],
        items: artifacts.filter((artifact) => keyOf(artifact) === key),
      }))
      .filter((group) => group.items.length > 0);
  }, [artifacts, grouping]);
  const subfolders = useMemo(() => {
    const found = (inventory?.artifacts ?? [])
      .filter((artifact) => artifact.scope === "subdirectory" && artifact.presence.kind !== "missing")
      .map((artifact) => parentFolder(artifact.path));
    return [...new Set(found)].sort();
  }, [inventory]);
  const shownResolved = (resolved ?? []).filter((item) => shownAgents(item.agent));
  const templatesHere = templates.filter((template) =>
    shownAgents(template.agent) && (scope === "project") === template.relativePath.startsWith("{project}"));
  const analysis = liveAnalysis ?? open?.doc.analysis ?? null;
  const previewText = useSettled(text, open?.targetId ?? null, PREVIEW_DELAY_MS);
  const previewHtml = useMemo(
    () => (open?.format === "markdown" && mode !== "source"
      ? renderMarkdown(previewText, { stripComments: open.doc.agent === "claude-code" })
      : ""),
    [mode, open, previewText],
  );

  const projectFilterValue = project ? { kind: "path" as const, path: project } : { kind: "any" as const };

  return (
    <section className="config-view" aria-labelledby="config-heading" hidden={!active}>
      <header className="config-header">
        <div className="config-title">
          <h1 id="config-heading">Config</h1>
          <p>What Claude Code and Codex load, and the files behind it. Token figures are estimates from the files on disk.</p>
        </div>
        <div className="config-scope-bar">
          <div className="config-segment" role="group" aria-label="Config scope">
            <button type="button" aria-pressed={scope === "global"} onClick={() => setScope("global")}>Global</button>
            <button type="button" aria-pressed={scope === "project"} onClick={() => setScope("project")}>Project</button>
          </div>
          {scope === "project" && <>
            <div className="config-project-picker">
              <ProjectPicker
                options={projects}
                value={projectFilterValue}
                onChange={(value) => {
                  if (value.kind === "path") {
                    setProject(value.path);
                    setSubfolder(null);
                  }
                }}
                ariaLabel="Config project"
                anyLabel="Choose a project…"
                compact
              />
            </div>
            <button type="button" className="config-button" onClick={() => void browse()}>Browse…</button>
            {project && subfolders.length > 0 && (
              <select aria-label="Working folder" value={subfolder ?? ""} onChange={(event) => setSubfolder(event.target.value || null)}>
                <option value="">Project root</option>
                {subfolders.map((path) => (
                  <option key={path} value={path} title={path}>{path.slice(project.length).replace(/^[\\/]/, "") || path}</option>
                ))}
              </select>
            )}
          </>}
          <select aria-label="Agent" value={agentFilter} onChange={(event) => setAgentFilter(event.target.value as AgentFilter)}>
            <option value="all">Both agents</option>
            <option value="claude-code">Claude Code</option>
            <option value="codex">Codex</option>
          </select>
          <button type="button" className="config-button" onClick={() => { void loadInventory(); void loadResolved(); }}>Refresh</button>
        </div>
        <p className="config-basis" title="The loading rules were written against these docs. A newer CLI may load files differently.">
          Rules: {(inventory?.rulesBasis ?? []).join(" · ") || "—"}
          {versions.length > 0 && <> · Installed: {versions.map((version) =>
            `${version.program} ${version.version ?? "(not found)"}`).join(", ")}</>}
        </p>
      </header>

      {notice && <div className="config-notice" role="status">
        <span>{notice}</span>
        <button type="button" onClick={() => setNotice(null)} aria-label="Dismiss notice">×</button>
      </div>}
      {error && <div className="config-error" role="alert">
        <span>{error}</span>
        <button type="button" onClick={() => setError(null)} aria-label="Dismiss error">×</button>
      </div>}

      {shownResolved.length > 0 && (
        <div className="config-budgets" aria-label="Budgets">
          {shownResolved.map((agent) => {
            const startup = agent.stack
              .filter((entry) => (entry.timing === "startup" || entry.timing === "startupMetadata") &&
                (entry.status.kind === "loaded" || entry.status.kind === "truncated"))
              .reduce((sum, entry) => sum + entry.estimatedTokens, 0);
            return <div className="config-budget-group" key={agent.agent}>
              <div className="config-budget">
                <span><AgentMark agent={agent.agent} /> At startup</span>
                <strong>~{formatTokens(startup)} tokens</strong>
                <small>estimate</small>
              </div>
              {agent.budgets.map((budget) => {
                const share = budget.limit ? Math.min(1, budget.used / budget.limit) : null;
                return <div className={`config-budget${share != null && share >= 1 ? " over" : share != null && share > 0.8 ? " near" : ""}`}
                  key={budget.label} title={budget.detail}>
                  <span>{budget.label}</span>
                  <strong>{budgetValue(budget.used, budget.unit)}{budget.limit != null && <> / {budgetValue(budget.limit, budget.unit)}</>}</strong>
                  {share != null && <span className="config-budget-bar" aria-hidden="true"><span style={{ width: `${share * 100}%` }} /></span>}
                </div>;
              })}
            </div>;
          })}
        </div>
      )}

      {scope === "project" && !project ? (
        <div className="config-empty">
          <h2>Choose a project folder</h2>
          <p>Pick a project you have sessions for, or browse to any folder, to see what each agent loads there.</p>
          <button type="button" className="config-button primary" onClick={() => void browse()}>Browse…</button>
        </div>
      ) : (
        <div className="config-columns">
          <aside className="config-inventory" aria-label="Configuration files">
            <div className="config-pane-head">
              <h2>{scope === "global" ? "Your files" : projectName(project)}</h2>
              <div className="config-segment small" role="group" aria-label="Group files">
                <button type="button" aria-pressed={grouping === "timing"} onClick={() => setGrouping("timing")}>By load time</button>
                <button type="button" aria-pressed={grouping === "scope"} onClick={() => setGrouping("scope")}>By scope</button>
              </div>
            </div>
            <div className="config-new">
              <button type="button" className="config-button" aria-expanded={newFileOpen} onClick={() => {
                setNewFileOpen(!newFileOpen);
                if (!newTemplate && templatesHere[0]) setNewTemplate(templatesHere[0].id);
              }}>New file…</button>
              {newFileOpen && <form className="config-new-form" onSubmit={(event) => { event.preventDefault(); void createNewFile(); }}>
                <select aria-label="Template" value={newTemplate} onChange={(event) => setNewTemplate(event.target.value)}>
                  {templatesHere.map((template) => <option key={template.id} value={template.id}>
                    {agentName(template.agent)} · {template.label}
                  </option>)}
                </select>
                {templates.find((template) => template.id === newTemplate)?.needsName && (
                  <input aria-label="Name" placeholder="name" value={newName} onChange={(event) => setNewName(event.target.value)} />
                )}
                <button type="submit" className="config-button primary" disabled={!newTemplate}>Start editing</button>
                <small>Nothing is written until you save.</small>
              </form>}
            </div>
            {inventoryLoading && !inventory && <p className="config-muted" role="status">Reading configuration…</p>}
            {inventory && groups.length === 0 && <p className="config-muted">No configuration files found here.</p>}
            {groups.map((group) => (
              <div className="config-group" key={group.key}>
                <h3>{group.label}</h3>
                <ul>
                  {group.items.map((artifact) => {
                    const isOpen = open?.targetId === artifact.targetId;
                    const unsaved = drafts[artifact.targetId] != null;
                    return <li key={`${artifact.agent}:${artifact.targetId}`} className={`config-row${isOpen ? " active" : ""}${artifact.placeholder ? " placeholder" : ""}`}>
                      <button type="button" className="config-row-main" title={artifact.path}
                        aria-current={isOpen ? "true" : undefined}
                        onClick={() => artifact.placeholder ? createFromPlaceholder(artifact) : void openTarget(artifact.targetId, artifact.label, artifact.path)}>
                        <AgentMark agent={artifact.agent} />
                        <span className="config-row-label">{artifact.label}{unsaved && <span className="config-dot" aria-label="unsaved changes"> ●</span>}</span>
                        <small>
                          {grouping === "timing" ? SCOPE_LABEL[artifact.scope] : KIND_LABEL[artifact.kind]}
                          {artifact.estimatedTokens != null && ` · ~${formatTokens(artifact.estimatedTokens)}`}
                          {artifact.editability.kind === "readOnly" && " · read-only"}
                          {artifact.presence.kind === "link" && " · link"}
                        </small>
                      </button>
                      {artifact.placeholder && artifact.editability.kind === "creatable" &&
                        <button type="button" className="config-create" onClick={() => createFromPlaceholder(artifact)}>Create</button>}
                    </li>;
                  })}
                </ul>
              </div>
            ))}
          </aside>

          <main className="config-editor" aria-label="Editor">
            {!open ? (
              <div className="config-empty small">
                <h2>Select a file</h2>
                <p>Files are opened read-and-edit; nothing is written until you review and save.</p>
              </div>
            ) : <>
              <div className="config-file-head">
                <div>
                  <h2 title={open.doc.path}><AgentMark agent={open.doc.agent} /> {open.label}{dirty && <span className="config-dot"> ●</span>}</h2>
                  <small title={open.doc.path}>{open.doc.path}</small>
                  <div className="config-badges">
                    <span>{KIND_LABEL[open.doc.kind]}</span>
                    <span className={`sharing ${open.doc.sharing}`}>{SHARING_LABEL[open.doc.sharing]}</span>
                    {!open.doc.exists && <span className="new">New file</span>}
                    {open.doc.lineEnding === "crlf" && <span>CRLF</span>}
                    {open.doc.bom && <span>BOM</span>}
                    {readOnly && <span className="readonly" title={open.doc.editability.kind === "readOnly" ? open.doc.editability.reason : undefined}>Read-only</span>}
                  </div>
                </div>
                <div className="config-file-actions">
                  {open.format === "markdown" && <div className="config-segment small" role="group" aria-label="Editor mode">
                    {(["preview", "source", "split"] as const).map((item) => (
                      <button key={item} type="button" aria-pressed={mode === item} onClick={() => setMode(item)}>
                        {item === "preview" ? "Preview" : item === "source" ? "Source" : "Split"}
                      </button>
                    ))}
                  </div>}
                  <button type="button" className="config-button" onClick={toggleHistory} aria-expanded={historyOpen}>
                    History{open.doc.snapshots > 0 && ` (${open.doc.snapshots})`}
                  </button>
                  <button type="button" className="config-button" onClick={reveal}>Show in folder</button>
                  {dirty && <button type="button" className="config-button" onClick={discardDraft}>Discard changes</button>}
                  {!readOnly && <button type="button" className="config-button primary" disabled={!canSave || busy} onClick={() => void startReview()}>
                    Review and save…
                  </button>}
                </div>
              </div>
              {readOnly && open.doc.editability.kind === "readOnly" && (
                <p className="config-readonly-note">Read-only: {open.doc.editability.reason}.</p>
              )}
              {externalChange && <div className="config-warning" role="alert">
                <span>This file changed on disk while you were editing it.</span>
                <button type="button" className="config-button" onClick={() => void showConflict()}>Compare</button>
              </div>}

              {conflict ? (
                <div className="config-review" aria-label="Changed on disk">
                  <h3>The file on disk changed</h3>
                  <p>Someone or something else saved this file after you opened it. Compare the two before deciding.</p>
                  <DiffView before={conflict.disk.text} after={text} format={open.format} beforeLabel="On disk now" afterLabel="Your version" />
                  <div className="config-review-actions">
                    <button type="button" className="config-button" onClick={() => setConflict(null)}>Back to editing</button>
                    <button type="button" className="config-button" onClick={useDiskVersion}>Use the version on disk</button>
                    <button type="button" className="config-button primary" onClick={() => void keepMine()}>Keep mine and review…</button>
                  </div>
                </div>
              ) : review ? (
                <div className="config-review" aria-label="Review changes">
                  <h3>Review changes to {open.label}</h3>
                  {review.check.unchanged && <p>No changes to save.</p>}
                  <DiffView before={original} after={text} format={open.format}
                    beforeLabel={open.doc.exists ? "On disk" : "(new file)"} afterLabel="After saving" />
                  {review.check.blocked && <p className="config-blocked" role="alert">Can’t save: {review.check.blocked}.</p>}
                  {review.check.analysis.diagnostics.length > 0 && <ul className="config-findings">
                    {review.check.analysis.diagnostics.map((item, index) => (
                      <li key={`${item.code}-${index}`}><Severity diagnostic={item} /> {item.message}{item.line != null && ` (line ${item.line})`}</li>
                    ))}
                  </ul>}
                  {review.check.security.length > 0 && <div className="config-security">
                    <h4>These changes can run code or widen what the agent may do</h4>
                    <ul>{review.check.security.map((change, index) => <li key={index}><strong>{change.area}:</strong> {change.description}</li>)}</ul>
                    <label>
                      <input type="checkbox" checked={review.acknowledged}
                        onChange={(event) => setReview({ ...review, acknowledged: event.target.checked })} />
                      I understand these changes.
                    </label>
                  </div>}
                  {review.check.secrets.length > 0 && <div className={`config-secrets${review.check.sharedSecretRisk ? " shared" : ""}`}>
                    <h4>Possible credentials on added lines</h4>
                    <ul>{review.check.secrets.map((secret, index) => <li key={index}>{secret.kind} on line {secret.line}</li>)}</ul>
                    <p>{review.check.sharedSecretRisk
                      ? `This file may reach version control (${SHARING_LABEL[review.check.sharing].toLowerCase()}). Consider an environment variable or a personal file instead.`
                      : "You can still save; this is a warning only."}</p>
                  </div>}
                  <ul className="config-disclosure">
                    {(inventory?.disclosure ?? []).map((line) => <li key={line}>{line}</li>)}
                  </ul>
                  <div className="config-review-actions">
                    <button type="button" className="config-button" onClick={() => setReview(null)}>Back to editing</button>
                    <button type="button" className="config-button primary"
                      disabled={review.saving || review.check.blocked != null || !review.acknowledged || (review.check.unchanged && open.doc.exists)}
                      onClick={() => void confirmSave()}>
                      {review.saving ? "Saving…" : open.doc.exists ? "Save" : "Create file"}
                    </button>
                  </div>
                </div>
              ) : (
                <div className={`config-workspace mode-${open.format === "markdown" ? mode : "source"}`}>
                  {analysis?.frontmatter && analysis.frontmatter.length > 0 && (
                    <dl className="config-frontmatter" aria-label="Frontmatter">
                      {analysis.frontmatter.map((field) => <div key={field.key} className={field.known ? "" : "unknown"}>
                        <dt>{field.key}</dt>
                        <dd title={field.known ? undefined : "Not a field this agent reads"}>{field.value}</dd>
                      </div>)}
                    </dl>
                  )}
                  <div className="config-panes">
                    {(open.format !== "markdown" || mode !== "preview") && (
                      <CodeEditor key={open.targetId} value={text} format={open.format} readOnly={readOnly} onChange={updateText} label={`Edit ${open.label}`} />
                    )}
                    {open.format === "markdown" && mode !== "source" && (
                      // micromark output with raw HTML disabled; images and link targets removed.
                      <article className="config-preview" aria-label="Preview" dangerouslySetInnerHTML={{ __html: previewHtml }} />
                    )}
                  </div>
                  {analysis && analysis.diagnostics.length > 0 && <ul className="config-findings">
                    {analysis.diagnostics.map((item, index) => (
                      <li key={`${item.code}-${index}`}><Severity diagnostic={item} /> <code>{item.code}</code> {item.message}{item.line != null && ` (line ${item.line})`}</li>
                    ))}
                  </ul>}
                </div>
              )}

              {historyOpen && <div className="config-history" aria-label="History">
                <div className="config-pane-head">
                  <h3>History</h3>
                  <small>Kept in {inventory?.historyRoot ?? "config-history"}</small>
                </div>
                {snapshots == null ? <p className="config-muted">Loading…</p> : snapshots.length === 0 ? (
                  <p className="config-muted">No earlier versions yet. One is kept every time you save.</p>
                ) : (
                  <ul>
                    {snapshots.map((snapshot) => <li key={snapshot.id}>
                      <button type="button" aria-pressed={selectedSnapshot?.snapshot.id === snapshot.id} onClick={() => void selectSnapshot(snapshot)}>
                        <span>{new Date(snapshot.createdAt).toLocaleString()}</span>
                        <small>before {snapshot.reason} · {snapshot.bytes == null ? "file did not exist" : formatBytes(snapshot.bytes)}</small>
                      </button>
                    </li>)}
                  </ul>
                )}
                {selectedSnapshot && <>
                  <DiffView before={selectedSnapshot.text ?? ""} after={open.doc.text} format={open.format}
                    beforeLabel={selectedSnapshot.text == null ? "(did not exist)" : "Saved version"} afterLabel="On disk now" />
                  <div className="config-review-actions">
                    {dirty && <small>Save or discard your edits before restoring.</small>}
                    <button type="button" className="config-button primary" disabled={busy || dirty || readOnly} onClick={() => void restoreSnapshot()}>
                      {selectedSnapshot.text == null ? "Restore (removes the file)" : "Restore this version"}
                    </button>
                  </div>
                </>}
                <div className="config-review-actions">
                  <button type="button" className="config-button danger" onClick={() => void purge("file")}>
                    {purgeArmed === "file" ? "Confirm: delete this file’s history" : "Delete this file’s history"}
                  </button>
                  <button type="button" className="config-button danger" onClick={() => void purge("all")}>
                    {purgeArmed === "all" ? "Confirm: delete all config history" : "Delete all config history"}
                  </button>
                </div>
              </div>}
            </>}
          </main>

          <aside className="config-stack" aria-label="What loads">
            <div className="config-pane-head">
              <h2>What loads</h2>
              {resolveFolder && <small title={resolveFolder}>in {projectName(resolveFolder)}</small>}
            </div>
            {!resolveFolder ? (
              <p className="config-muted">Choose a project to see what each agent loads when started there, in order.</p>
            ) : resolving && !resolved ? (
              <p className="config-muted" role="status">Resolving…</p>
            ) : shownResolved.map((agent) => (
              <StackPanel key={agent.agent} resolved={agent} evidence={evidence} openId={open?.targetId ?? null}
                onOpen={(entry) => void openTarget(entry.targetId, entry.label, entry.path)} />
            ))}
            {resolveFolder && <p className="config-evidence-note">
              Evidence comes from recent sessions in this folder. Claude Code records files it loads lazily and the
              skills it uses; files loaded at startup, and Codex’s per-file loading, are not recorded, so no evidence
              for them is expected.
            </p>}
          </aside>
        </div>
      )}
    </section>
  );
}

function StackPanel({ resolved, evidence, openId, onOpen }: {
  resolved: ResolvedConfig;
  evidence: Record<string, ConfigEvidence>;
  openId: string | null;
  onOpen: (entry: ConfigStackEntry) => void;
}) {
  const settings = resolved.settings;
  const settingCount = settings.values.length + settings.permissions.length + settings.hooks.length + settings.mcpServers.length;
  return <section className="config-agent-stack" aria-label={`${agentName(resolved.agent)} stack`}>
    <h3><AgentMark agent={resolved.agent} /> {agentName(resolved.agent)}</h3>
    {resolved.stack.length === 0 ? <p className="config-muted">Nothing is loaded from files here.</p> : (
      <ol>
        {resolved.stack.map((entry, index) => {
          const seen = evidence[entry.targetId];
          const problems = entry.imports.filter((edge) => edge.status !== "loaded");
          return <li key={`${entry.targetId}-${index}`} className={`config-stack-entry status-${entry.status.kind}${openId === entry.targetId ? " active" : ""}`}
            style={{ paddingLeft: `${8 + entry.depth * 14}px` }}>
            <button type="button" onClick={() => onOpen(entry)} title={entry.path}>
              {entry.depth > 0 && <span className="config-import-mark" aria-label="imported">↳ </span>}
              <span className="config-row-label">{entry.label}</span>
              <span className="config-stack-tokens">~{formatTokens(entry.estimatedTokens)}</span>
            </button>
            <div className="config-stack-meta">
              <span>{SCOPE_LABEL[entry.scope]}</span>
              <span>{TIMING_LABEL[entry.timing]}</span>
              <span className={`config-status ${entry.status.kind}`} title={statusDetail(entry.status)}>{statusText(entry.status)}</span>
            </div>
            {problems.length > 0 && <ul className="config-import-problems">
              {problems.map((edge) => <li key={`${edge.line}-${edge.written}`}>@{edge.written} (line {edge.line}): {edge.status === "needsApproval" ? "outside the project; Claude asks before loading" : edge.status === "tooDeep" ? "too deeply nested" : edge.status}</li>)}
            </ul>}
            {seen && seen.sessionsSeen > 0 && <p className="config-evidence">
              Recorded in {seen.sessionsSeen} of {seen.sessionsExamined} recent sessions
              {seen.invocations > 0 && ` · used ${seen.invocations} time${seen.invocations === 1 ? "" : "s"}`}
              {seen.lastSeen && ` · last ${formatActivity(seen.lastSeen)}`}
              {seen.fingerprintMatches === true && " · matches the file now"}
              {seen.fingerprintMatches === false && " · the file has changed since"}
            </p>}
          </li>;
        })}
      </ol>
    )}
    {resolved.diagnostics.length > 0 && <ul className="config-findings">
      {resolved.diagnostics.map((item, index) => (
        <li key={`${item.code}-${index}`}><Severity diagnostic={item} /> <code>{item.code}</code> {item.message}
          {item.path && <small title={item.path}> · {item.path.split(/[\\/]/).pop()}{item.line != null && `:${item.line}`}</small>}
        </li>
      ))}
    </ul>}
    {settingCount > 0 && <details className="config-settings">
      <summary>Settings applied ({settingCount})</summary>
      {settings.permissions.length > 0 && <><h4>Permissions</h4><ul>
        {settings.permissions.map((rule, index) => <li key={index}><span className={`config-permission ${rule.list}`}>{rule.list}</span> <code>{rule.rule}</code> <small>{SCOPE_LABEL[rule.scope]}</small></li>)}
      </ul></>}
      {settings.hooks.length > 0 && <><h4>Hooks</h4><ul>
        {settings.hooks.map((hook, index) => <li key={index}>{hook.event}{hook.matcher && ` (${hook.matcher})`}: <code>{hook.target}</code> <small>{SCOPE_LABEL[hook.scope]}</small></li>)}
      </ul></>}
      {settings.mcpServers.length > 0 && <><h4>MCP servers</h4><ul>
        {settings.mcpServers.map((server, index) => <li key={index} className={server.overridden ? "overridden" : ""}>
          {server.name} · {server.transport} · <code>{server.target}</code>{!server.enabled && " · disabled"}
          {server.envKeys.length > 0 && <small> · env: {server.envKeys.join(", ")}</small>}
        </li>)}
      </ul></>}
      {settings.values.length > 0 && <><h4>Values</h4><ul>
        {settings.values.map((value, index) => <li key={index} className={value.overridden ? "overridden" : ""}>
          <code>{value.key}</code> = <code>{value.value}</code> <small>{SCOPE_LABEL[value.scope]}{value.locked && " · locked by policy"}{value.overridden && " · overridden"}</small>
        </li>)}
      </ul></>}
    </details>}
    {resolved.limitations.length > 0 && <ul className="config-limitations">
      {resolved.limitations.map((line) => <li key={line}>{line}</li>)}
    </ul>}
  </section>;
}
