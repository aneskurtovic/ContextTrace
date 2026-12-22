/** The Config view's file list, its view options, and the all-files table. */
import { useMemo, useState } from "react";
import { WHEN_ORDER, groupFiles, matches, type ConfigFile, type GroupBy, type SortBy } from "./configFiles";

export interface ListPrefs {
  groupBy: GroupBy;
  sortBy: SortBy;
  show: { place: boolean; tokens: boolean; path: boolean; missing: boolean; skillFiles: boolean };
  /** Groups the person opened or closed, by name. */
  open: Record<string, boolean>;
}

export const DEFAULT_LIST_PREFS: ListPrefs = {
  groupBy: "type",
  sortBy: "load",
  show: { place: true, tokens: false, path: false, missing: true, skillFiles: false },
  open: {},
};

const SHOW_LABEL: Record<keyof ListPrefs["show"], string> = {
  place: "Where it applies",
  tokens: "Token counts",
  path: "Path under the name",
  missing: "Files not created yet",
  skillFiles: "Files inside skills",
};

const count = (value: number) => value.toLocaleString();

function Chevron({ open }: { open: boolean }) {
  return <svg className={open ? "config-chevron open" : "config-chevron"} width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M3 1.5 7 5 3 8.5" /></svg>;
}

export function ConfigFileList({ files, prefs, onPrefs, query, onQuery, selected, panel, unsaved, loading, onOpen, onOverview, onAll }: {
  files: ConfigFile[];
  prefs: ListPrefs;
  onPrefs: (prefs: ListPrefs) => void;
  query: string;
  onQuery: (query: string) => void;
  selected: string | null;
  panel: "overview" | "all" | "new" | "file";
  unsaved: (targetId: string) => boolean;
  loading: boolean;
  onOpen: (file: ConfigFile) => void;
  onOverview: () => void;
  onAll: () => void;
}) {
  const [optionsOpen, setOptionsOpen] = useState(false);
  const searching = query.trim().length > 0;
  // A search looks everywhere, including what the options leave out.
  const listed = files.filter((file) => searching ? matches(file, query)
    : (prefs.show.missing || !file.missing || unsaved(file.artifact.targetId))
      && (prefs.show.skillFiles || file.artifact.kind !== "skillResource"));
  const groups = groupFiles(listed, prefs.groupBy, prefs.sortBy);

  function side(file: ConfigFile): { text: string; tone: string } {
    if (unsaved(file.artifact.targetId)) return { text: "Unsaved", tone: "accent" };
    if (file.missing) return { text: "Create", tone: "accent" };
    if (file.skipped) return { text: "Not read", tone: "warn" };
    const kind = file.artifact.kind;
    const named = ["skill", "subagent", "command", "outputStyle", "skillResource"].includes(kind);
    const place = kind === "skillResource" ? file.artifact.name ?? file.type
      // Under a type heading, every skill reads "All projects"; elsewhere its type says more.
      : named ? (prefs.groupBy === "type" ? (file.place === "All projects" || file.place === "Built in" ? null : file.place) : file.type)
        : prefs.groupBy === "place" ? null : file.place;
    return {
      text: [prefs.show.place && place, prefs.show.tokens && file.tokens && count(file.tokens)].filter(Boolean).join(" · "),
      tone: "",
    };
  }

  return <aside className="config-list" aria-label="Configuration files">
    <div className="config-find">
      <input type="search" aria-label="Find a file" placeholder="Find a file" value={query} onChange={(event) => onQuery(event.target.value)} />
      <button type="button" className="config-button" aria-expanded={optionsOpen} onClick={() => setOptionsOpen(!optionsOpen)}>View</button>
    </div>
    {optionsOpen && <div className="config-options" role="group" aria-label="View options">
      <label>Group by
        <select value={prefs.groupBy} onChange={(event) => onPrefs({ ...prefs, groupBy: event.target.value as GroupBy })}>
          <option value="type">Type</option>
          <option value="place">Where it applies</option>
          <option value="when">When it is read</option>
          <option value="none">No groups</option>
        </select>
      </label>
      <label>Sort by
        <select value={prefs.sortBy} onChange={(event) => onPrefs({ ...prefs, sortBy: event.target.value as SortBy })}>
          <option value="load">Reading order</option>
          <option value="name">Name</option>
          <option value="tokens">Most tokens</option>
        </select>
      </label>
      {(Object.keys(SHOW_LABEL) as Array<keyof ListPrefs["show"]>).map((key) => <label key={key} className="config-check">
        <input type="checkbox" checked={prefs.show[key]} onChange={() => onPrefs({ ...prefs, show: { ...prefs.show, [key]: !prefs.show[key] } })} />
        {SHOW_LABEL[key]}
      </label>)}
    </div>}
    <button type="button" className="config-row strong" aria-current={panel === "overview" ? "true" : undefined} onClick={onOverview}>Overview</button>
    <button type="button" className="config-row strong" aria-current={panel === "all" ? "true" : undefined} onClick={onAll}>
      <span className="config-row-name">All files</span>{" "}<span className="config-row-side">{files.length}</span>
    </button>
    {loading && files.length === 0 && <p className="config-muted" role="status">Reading configuration…</p>}
    {!loading && groups.length === 0 && <p className="config-muted">{searching ? "No file has that name." : "No configuration files found here."}</p>}
    {groups.map((group) => {
      const open = searching || (prefs.open[group.name] ?? group.startsOpen);
      return <section key={group.name}>
        <h3><button type="button" className="config-row strong" aria-expanded={open}
          onClick={() => onPrefs({ ...prefs, open: { ...prefs.open, [group.name]: !open } })}>
          <Chevron open={open} /><span className="config-row-name">{group.name}</span>{" "}<span className="config-row-side">{group.files.length}</span>
        </button></h3>
        {open && <ul>{group.files.map((file) => {
          const note = side(file);
          return <li key={file.artifact.targetId}>
            <button type="button" className={file.missing ? "config-row nested missing" : "config-row nested"} title={file.artifact.path}
              aria-current={panel === "file" && selected === file.artifact.targetId ? "true" : undefined} onClick={() => onOpen(file)}>
              <span className="config-row-name">{file.name}{prefs.show.path && <small>{file.path}</small>}</span>{" "}
              {note.text && <span className={`config-row-side ${note.tone}`}>{note.text}</span>}
            </button>
          </li>;
        })}</ul>}
      </section>;
    })}
  </aside>;
}

