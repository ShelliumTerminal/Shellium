import { useEffect, useRef, useState } from "react";
import { EditorView, basicSetup } from "codemirror";
import { EditorState } from "@codemirror/state";
import { keymap } from "@codemirror/view";
import { indentWithTab } from "@codemirror/commands";
import { AlertTriangle, Check, LoaderCircle, RotateCcw, Save } from "lucide-react";
import { terminalEncodings } from "../common/hostTerminalModel";
import type { Session } from "../palette/types";
import type { SftpEdit, SftpEditDocument, SftpEditEncoding, SftpEditFormat } from "../../shellium-env";
import { withSftpConnection } from "./sftpConnection";

/** Character sets the editor can read and write: the terminal's single-byte sets plus UTF-16. */
const editEncodings: Array<{ value: SftpEditEncoding; label: string }> = [
  ...terminalEncodings.map((item) => ({ value: item.value as SftpEditEncoding, label: item.label })),
  { value: "utf-16le", label: "UTF-16 LE" },
  { value: "utf-16be", label: "UTF-16 BE" },
];

type SaveState =
  | { kind: "idle" }
  | { kind: "saving" }
  | { kind: "saved"; message: string }
  | { kind: "conflict"; message: string }
  | { kind: "error"; message: string };

type FileEditorProps = {
  session: Session;
  editId: string;
  remotePath: string;
  document: SftpEditDocument;
  hidden: boolean;
  onDirtyChange(editId: string, dirty: boolean): void;
  /** Throw the changes away and load the file from the server again (a conflict, or by choice). */
  onReload(editId: string): void;
};

const editorTheme = EditorView.theme({
  "&": { height: "100%", backgroundColor: "var(--ui-surface-1)", color: "var(--ui-text-strong)", fontSize: "var(--fe-font-size, 13px)" },
  ".cm-scroller": { fontFamily: "var(--ui-mono)", lineHeight: "1.5" },
  ".cm-content": { caretColor: "var(--ui-accent)" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--ui-accent)", borderLeftWidth: "2px" },
  ".cm-gutters": { backgroundColor: "var(--ui-surface-2)", color: "var(--ui-text-faint)", borderRight: "1px solid var(--ui-border)" },
  ".cm-activeLineGutter": { backgroundColor: "var(--ui-surface-3)", color: "var(--ui-text)" },
  ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--ui-accent) 6%, transparent)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": { backgroundColor: "color-mix(in srgb, var(--ui-accent) 32%, transparent) !important" },
  ".cm-selectionMatch": { backgroundColor: "color-mix(in srgb, var(--ui-warn) 22%, transparent)" },
  ".cm-searchMatch": { backgroundColor: "color-mix(in srgb, var(--ui-warn) 30%, transparent)", outline: "1px solid var(--ui-warn-border)" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "color-mix(in srgb, var(--ui-accent) 40%, transparent)" },
  ".cm-matchingBracket": { backgroundColor: "color-mix(in srgb, var(--ui-ok) 25%, transparent)", outline: "none" },
  ".cm-panels": { backgroundColor: "var(--ui-surface-2)", color: "var(--ui-text)", fontFamily: "var(--ui-sans)" },
  ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--ui-border)" },
  ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--ui-border)" },
  ".cm-foldPlaceholder": { backgroundColor: "var(--ui-surface-3)", border: "0", color: "var(--ui-text-muted)" },
});

/**
 * Shellium's own editor for a remote text file (SFTP > Edit; owner's choice 2026-12-02 instead of an
 * external app). The text comes from the main process with its character set and line ends;
 * Save (Ctrl+S) writes it back in that format through the same safe upload as the external edit:
 * temporary file, a .bak of the original on the first save, refused when the file changed on the
 * server since it was opened.
 */
