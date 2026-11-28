import { useMemo, useState } from "react";

type Format = "JSON" | "JSON Lines" | "XML";
type Content = string | { format: Format; root: TreeNode };

type TreeNode = {
  key?: string;
  value: string;
} & (
  | { kind: "branch"; count: number; unit: string; child: (index: number) => TreeNode }
  | { kind: "string" | "literal" | "markup" }
);

class JsonNumber {
  constructor(readonly source: string) {}
}

type JsonValue = null | boolean | string | JsonNumber | JsonValue[] | { [key: string]: JsonValue };

const CHILDREN_PER_PAGE = 100;

function parseJson(source: string): JsonValue | undefined {
  try {
    return JSON.parse(source, (_key, value: unknown, context?: { source: string }) => {
      if (typeof value !== "number") return value;
      // Keep logged IDs, exponent notation, and other numeric tokens verbatim.
      if (context) return new JsonNumber(context.source);
      if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
        throw new Error("Number cannot be displayed accurately");
      }
      return new JsonNumber(String(value));
    }) as JsonValue;
  } catch {
    return undefined;
  }
}

function jsonNode(value: JsonValue, key?: string): TreeNode {
  if (Array.isArray(value)) {
    return {
      kind: "branch", key, value: "[ ]", count: value.length, unit: "item",
      child: (index) => jsonNode(value[index], String(index)),
    };
  }
  if (value instanceof JsonNumber) return { kind: "literal", key, value: value.source };
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value);
    return {
      kind: "branch", key, value: "{ }", count: keys.length, unit: "key",
      child: (index) => jsonNode(value[keys[index]], JSON.stringify(keys[index])),
    };
  }
  return { kind: typeof value === "string" ? "string" : "literal", key, value: JSON.stringify(value) };
}

function xmlNode(element: Element): TreeNode {
  const attributes = element.attributes;
  const children = Array.from(element.childNodes).filter((node) =>
    node.nodeType !== Node.TEXT_NODE || node.nodeValue?.trim() || !element.childElementCount,
  );
  return {
    kind: "branch",
    value: "<" + element.tagName + ">",
    count: attributes.length + children.length,
    unit: "entry",
    child: (index) => {
      if (index < attributes.length) {
        const attribute = attributes[index];
        return { kind: "string", key: "@" + attribute.name, value: JSON.stringify(attribute.value) };
      }
      const node = children[index - attributes.length];
      if (node instanceof Element) return xmlNode(node);
      return { kind: "markup", key: node.nodeName, value: node.nodeValue ?? "" };
    },
  };
}

function parsePayload(text: string, expected?: Format): Exclude<Content, string> | null {
  const source = text.trim();
  if ((!expected || expected === "XML") && source.startsWith("<")) {
    // Parse the document as data and only render its names and values as text.
    if (/<!DOCTYPE\b/i.test(source)) return null;
    const document = new DOMParser().parseFromString(source, "application/xml");
    const root = document.documentElement;
    if (root.localName === "parsererror" ||
        document.getElementsByTagNameNS("http://www.mozilla.org/newlayout/xml/parsererror.xml", "parsererror").length) return null;
    return { format: "XML", root: xmlNode(root) };
  }
  if (expected === "XML") return null;
  const startsWithContainer = source[0] === "{" || source[0] === "[";

  if (expected === "JSON" || (!expected && startsWithContainer)) {
    const json = parseJson(source);
    if (json !== undefined) return { format: "JSON", root: jsonNode(json) };
  }
  if (!expected && (!startsWithContainer || !source.includes("\n"))) return null;
  if (expected === "JSON") return null;

  const records: JsonValue[] = [];
  for (const line of source.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const record = parseJson(line.trim());
    if (record === undefined) return null;
    records.push(record);
  }
  if (!records.length) return null;
  return {
    format: "JSON Lines",
    root: {
      kind: "branch", value: "[ ]", count: records.length, unit: "record",
      child: (index) => jsonNode(records[index], String(index)),
    },
  };
}