type Column = "name" | "type" | "place" | "when" | "tokens";
const COLUMNS: Array<[Column, string]> = [["name", "File"], ["type", "Type"], ["place", "Applies to"], ["when", "When it is read"], ["tokens", "Tokens"]];

export function ConfigFileTable({ files, query, title, onOpen }: {
  files: ConfigFile[];
  query: string;
  title: string;
  onOpen: (file: ConfigFile) => void;
}) {
  const [type, setType] = useState("");
  const [sort, setSort] = useState<{ column: Column; down: boolean }>({ column: "tokens", down: true });
  const types = useMemo(() => [...new Set(files.map((file) => file.type))].sort(), [files]);
  // Switching agent can leave a type chosen that the new list does not have.
  const chosen = types.includes(type) ? type : "";
  const rows = useMemo(() => {
    const value = (file: ConfigFile) => sort.column === "when" ? WHEN_ORDER.indexOf(file.when)
      : sort.column === "tokens" ? file.tokens ?? -1 : file[sort.column].toLowerCase();
    return files.filter((file) => (!chosen || file.type === chosen) && matches(file, query)).sort((a, b) => {
      const [x, y] = [value(a), value(b)];
      return (x < y ? -1 : x > y ? 1 : 0) * (sort.down ? -1 : 1);
    });
  }, [chosen, files, query, sort]);

  return <div className="config-page config-all">
    <div className="config-file-head">
      <h2>{title}</h2>
      <select aria-label="Type" value={chosen} onChange={(event) => setType(event.target.value)}>
        <option value="">All types</option>
        {types.map((item) => <option key={item}>{item}</option>)}
      </select>
    </div>
    <div className="config-table-scroll">
      <table className="config-table">
        <thead><tr>{COLUMNS.map(([column, label]) => {
          const active = sort.column === column;
          return <th key={column} scope="col" className={column} aria-sort={active ? (sort.down ? "descending" : "ascending") : "none"}>
            <button type="button" onClick={() => setSort({ column, down: active ? !sort.down : column === "tokens" })}>
              {label}<span aria-hidden="true">{active ? (sort.down ? " ↓" : " ↑") : ""}</span>
            </button>
          </th>;
        })}</tr></thead>
        <tbody>{rows.map((file) => <tr key={file.artifact.targetId}>
          <th scope="row"><button type="button" title={file.artifact.path} onClick={() => onOpen(file)}>{file.name}</button><small>{file.path}</small></th>
          <td>{file.type}</td>
          <td>{file.place}</td>
          <td className={file.skipped ? "warn" : file.missing ? "missing" : undefined} title={file.skipped ?? undefined}>{file.when}</td>
          <td className="tokens">{file.tokens ? count(file.tokens) : "–"}</td>
        </tr>)}</tbody>
      </table>
      {rows.length === 0 && <p className="config-muted">No files match.</p>}
    </div>
  </div>;
}
