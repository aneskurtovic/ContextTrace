/**
 * How the Config view names, places and groups configuration files.
 *
 * Discovery reports full locations; people recognise a file by its name and
 * by where it applies. Everything here is pure, so the list, the table and
 * the overview agree on what a file is called.
 */
import { projectName } from "./format";
import type {
  Agent,
  ConfigArtifact,
  ConfigArtifactKind,
  ConfigInventory,
  ConfigLoadTiming,
  ConfigSharing,
  ConfigStackEntry,
  ProjectOption,
  ResolvedConfig,
} from "./types";

export type GroupBy = "type" | "place" | "when" | "none";
export type SortBy = "load" | "name" | "tokens";

export interface ConfigFile {
  artifact: ConfigArtifact;
  /** Its place in the selected folder's resolved stack, when it has one. */
  entry: ConfigStackEntry | null;
  name: string;
  /** A short location: `~/…` for the home folder, `project/…` inside it. */
  path: string;
  place: string;
  group: string;
  type: string;
  when: string;
  tokens: number | null;
  missing: boolean;
  /** Why the agent skips this file, if it does. */
  skipped: string | null;
}

const KIND_LABEL: Record<ConfigArtifactKind, string> = {
  instructions: "Instructions",
  rule: "Rule",
  autoMemory: "Memory",
  agentMemory: "Subagent memory",
  skill: "Skill",
  skillResource: "Skill file",
  subagent: "Subagent",
  command: "Command",
  outputStyle: "Output style",
  settings: "Settings",
  mcpConfig: "MCP servers",
  agentConfig: "Settings",
  execRules: "Command rules",
  hooks: "Hooks",
  appState: "App state",
  managedPolicy: "Managed policy",
};

const KIND_GROUP: Record<ConfigArtifactKind, string> = {
  instructions: "Instructions",
  rule: "Instructions",
  settings: "Settings",
  mcpConfig: "Settings",
  agentConfig: "Settings",
  execRules: "Settings",
  hooks: "Settings",
  autoMemory: "Memory",
  agentMemory: "Memory",
  skill: "Skills",
  skillResource: "Skills",
  subagent: "Subagents",
  command: "Commands",
  outputStyle: "Output styles",
  appState: "Managed for you",
  managedPolicy: "Managed for you",
};

const GROUP_ORDER = ["Instructions", "Settings", "Memory", "Skills", "Subagents", "Commands", "Output styles", "Built-in skills", "Managed for you"];
const PLACE_ORDER = ["This project", "Only you, this project", "Parent folder", "All projects", "Plugin", "Built in", "Managed"];
export const WHEN_ORDER = [
  "At the start", "Name and description only", "When matching files are touched",
  "When working in that folder", "When needed", "Applied as settings", "Not read", "Not created",
];
/** Long or rarely edited groups start closed, so the everyday files stay in view. */
const CLOSED_GROUPS = new Set(["Memory", "Skills", "Subagents", "Commands", "Output styles", "Built-in skills", "Managed for you"]);

export const SHARING_LABEL: Record<ConfigSharing, string> = {
  tracked: "In git",
  ignored: "Ignored by git",
  untracked: "Not in git yet, could be committed",
  personal: "Only on this computer",
  noRepository: "Not in a git repository",
  unknown: "Git status unknown",
};

const slashed = (path: string) => path.replace(/\\/g, "/").replace(/\/+$/, "");
const baseName = (path: string) => slashed(path).split("/").pop() ?? path;

/** Paths compare without case on Windows and without slash direction anywhere. */
export function pathKey(path: string): string {
  return slashed(path).toLowerCase();
}

export function samePath(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b);
}

export function parentFolder(path: string): string {
  const index = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return index > 0 ? path.slice(0, index) : path;
}

/** `path` below `root`, or `null` when it is elsewhere. */
function below(path: string, root: string): string | null {
  const full = slashed(path);
  const base = slashed(root);
  return full.toLowerCase().startsWith(`${base.toLowerCase()}/`) ? full.slice(base.length + 1) : null;
}