function structuredContent(text: string): Content[] {
  const payload = parsePayload(text);
  if (payload) return [payload];

  // Codex exec results can prefix their payload with process metadata.
  const output = /^Chunk ID:[^\r\n]*\r?\n(?:[^\r\n]+\r?\n)*?(?:Final output|Output):[ \t]*\r?\n/.exec(text);
  if (output) {
    const body = parsePayload(text.slice(output[0].length));
    if (body) return [output[0], body];
  }

  const parts: Content[] = [];
  let start = 0;
  const fences = /^ {0,3}(\x60{3,}|~{3,})[ \t]*([\w-]*)[^\r\n]*\r?\n([\s\S]*?)^ {0,3}\1[ \t]*(?:\r?\n|$)/gm;
  for (const match of text.matchAll(fences)) {
    const language = match[2].toLowerCase();
    const format = language === "json" ? "JSON"
      : ["jsonl", "ndjson"].includes(language) ? "JSON Lines"
      : language === "xml" ? "XML"
      : null;
    if (!format && language) continue;
    const block = parsePayload(match[3], format ?? undefined);
    if (!block) continue;
    if (match.index > start) parts.push(text.slice(start, match.index));
    parts.push(block);
    start = match.index + match[0].length;
  }
  if (start < text.length) parts.push(text.slice(start));
  return parts;
}

function TreeRow({ node, initiallyOpen = false }: { node: TreeNode; initiallyOpen?: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  const [limit, setLimit] = useState(CHILDREN_PER_PAGE);
  const label = (
    <>
      {node.key != null && <span className="transcript-tree-key">{node.key}: </span>}
      <span className={`transcript-tree-${node.kind}`}>{node.value}</span>
      {node.kind === "branch" && (
        <span className="transcript-tree-count">{node.count.toLocaleString()} {node.unit}{node.count !== 1 && "s"}</span>
      )}
    </>
  );

  if (node.kind !== "branch" || node.count === 0) {
    return <li><div className="transcript-tree-leaf">{label}</div></li>;
  }
  return (
    <li>
      <button type="button" className="transcript-tree-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="transcript-chevron" aria-hidden="true" />
        <span>{label}</span>
      </button>
      {open && (
        <ul className="transcript-tree">
          {Array.from({ length: Math.min(limit, node.count) }, (_, index) => (
            <TreeRow key={index} node={node.child(index)} />
          ))}
          {limit < node.count && (
            <li>
              <button type="button" className="transcript-tree-more" onClick={() => setLimit(limit + CHILDREN_PER_PAGE)}>
                Show {Math.min(CHILDREN_PER_PAGE, node.count - limit).toLocaleString()} more
              </button>
            </li>
          )}
        </ul>
      )}
    </li>
  );
}

export default function TranscriptContent({ text, incomplete }: { text: string; incomplete: boolean }) {
  const [raw, setRaw] = useState(false);
  const parts = useMemo(() => incomplete ? [] : structuredContent(text), [text, incomplete]);
  const formats = [...new Set(parts.flatMap((part) => typeof part === "string" ? [] : [part.format]))];
  if (!formats.length) return <pre className="transcript-text">{text}</pre>;

  return (
    <div className="transcript-structured">
      <div className="transcript-structured-head">
        <span>{formats.join(" · ")}</span>
        <button type="button" className="transcript-raw-toggle" onClick={() => setRaw(!raw)}>
          {raw ? "Show structured view" : "Show raw text"}
        </button>
      </div>
      <div hidden={raw}>
        {parts.map((part, index) => typeof part === "string"
          ? <pre key={index} className="transcript-text">{part}</pre>
          : <ul key={index} className="transcript-tree transcript-tree-root" aria-label={part.format}>
              <TreeRow node={part.root} initiallyOpen />
            </ul>,
        )}
      </div>
      {raw && <pre className="transcript-text transcript-raw">{text}</pre>}
    </div>
  );
}
