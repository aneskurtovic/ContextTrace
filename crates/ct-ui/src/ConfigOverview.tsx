/** What one agent reads before the first message, and what needs attention. */
import type { ReactNode } from "react";
import { parentFolder, pathKey, samePath, skipReason, type ConfigFile } from "./configFiles";
import { formatBytes, formatTokens } from "./format";
import type { CliVersion, ConfigDiagnostic, ConfigEffectiveSettings, ConfigScope, ConfigStackEntry, ResolvedConfig } from "./types";

const SCOPE_LABEL: Record<ConfigScope, string> = {
  managed: "Managed",
  system: "Built in",
  plugin: "Plugin",
  user: "All projects",
  ancestor: "Parent folder",
  project: "This project",
  projectLocal: "Only you, this project",
  subdirectory: "Subfolder",
};

function budgetValue(value: number, unit: "bytes" | "lines" | "tokens"): string {
  if (unit === "bytes") return formatBytes(value);
  if (unit === "tokens") return `${formatTokens(value)} tokens`;
  return `${value.toLocaleString()} lines`;
}

/** Findings worth acting on are shown; notes stay folded until asked for. */
export function Findings({ items, onOpen }: { items: ConfigDiagnostic[]; onOpen?: (item: ConfigDiagnostic) => ReactNode }) {
  const list = (shown: ConfigDiagnostic[]) => <ul className="config-findings">{shown.map((item, index) => (
    <li key={`${item.code}-${index}`} className={item.severity}>
      <span><strong>{item.severity === "error" ? "Error: " : item.severity === "warning" ? "Warning: " : ""}</strong>{item.message}{item.line != null && ` (line ${item.line})`}</span>
      <code>{item.code}</code>
      {onOpen?.(item)}
    </li>
  ))}</ul>;
  const urgent = items.filter((item) => item.severity !== "info");
  const notes = items.filter((item) => item.severity === "info");
  return <>
    {urgent.length > 0 && list(urgent)}
    {notes.length > 0 && <details className="config-details"><summary>{notes.length} note{notes.length === 1 ? "" : "s"}</summary>{list(notes)}</details>}
  </>;
}

interface Row {
  key: string;
  name: string;
  place: string;
  tokens: number;
  depth: number;
  warning: string | null;
  open: () => void;
}

const isRead = (entry: ConfigStackEntry) => entry.status.kind === "loaded" || entry.status.kind === "truncated";

function importProblem(entry: ConfigStackEntry): string | null {
  const problems = entry.imports.filter((edge) => edge.status !== "loaded").map((edge) => `@${edge.written} on line ${edge.line} ${
    edge.status === "needsApproval" ? "is outside the project, so Claude asks before loading it"
      : edge.status === "tooDeep" ? "is nested too deeply to load"
        : edge.status === "missing" ? "was not found"
          : edge.status === "cycle" ? "imports itself" : "is not allowed"}`);
  return problems.length ? `${problems.join("; ")}.` : null;
}

