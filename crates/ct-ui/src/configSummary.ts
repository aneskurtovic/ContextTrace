/** Reads a settings file into labelled rows, for people rather than parsers. */
import type { ConfigArtifactKind, ConfigFileFormat } from "./types";

export interface SummaryRow {
  label: string;
  lines: string[];
}

const SUMMARISED = new Set<ConfigArtifactKind>(["settings", "mcpConfig", "agentConfig", "hooks"]);

export function hasSummary(kind: ConfigArtifactKind, format: ConfigFileFormat): boolean {
  return SUMMARISED.has(kind) && (format === "json" || format === "toml");
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const shown = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));

function hookRows(hooks: unknown): SummaryRow[] {
  if (!isObject(hooks)) return [];
  return Object.entries(hooks).flatMap(([event, groups]) => {
    const lines = (Array.isArray(groups) ? groups : []).filter(isObject).flatMap((group) => {
      const on = typeof group.matcher === "string" && group.matcher ? `${group.matcher}: ` : "";
      return (Array.isArray(group.hooks) ? group.hooks : []).filter(isObject)
        .map((hook) => `${on}${shown(hook.command ?? hook.url ?? hook.prompt ?? hook.type ?? "")}`);
    });
    return lines.length ? [{ label: `Runs automatically on ${event}`, lines }] : [];
  });
}

function jsonRows(root: Json): SummaryRow[] {
  const rows: SummaryRow[] = [];
  const add = (label: string, value: unknown) => {
    const lines = (Array.isArray(value) ? value : [value]).map(shown);
    if (lines.length) rows.push({ label, lines });
  };
  for (const [key, value] of Object.entries(root)) {
    if (key === "$schema") continue;
    if (key === "model") add("Model", value);
    else if (key === "permissions" && isObject(value)) {
      const labels: Record<string, string> = { allow: "Allowed without asking", ask: "Always asks first", deny: "Always blocked", defaultMode: "Permission mode" };
      for (const [list, rules] of Object.entries(value)) add(labels[list] ?? `permissions.${list}`, rules);
    } else if (key === "hooks") rows.push(...hookRows(value));
    // Values here are often credentials, so only the names are listed.
    else if (key === "env" && isObject(value)) add("Environment variables", Object.keys(value));
    else if (key === "enabledPlugins" && isObject(value)) add("Plugins turned on", Object.keys(value).filter((name) => value[name]));
    else if (key === "mcpServers" && isObject(value)) {
      add("MCP servers", Object.entries(value).map(([name, server]) =>
        `${name}: ${isObject(server) ? shown(server.url ?? server.command ?? "") : shown(server)}`));
    } else if (isObject(value)) add(key, Object.entries(value).map(([name, item]) => `${name}: ${shown(item)}`));
    else add(key, value);
  }
  return rows;
}

const TOML_LABEL: Record<string, string> = { model: "Model", approval_policy: "Asks for approval", sandbox_mode: "Sandbox" };

/** Lists assignments line by line. The backend parses TOML; this only displays it. */
function tomlRows(text: string): SummaryRow[] {
  const rows: SummaryRow[] = [];
  let table: SummaryRow | null = null;
  let secret = false;
  // The closing mark of a value that runs over several lines, while inside one.
  let until: RegExp | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (until) {
      if (until.test(line)) until = null;
      continue;
    }
    if (!line || line.startsWith("#")) continue;
    const header = /^\[{1,2}([^\]]+(?:\][^\]]+)*)\]{1,2}\s*(?:#.*)?$/.exec(line);
    if (header) {
      const name = header[1].trim();
      const server = /^mcp_servers\.([^.]+)$/.exec(name);
      table = { label: server ? `MCP server ${server[1]}` : name, lines: [] };
      secret = /(^|\.)(env|http_headers)$/.test(name);
      rows.push(table);
      continue;
    }
    const pair = /^([^=]+?)\s*=\s*(.*)$/.exec(line);
    if (!pair) continue;
    const [, key, value] = pair;
    const quotes = /^("""|''')/.exec(value)?.[1];
    if (quotes && !value.slice(3).includes(quotes)) until = new RegExp(quotes);
    else if (/^[[{]$/.test(value) || (value.startsWith("[") && !value.includes("]"))) until = /^[\]}]/;
    const hidden = secret || /^(env|http_headers)$/.test(key);
    const display = hidden ? "" : until ? "…" : value.replace(/^"([^"]*)"$/, "$1");
    if (table) table.lines.push(hidden ? key : `${key}: ${display}`);
    else rows.push({ label: TOML_LABEL[key] ?? key, lines: [hidden ? "Set" : display] });
  }
  return rows;
}

/** `null` when the text does not parse yet. */
export function summarise(text: string, format: ConfigFileFormat): SummaryRow[] | null {
  if (format === "toml") return tomlRows(text);
  try {
    const root: unknown = JSON.parse(text);
    return isObject(root) ? jsonRows(root) : [];
  } catch {
    return null;
  }
}