export function homeFolder(inventory: ConfigInventory | null): string | null {
  const root = inventory?.roots.find((item) => /[\\/]\.(claude|codex|agents)[\\/]*$/.test(item.path));
  return root ? parentFolder(root.path.replace(/[\\/]+$/, "")) : null;
}

export function shortPath(path: string, home: string | null, project: string | null): string {
  const inProject = project ? below(path, project) : null;
  if (inProject != null) return `${projectName(project)}/${inProject}`;
  const inHome = home ? below(path, home) : null;
  return inHome != null ? `~/${inHome}` : slashed(path);
}

export function fileName(kind: ConfigArtifactKind, path: string, name: string | null): string {
  if (kind === "skill") return name || baseName(/skill\.md$/i.test(path) ? parentFolder(path) : path);
  if (kind === "subagent" || kind === "command" || kind === "outputStyle") return name || baseName(path).replace(/\.(md|toml)$/i, "");
  return baseName(path);
}

const encoded = (path: string) => slashed(path).replace(/[^A-Za-z0-9]/g, "-");

/**
 * Which project a Claude memory file belongs to; its folder is an encoded path.
 * The encoding cannot be undone, so a project we do not know keeps the part of
 * the folder name after a parent we do know: a known project's, or the home folder.
 */
export function memoryProject(path: string, projects: ProjectOption[]): string | null {
  const folder = /\/projects\/([^/]+)\/memory\//.exec(slashed(path))?.[1];
  if (!folder) return null;
  const key = folder.toLowerCase();
  const known = projects.flatMap((option) => option.path ? [option.path] : []);
  const owner = known.find((option) => encoded(option).toLowerCase() === key);
  if (owner) return projectName(owner);
  const home = path.replace(/[\\/]\.claude[\\/].*$/, "");
  const parent = [...known.map((option) => parentFolder(slashed(option))), home]
    .map((option) => `${encoded(option)}-`)
    .filter((option) => key.startsWith(option.toLowerCase()) && option.length < folder.length)
    .sort((a, b) => b.length - a.length)[0];
  return parent ? folder.slice(parent.length) : folder;
}

function placeOf(artifact: ConfigArtifact, project: string | null, projects: ProjectOption[]): string {
  if (artifact.kind === "autoMemory") return project ? "This project" : memoryProject(artifact.path, projects) ?? "All projects";
  switch (artifact.scope) {
    case "managed": return "Managed";
    case "system": return "Built in";
    case "plugin": return "Plugin";
    case "user": return "All projects";
    case "ancestor": return "Parent folder";
    case "project": return "This project";
    case "projectLocal": return "Only you, this project";
    case "subdirectory": return (project && below(parentFolder(artifact.path), project)) || "Subfolder";
  }
}

function whenOf(timing: ConfigLoadTiming, missing: boolean, skipped: string | null): string {
  if (missing) return "Not created";
  if (skipped) return "Not read";
  switch (timing) {
    case "startup": return "At the start";
    case "startupMetadata": return "Name and description only";
    case "pathScoped": return "When matching files are touched";
    case "lazy": return "When working in that folder";
    case "onDemand": return "When needed";
    case "settings": return "Applied as settings";
    case "notLoaded": return "Not read";
  }
}

export function skipReason(entry: ConfigStackEntry | null): string | null {
  switch (entry?.status.kind) {
    case "ignored":
    case "dropped": return entry.status.reason;
    case "shadowed": return `another file is used instead: ${entry.status.by}`;
    default: return null;
  }
}

/** A stack can name files the inventory does not, such as imports. */
function fromEntry(entry: ConfigStackEntry, agent: Agent): ConfigArtifact {
  return {
    targetId: entry.targetId,
    agent,
    kind: entry.kind,
    scope: entry.scope,
    format: /\.md$/i.test(entry.path) ? "markdown" : "text",
    path: entry.path,
    label: entry.label,
    name: null,
    presence: { kind: "file", bytes: entry.countedBytes, modified: null },
    timing: entry.timing,
    sharing: "unknown",
    editability: { kind: "editable" },
    chars: null,
    lines: null,
    estimatedTokens: entry.estimatedTokens || null,
    placeholder: false,
  };
}