export default function FileEditor({ session, editId, remotePath, document, hidden, onDirtyChange, onReload }: FileEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const savedTextRef = useRef(document.text);
  const [format, setFormat] = useState<SftpEditFormat>({ encoding: document.encoding, bom: document.bom, eol: document.eol });
  const savedFormatRef = useRef(format);
  const formatRef = useRef(format);
  formatRef.current = format;
  const [mixedEol, setMixedEol] = useState(document.mixedEol);
  const [textDirty, setTextDirty] = useState(false);
  const [saveState, setSaveState] = useState<SaveState>({ kind: "idle" });
  const [cursor, setCursor] = useState({ line: 1, column: 1 });
  const saveRef = useRef<(force?: boolean) => void>(() => undefined);
  const formatDirty = format.encoding !== savedFormatRef.current.encoding || format.eol !== savedFormatRef.current.eol;
  const dirty = textDirty || formatDirty;

  useEffect(() => {
    onDirtyChange(editId, dirty);
  }, [dirty, editId, onDirtyChange]);

  useEffect(() => {
    if (!hostRef.current) {
      return;
    }
    const view = new EditorView({
      parent: hostRef.current,
      state: EditorState.create({
        doc: document.text,
        extensions: [
          basicSetup,
          keymap.of([
            indentWithTab,
            { key: "Mod-s", preventDefault: true, run: () => { saveRef.current(); return true; } },
          ]),
          editorTheme,
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              setTextDirty(update.state.doc.toString() !== savedTextRef.current);
            }
            if (update.selectionSet || update.docChanged) {
              const head = update.state.selection.main.head;
              const line = update.state.doc.lineAt(head);
              setCursor({ line: line.number, column: head - line.from + 1 });
            }
          }),
        ],
      }),
    });
    viewRef.current = view;
    view.focus();
    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // the document is loaded once per edit; a reload mounts a new editor
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editId]);

  useEffect(() => {
    if (!hidden) {
      viewRef.current?.requestMeasure();
      viewRef.current?.focus();
    }
  }, [hidden]);

  const save = (force = false) => {
    const view = viewRef.current;
    const api = window.shellium?.sftp;
    if (!view || !api || saveState.kind === "saving") {
      return;
    }
    const text = view.state.doc.toString();
    const savingFormat = formatRef.current;
    setSaveState({ kind: "saving" });
    withSftpConnection(session, () => api.editSave(editId, text, savingFormat, force))
      .then((edit: SftpEdit) => {
        if (edit.status === "uploaded") {
          savedTextRef.current = text;
          savedFormatRef.current = savingFormat;
          setTextDirty(view.state.doc.toString() !== text);
          setMixedEol(false);
          setSaveState({ kind: "saved", message: edit.message ?? "Saved" });
        } else if (edit.status === "conflict") {
          setSaveState({ kind: "conflict", message: edit.message ?? "The file changed on the server since you opened it" });
        } else {
          setSaveState({ kind: "error", message: edit.message ?? "Could not save" });
        }
      })
      .catch((error: unknown) => setSaveState({ kind: "error", message: error instanceof Error ? error.message : String(error) }));
  };
  saveRef.current = save;

  const changeEncoding = (encoding: SftpEditEncoding) => {
    const api = window.shellium?.sftp;
    if (!api) {
      return;
    }
    // unchanged text: read the file's bytes again in that character set; changed text: save in it
    if (textDirty) {
      setFormat((current) => ({ ...current, encoding, bom: encoding.startsWith("utf-16") ? true : current.bom && encoding === "utf-8" }));
      return;
    }
    api.editReread(editId, encoding)
      .then((reread) => {
        const view = viewRef.current;
        if (!view) {
          return;
        }
        savedTextRef.current = reread.text;
        view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: reread.text } });
        const next = { encoding: reread.encoding, bom: reread.bom, eol: reread.eol };
        savedFormatRef.current = next;
        setFormat(next);
        setTextDirty(false);
        setSaveState({ kind: "idle" });
      })
      .catch((error: unknown) => setSaveState({ kind: "error", message: error instanceof Error ? error.message : String(error) }));
  };

  const fileName = remotePath.split("/").pop() || remotePath;

  return (
    <section className="fe-panel" aria-label={`Editor: ${remotePath}`} hidden={hidden}>
      <div className="fe-bar">
        <span className="fe-path ft-mono" title={remotePath}><bdi dir="ltr">{remotePath}</bdi></span>
        <span className={`fe-state fe-state-${saveState.kind}`} role="status">
          {saveState.kind === "saving" && <><LoaderCircle size={13} className="fe-spin" aria-hidden="true" /> Saving…</>}
          {saveState.kind === "saved" && !dirty && <><Check size={13} aria-hidden="true" /> {saveState.message}</>}
          {(saveState.kind === "error" || saveState.kind === "conflict") && <><AlertTriangle size={13} aria-hidden="true" /> {saveState.message}</>}
          {saveState.kind !== "saving" && saveState.kind !== "error" && saveState.kind !== "conflict" && dirty && "Not saved"}
        </span>
        {saveState.kind === "conflict" && (
          <>
            <button type="button" className="sh-btn sh-btn-ghost sh-btn-sm" onClick={() => onReload(editId)}
              title="Throw your changes away and load the server's version">
              <RotateCcw size={13} aria-hidden="true" /> Load server version
            </button>
            <button type="button" className="sh-btn sh-btn-danger sh-btn-sm" onClick={() => save(true)}
              title="Upload yours; the server's version is kept as a .bak file">
              Overwrite anyway
            </button>
          </>
        )}
        <button type="button" className="sh-btn sh-btn-primary sh-btn-sm" onClick={() => save()} disabled={!dirty || saveState.kind === "saving"}
          title={`Save ${fileName} to the server (Ctrl+S). The first save keeps the original as a .bak file.`}>
          <Save size={13} aria-hidden="true" /> Save
        </button>
      </div>
      <div className="fe-host" ref={hostRef} />
      <footer className="fe-status">
        <span>Ln {cursor.line}, Col {cursor.column}</span>
        {mixedEol && <span className="fe-warn" title="The file has both LF and CRLF line ends; all of them are written as the choice on the right">Mixed line ends</span>}
        <span className="fe-status-spacer" />
        <label title={textDirty ? "Changed text is saved in this character set" : "Read the file again in this character set"}>
          <span className="fe-sr">Character set</span>
          <select className="fe-select" value={format.encoding} onChange={(event) => changeEncoding(event.target.value as SftpEditEncoding)}>
            {editEncodings.map((item) => <option key={item.value} value={item.value}>{item.label}{format.bom && item.value === format.encoding ? " BOM" : ""}</option>)}
          </select>
        </label>
        <label title="Line ends written on save">
          <span className="fe-sr">Line ends</span>
          <select className="fe-select" value={format.eol} onChange={(event) => setFormat((current) => ({ ...current, eol: event.target.value === "crlf" ? "crlf" : "lf" }))}>
            <option value="lf">LF (Unix)</option>
            <option value="crlf">CRLF (Windows)</option>
          </select>
        </label>
      </footer>
    </section>
  );
}