export default function ConfigOverview({ agentName, files, resolved, resolving, folderName, subfolder, versions, rulesBasis, historyRoot, onOpen, onOpenGroup, onAddImport, onPurgeAll, purgeArmed }: {
  agentName: string;
  files: ConfigFile[];
  resolved: ResolvedConfig | null;
  resolving: boolean;
  /** The selected folder's name; `null` when no project is selected. */
  folderName: string | null;
  /** The control for starting in a subfolder, when there are any. */
  subfolder: ReactNode;
  versions: CliVersion[];
  rulesBasis: string[];
  historyRoot: string | null;
  onOpen: (file: ConfigFile) => void;
  onOpenGroup: (group: string) => void;
  /** Adds `@name` to a file, as an unsaved edit. */
  onAddImport: (file: ConfigFile, name: string) => void;
  onPurgeAll: () => void;
  purgeArmed: boolean;
}) {
  const byPath = new Map(files.map((file) => [pathKey(file.artifact.path), file]));
  const rows: Row[] = [];
  const grouped = new Map<string, { count: number; tokens: number }>();
  const include = (file: ConfigFile, tokens: number, depth: number, warning: string | null, key: string) => {
    if ((file.entry?.timing ?? file.artifact.timing) === "startupMetadata") {
      const sum = grouped.get(file.group) ?? { count: 0, tokens: 0 };
      grouped.set(file.group, { count: sum.count + 1, tokens: sum.tokens + tokens });
    } else rows.push({ key, name: file.name, place: file.place, tokens, depth, warning, open: () => onOpen(file) });
  };
  if (resolved) {
    resolved.stack.forEach((entry, index) => {
      const file = byPath.get(pathKey(entry.path));
      if (!file || !isRead(entry) || (entry.timing !== "startup" && entry.timing !== "startupMetadata")) return;
      const cut = entry.status.kind === "truncated" ? `Only the first ${formatBytes(entry.status.keptBytes)} are read.` : null;
      include(file, entry.estimatedTokens, entry.depth, [cut, importProblem(entry)].filter(Boolean).join(" ") || null, `${entry.targetId}-${index}`);
    });
  } else if (!folderName) {
    for (const file of files) {
      const timing = file.artifact.timing;
      // Memory belongs to the project it was written in, so it is not read everywhere.
      if (file.missing || file.artifact.kind === "autoMemory" || (timing !== "startup" && timing !== "startupMetadata")) continue;
      include(file, file.tokens ?? 0, 0, null, file.artifact.targetId);
    }
  }
  for (const [group, sum] of grouped) {
    rows.push({ key: group, name: `${sum.count} ${(sum.count === 1 ? group.replace(/s$/, "") : group).toLowerCase()}`, place: "Names and descriptions", tokens: sum.tokens, depth: 0, warning: null, open: () => onOpenGroup(group) });
  }
  const total = rows.reduce((sum, row) => sum + row.tokens, 0);
  const largest = Math.max(1, ...rows.map((row) => row.tokens));

  // Claude Code skips AGENTS.md beside a CLAUDE.md that does not import it.
  const skippedAgents = files.find((file) => file.entry?.status.kind === "ignored" && file.artifact.agent === "claude-code" && file.name.toLowerCase() === "agents.md");
  const importer = skippedAgents && files.find((file) => file.name === "CLAUDE.md" && !file.missing && file.artifact.editability.kind === "editable"
    && samePath(parentFolder(file.artifact.path), parentFolder(skippedAgents.artifact.path)));
  const dropped = files.filter((file) => file.entry && ["dropped", "shadowed"].includes(file.entry.status.kind));
  const diagnostics = (resolved?.diagnostics ?? []).filter((item) => !(importer && item.code === "CT-CFG-012"));
  const waiting = folderName != null && !resolved;

  return <div className="config-page config-overview">
    <div>
      <h2>{waiting ? (resolving ? `Checking what ${agentName} reads…` : `Could not check what ${agentName} reads`)
        : `${agentName} reads about ${total.toLocaleString()} tokens before your first message`}</h2>
      <p>{folderName ? <>When you start it in {subfolder ?? folderName}</> : "From your own files, in any folder. Choose a project to include its files."}</p>
    </div>
    {skippedAgents && importer && <div className="config-callout">
      <div>
        <strong>AGENTS.md is not being read</strong>
        <p>Claude Code skips it because this folder also has a CLAUDE.md. Adding one line to CLAUDE.md loads both.</p>
      </div>
      <button type="button" className="config-button primary" onClick={() => onAddImport(importer, skippedAgents.name)}>Add the line</button>
    </div>}
    {dropped.map((file) => <div className="config-callout" key={file.artifact.targetId}>
      <div><strong>{file.name} is not being read</strong><p>{skipReason(file.entry)}</p></div>
      <button type="button" className="config-button" onClick={() => onOpen(file)}>Open</button>
    </div>)}
    {diagnostics.length > 0 && <Findings items={diagnostics} onOpen={(item) => {
      const file = item.path ? byPath.get(pathKey(item.path)) : undefined;
      return file && <button type="button" className="config-quiet" onClick={() => onOpen(file)}>Open {file.name}</button>;
    }} />}
    {!waiting && <section aria-label={`What ${agentName} reads, in order`}>
      <h3>What it reads, in order</h3>
      {rows.length === 0 ? <p className="config-muted">Nothing is read from files here.</p> : <ol className="config-order">
        {rows.map((row) => <li key={row.key}>
          <button type="button" onClick={row.open}>
            <span className="config-order-name" style={row.depth ? { paddingLeft: `${row.depth * 16}px` } : undefined}>
              {row.depth > 0 && <span aria-label="imported">↳ </span>}{row.name}
            </span>{" "}
            <span className="config-order-place">{row.place}</span>{" "}
            <span className="config-bar" aria-hidden="true"><span style={{ width: `${Math.max(2, Math.round(row.tokens / largest * 100))}%` }} /></span>
            <span className="config-order-tokens">{row.tokens.toLocaleString()}</span>
          </button>
          {row.warning && <p className="config-warn-text">{row.warning}</p>}
        </li>)}
      </ol>}
    </section>}
    <div className="config-more">
      {resolved && resolved.budgets.length > 0 && <details className="config-details"><summary>Size limits</summary>
        <dl className="config-pairs">{resolved.budgets.map((budget) => <div key={budget.label} className={budget.limit != null && budget.used > budget.limit * 0.8 ? "near" : undefined}>
          <dt title={budget.detail}>{budget.label}</dt>
          <dd>{budgetValue(budget.used, budget.unit)}{budget.limit != null && ` of ${budgetValue(budget.limit, budget.unit)}`}</dd>
        </div>)}</dl>
      </details>}
      {resolved && <SettingsInEffect settings={resolved.settings} />}
      <details className="config-details"><summary>About these numbers</summary>
        <ul>
          <li>Token counts are estimates from the files on disk.</li>
          {rulesBasis.map((basis) => <li key={basis}>Loading rules: {basis}</li>)}
          {versions.map((version) => <li key={version.program}>Installed: {version.program} {version.version ?? "(not found)"}</li>)}
          {(resolved?.limitations ?? []).map((line) => <li key={line}>{line}</li>)}
        </ul>
      </details>
      <details className="config-details"><summary>Saved versions</summary>
        <p>Every save keeps the previous version{historyRoot && <> in <span className="config-path">{historyRoot}</span></>}.</p>
        <button type="button" className="config-button danger" onClick={onPurgeAll}>{purgeArmed ? "Confirm: delete all config history" : "Delete all config history"}</button>
      </details>
    </div>
  </div>;
}