export interface FileSources {
  agent: Agent;
  /** The person's own files, whatever project is selected. */
  personal: ConfigInventory | null;
  /** The selected project's files. */
  local: ConfigInventory | null;
  project: string | null;
  resolved: ResolvedConfig | null;
  projects: ProjectOption[];
  /** New files that are still only drafts. */
  drafts: ConfigArtifact[];
}

/** Every file one agent uses here, broadest first, each listed once. */
export function configFiles({ agent, personal, local, project, resolved, projects, drafts }: FileSources): ConfigFile[] {
  const home = homeFolder(personal ?? local);
  const stack = resolved?.stack ?? [];
  const entries = new Map<string, ConfigStackEntry>();
  for (const entry of stack) if (!entries.has(pathKey(entry.path))) entries.set(pathKey(entry.path), entry);
  const seen = new Set<string>();
  const files: ConfigFile[] = [];
  const add = (artifact: ConfigArtifact) => {
    const key = pathKey(artifact.path);
    if (artifact.agent !== agent || seen.has(key)) return;
    seen.add(key);
    const entry = entries.get(key) ?? null;
    const missing = artifact.placeholder || artifact.presence.kind === "missing";
    const skipped = missing ? null : skipReason(entry);
    const system = artifact.kind === "skill" && artifact.scope === "system";
    files.push({
      artifact,
      entry,
      name: fileName(artifact.kind, artifact.path, artifact.name),
      path: shortPath(artifact.path, home, project),
      place: placeOf(artifact, project, projects),
      group: system ? "Built-in skills" : KIND_GROUP[artifact.kind],
      type: KIND_LABEL[artifact.kind],
      when: whenOf(entry?.timing ?? artifact.timing, missing, skipped),
      // Settings steer the CLI; their text is never sent to the model.
      tokens: missing || artifact.timing === "settings" ? null : artifact.estimatedTokens ?? (entry?.estimatedTokens || null),
      missing,
      skipped,
    });
  };
  // With a project selected, other projects' memory has no bearing on it.
  for (const artifact of personal?.artifacts ?? []) if (!project || artifact.kind !== "autoMemory") add(artifact);
  for (const artifact of local?.artifacts ?? []) add(artifact);
  for (const entry of stack) add(fromEntry(entry, agent));
  for (const artifact of drafts) add(artifact);
  return files;
}

export interface FileGroup {
  name: string;
  files: ConfigFile[];
  /** Open unless the person closed it. */
  startsOpen: boolean;
}

export function matches(file: ConfigFile, query: string): boolean {
  const wanted = query.trim().toLowerCase();
  return !wanted || file.name.toLowerCase().includes(wanted) || file.path.toLowerCase().includes(wanted);
}

export function groupFiles(files: ConfigFile[], groupBy: GroupBy, sortBy: SortBy): FileGroup[] {
  const sorted = [...files];
  if (sortBy === "name") sorted.sort((a, b) => a.name.localeCompare(b.name));
  if (sortBy === "tokens") sorted.sort((a, b) => (b.tokens ?? 0) - (a.tokens ?? 0));
  if (groupBy === "none") return sorted.length ? [{ name: "Files", files: sorted, startsOpen: true }] : [];
  const order = groupBy === "type" ? GROUP_ORDER : groupBy === "when" ? WHEN_ORDER : PLACE_ORDER;
  const groups = new Map<string, ConfigFile[]>();
  for (const file of sorted) {
    const key = groupBy === "type" ? file.group : groupBy === "when" ? file.when : file.place;
    groups.set(key, [...groups.get(key) ?? [], file]);
  }
  const rank = (name: string) => (order.indexOf(name) + 1 || order.length + 1);
  return [...groups]
    .sort(([a], [b]) => rank(a) - rank(b))
    .map(([name, items]) => ({ name, files: items, startsOpen: groupBy !== "type" || !CLOSED_GROUPS.has(name) }));
}

/** `text` with `@name` near the top, below its title when it has one. */
export function withImport(text: string, name: string): string {
  if (text.split("\n").some((line) => line.trim() === `@${name}`)) return text;
  const title = /^# .*\n+/.exec(text);
  return title ? `${title[0].trimEnd()}\n\n@${name}\n\n${text.slice(title[0].length)}` : `@${name}\n\n${text}`;
}
