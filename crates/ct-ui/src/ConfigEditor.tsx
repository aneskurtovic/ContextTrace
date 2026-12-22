/**
 * CodeMirror 6 wrappers for the Config view: a source editor and a read-only
 * side-by-side diff. Kept in their own module so tests can replace them with
 * plain textareas; CodeMirror measures layout that jsdom does not provide.
 */
import { useEffect, useRef } from "react";
import { EditorView, basicSetup } from "codemirror";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { StreamLanguage } from "@codemirror/language";
import { markdown } from "@codemirror/lang-markdown";
import { json } from "@codemirror/lang-json";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import { python } from "@codemirror/legacy-modes/mode/python";
import { MergeView, unifiedMergeView } from "@codemirror/merge";
import type { ConfigFileFormat } from "./types";

function language(format: ConfigFileFormat): Extension {
  switch (format) {
    case "markdown":
      return markdown();
    case "json":
      return json();
    case "toml":
      return StreamLanguage.define(toml);
    case "starlark":
      // Exec-policy rules are Starlark, which reads as Python.
      return StreamLanguage.define(python);
    default:
      return [];
  }
}

/** Colours come from the app's theme variables, so one theme serves both. */
const appTheme = EditorView.theme({
  "&": { height: "100%", color: "var(--text)", backgroundColor: "var(--surface)", fontSize: "12px" },
  ".cm-scroller": { fontFamily: '"JetBrains Mono", "Cascadia Mono", Consolas, monospace', lineHeight: "1.55" },
  ".cm-content": { caretColor: "var(--accent)" },
  ".cm-gutters": { backgroundColor: "var(--surface-2)", color: "var(--text-3)", borderRight: "1px solid var(--line)" },
  ".cm-activeLine": { backgroundColor: "var(--accent-soft)" },
  ".cm-activeLineGutter": { backgroundColor: "var(--accent-soft)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": { backgroundColor: "var(--accent-line)" },
  "&.cm-focused": { outline: "none" },
  ".cm-collapsedLines": { background: "var(--surface-2)", color: "var(--text-2)" },
  ".cm-cursor": { borderLeftColor: "var(--accent)" },
});

export interface CodeEditorProps {
  value: string;
  format: ConfigFileFormat;
  readOnly: boolean;
  onChange: (text: string) => void;
  label: string;
}

export function CodeEditor({ value, format, readOnly, onChange, label }: CodeEditorProps) {
  const host = useRef<HTMLDivElement | null>(null);
  const view = useRef<EditorView | null>(null);
  const changed = useRef(onChange);
  changed.current = onChange;
  const languageSlot = useRef(new Compartment());
  const readOnlySlot = useRef(new Compartment());

  useEffect(() => {
    if (!host.current) return;
    const editor = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: value,
        extensions: [
          basicSetup,
          appTheme,
          EditorView.lineWrapping,
          EditorView.contentAttributes.of({ "aria-label": label }),
          languageSlot.current.of(language(format)),
          readOnlySlot.current.of([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) changed.current(update.state.doc.toString());
          }),
        ],
      }),
    });
    view.current = editor;
    return () => {
      editor.destroy();
      view.current = null;
    };
    // The view is created once; later prop changes are applied below.
  }, []);

  useEffect(() => {
    const editor = view.current;
    if (!editor) return;
    const current = editor.state.doc.toString();
    if (current !== value) {
      editor.dispatch({ changes: { from: 0, to: current.length, insert: value } });
    }
  }, [value]);

  useEffect(() => {
    view.current?.dispatch({ effects: languageSlot.current.reconfigure(language(format)) });
  }, [format]);

  useEffect(() => {
    view.current?.dispatch({
      effects: readOnlySlot.current.reconfigure([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
    });
  }, [readOnly]);

  return <div className="config-codemirror" ref={host} />;
}

export interface DiffViewProps {
  /** The older text, shown on the left. */
  before: string;
  /** The newer text, shown on the right. */
  after: string;
  format: ConfigFileFormat;
  beforeLabel: string;
  afterLabel: string;
  /** One column with removed lines above added ones, instead of side by side. */
  unified?: boolean;
}

/** A read-only comparison. */
export function DiffView({ before, after, format, beforeLabel, afterLabel, unified = false }: DiffViewProps) {
  const host = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!host.current) return;
    const shared = [basicSetup, appTheme, EditorView.lineWrapping, language(format), EditorState.readOnly.of(true), EditorView.editable.of(false)];
    if (unified) {
      const view = new EditorView({
        parent: host.current,
        doc: after,
        extensions: [
          ...shared,
          EditorView.contentAttributes.of({ "aria-label": `${beforeLabel} compared with ${afterLabel}` }),
          unifiedMergeView({ original: before, mergeControls: false, collapseUnchanged: { margin: 3, minSize: 6 }, highlightChanges: true, gutter: true }),
        ],
      });
      return () => view.destroy();
    }
    const merge = new MergeView({
      a: { doc: before, extensions: [...shared, EditorView.contentAttributes.of({ "aria-label": beforeLabel })] },
      b: { doc: after, extensions: [...shared, EditorView.contentAttributes.of({ "aria-label": afterLabel })] },
      parent: host.current,
      collapseUnchanged: { margin: 3, minSize: 6 },
      highlightChanges: true,
      gutter: true,
    });
    return () => merge.destroy();
  }, [before, after, format, beforeLabel, afterLabel, unified]);
  return <div className="config-diff">
    {!unified && <div className="config-diff-labels"><span>{beforeLabel}</span><span>{afterLabel}</span></div>}
    <div className="config-diff-body" ref={host} />
  </div>;
}