function SettingsInEffect({ settings }: { settings: ConfigEffectiveSettings }) {
  const total = settings.values.length + settings.permissions.length + settings.hooks.length + settings.mcpServers.length;
  if (total === 0) return null;
  const lists = { allow: "Allowed without asking", ask: "Always asks first", deny: "Always blocked" } as const;
  return <details className="config-details"><summary>Settings in effect ({total})</summary>
    {(["allow", "ask", "deny"] as const).map((list) => {
      const rules = settings.permissions.filter((rule) => rule.list === list);
      return rules.length > 0 && <div key={list}><h4>{lists[list]}</h4><ul>
        {rules.map((rule, index) => <li key={index}><code>{rule.rule}</code> <small>{SCOPE_LABEL[rule.scope]}</small></li>)}
      </ul></div>;
    })}
    {settings.hooks.length > 0 && <><h4>Runs automatically</h4><ul>
      {settings.hooks.map((hook, index) => <li key={index}><code>{hook.target}</code> on {hook.event}{hook.matcher && ` (${hook.matcher})`} <small>{SCOPE_LABEL[hook.scope]}</small></li>)}
    </ul></>}
    {settings.mcpServers.length > 0 && <><h4>MCP servers</h4><ul>
      {settings.mcpServers.map((server, index) => <li key={index} className={server.overridden ? "overridden" : undefined}>
        {server.name} · {server.transport} · <code>{server.target}</code>{!server.enabled && " · disabled"}
        {server.envKeys.length > 0 && <small> · env: {server.envKeys.join(", ")}</small>}
      </li>)}
    </ul></>}
    {settings.values.length > 0 && <><h4>Other settings</h4><ul>
      {settings.values.map((value, index) => <li key={index} className={value.overridden ? "overridden" : undefined}>
        <code>{value.key}</code> = <code>{value.value}</code> <small>{SCOPE_LABEL[value.scope]}{value.locked && " · locked by policy"}{value.overridden && " · overridden"}</small>
      </li>)}
    </ul></>}
  </details>;
}
