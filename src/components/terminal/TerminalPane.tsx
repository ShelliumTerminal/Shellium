import { Suspense, forwardRef, lazy, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { xtermTheme } from "../common/terminalSchemeModel";
import type { TerminalScheme } from "../common/terminalSchemeModel";
import { ChevronDown, ChevronUp, ClipboardPaste, FileText, FolderOpen, Search, SquareTerminal, X } from "lucide-react";
import type { CSSProperties, PointerEvent as ReactPointerEvent } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import type { IDecoration, ILink, IMarker } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";

import type { Session } from "../palette/types";
import "./terminal.css";
import SftpBrowser from "../files/SftpBrowser";
// the built-in editor (CodeMirror) loads when a file is first opened, not at start
const FileEditor = lazy(() => import("../files/FileEditor"));
import { withSftpConnection } from "../files/sftpConnection";
import { askConfirm } from "../../app/confirmDialog";
import type { SftpEditDocument } from "../../shellium-env";
import { useAntiIdleDefaults } from "../common/AntiIdleFields";
import { resolveConnectionKeepalive } from "../common/antiIdleModel";
import type { SftpActivity } from "../files/SftpBrowser";
import { terminalFontStack } from "../../app/appOptions";
import type { TerminalBackspaceKey, TerminalSelectionStyle } from "../../app/appOptions";
import { setTerminalView } from "../../app/terminalViewStore";
import { useEscapeLayer } from "../../app/escapeLayers";
import ProtectionBar from "./ProtectionBar";
import { useSessionProtection } from "./useSessionProtection";
import { findTerminalLinks } from "./terminalLinks";
import { isFullScreenProgram, trackAlternateScreen } from "./terminalScreenMode";
import { createTerminalFind, findPatternError } from "./terminalFind";
import type { TerminalFind, TerminalFindOptions, TerminalFindResults } from "./terminalFind";
import type { TerminalLink } from "./terminalLinks";
import { comparePoints, extendSpan, findLineSpan, findWordSpan, getBlockBounds, getBlockText } from "./terminalSelection";
import type { SelectionRows, SelectionSpan } from "./terminalSelection";
import { compileHighlightRules, findHighlights, highlightColorHex } from "./terminalHighlights";
import type { HighlightOptions } from "./terminalHighlights";
import type { SessionProtection } from "../palette/types";
import { createTimestampTracker, formatTimestamp } from "./terminalTimestamps";
import type { TimestampTracker } from "./terminalTimestamps";
import { createCommandMarks, findCommandRow } from "./terminalCommandMarks";

export type TerminalFontStyle = "regular" | "italic" | "bold" | "boldItalic";

/** Font of every terminal; colors come from the session's color scheme. */
export type TerminalAppearance = {
  fontFamily: string;
  fontStyle: TerminalFontStyle;
  fontSize: number;
};

export type SftpTransferActivity = {
  active: boolean;
  direction?: "download" | "upload";
  fileName?: string;
};

export type TerminalTranscriptRecordingActivity = {
  active: boolean;
  starting?: boolean;
  filePath?: string;
  /** When the recording started (status bar timer). */
  startedAt?: number;
};

export type TerminalPaneHandle = {
  /** A script button starts / finished sending its lines (for Notify When Done). */
  beginScript(): void;
  endScript(): void;
  copySelection(): void;
  pasteFromClipboard(): void;
  openFind(): void;
  openSftp(): void;
  saveTranscript(): void;
  toggleRecording(): void;
  disconnect(): void;
  focus(): void;
  /** Protected session: run the shell in tmux / screen on the server (or switch that off). */
  protect(): void;
  unprotect(): void;
};

type TerminalPaneProps = {
  session: Session;
  isActive: boolean;
  uiScale: number;
  terminalAppearance: TerminalAppearance;
  /** The session's color scheme (host > environment > default, resolved by the app). */
  terminalScheme: TerminalScheme;
  scrollback: number;
  selectionStyle: TerminalSelectionStyle;
  /** Characters besides white space that end a word for the double click (Options > Terminal). */
  wordDelimiters: string;
  /** Output brings the view down when it is scrolled back less than one screen (SecureCRT). */
  scrollOnOutput: boolean;
  /** vi / less / top draw on the normal screen, so their output stays after they exit (SecureCRT). */
  keepFullScreenOutput: boolean;
  /** What Backspace sends: DEL (^?) or ^H. */
  backspaceKey: TerminalBackspaceKey;
  /** Highlight rules for new output (Options > Terminal), the same for every session. */
  highlights: HighlightOptions;
  /** Broadcast: the other sessions that get what is typed or pasted here (empty: none). */
  broadcastTo: string[];
  /** The command running now (or the next one) finished: its prompt is back (Notify When Done). */
  onCommandDone(sessionId: string, info: { command: string; durationMs: number }): void;
  recordingDirectory: string;
  focusVersion: number;
  isInteractionBlocked: boolean;
  reconnectToken?: number;
  onStatusChange(sessionId: string, status: Session["status"]): void;
  onActivity(sessionId: string): void;
  /** The terminal rang its bell (BEL). */
  onBell(sessionId: string): void;
  onNotice(sessionId: string, message: string): void;
  onSftpTransferActivityChange(sessionId: string, activity: SftpTransferActivity): void;
  onTranscriptRecordingActivityChange(sessionId: string, activity: TerminalTranscriptRecordingActivity): void;
  onCloseSession(sessionId: string): void;
  onProtectionChange(sessionId: string, protection: SessionProtection | null): void;
  onReconnectingChange(sessionId: string, reconnecting: boolean): void;
  pasteDialogBounds: PasteDialogBounds;
  onPasteDialogBoundsChange(bounds: PasteDialogBounds): void;
};

type TerminalSelectionPoint = {
  row: number;
  column: number;
};

/** A time in the Show Timestamps column, next to its row. `repeat`: the same time as the row above. */
type TimestampLabel = {
  top: number;
  left: number;
  width: number;
  height: number;
  text: string;
  repeat: boolean;
};

/** A remote file open in the built-in editor (FileEditor), shown as a tab after SFTP. */
type EditorTab = {
  id: string;
  remotePath: string;
  document: SftpEditDocument;
  dirty: boolean;
};

type TerminalSelectionRect = {
  top: number;
  left: number;
  width: number;
  height: number;
};

type TerminalSelectionRange = {
  anchor: TerminalSelectionPoint;
  focus: TerminalSelectionPoint;
  /** Alt+drag: a rectangle - the same columns of every row - instead of running text. */
  block?: boolean;
};

export type PasteDialogBounds = {
  left: number;
  top: number;
  width: number;
  height: number;
};

type SftpCloseConfirmFrame = {
  left: number;
  top: number;
  width: number;
};


const pasteDialogViewportMargin = 16;

function createDefaultSftpCloseConfirmFrame(): SftpCloseConfirmFrame {
  const width = Math.min(440, Math.max(340, window.innerWidth - 32));

  return {
    left: Math.max(16, Math.round((window.innerWidth - width) / 2)),
    top: Math.max(16, Math.round((window.innerHeight - 176) / 2)),
    width,
  };
}

function clampSftpCloseConfirmFrame(frame: SftpCloseConfirmFrame): SftpCloseConfirmFrame {
  const viewportMargin = 12;
  const width = Math.min(Math.max(frame.width, 320), Math.max(320, window.innerWidth - viewportMargin * 2));

  return {
    ...frame,
    width,
    left: Math.min(Math.max(viewportMargin, frame.left), Math.max(viewportMargin, window.innerWidth - width - viewportMargin)),
    top: Math.min(Math.max(viewportMargin, frame.top), Math.max(viewportMargin, window.innerHeight - 176 - viewportMargin)),
  };
}

/**
 * The character set for a file that is not UTF-8: the host's terminal set when it has one, else a
 * guess from the system language (Turkish servers mostly use ISO-8859-9).
 */
function editFallbackEncoding(session: Session) {
  const hostEncoding = session.host.terminal?.encoding;
  if (hostEncoding && hostEncoding !== "utf-8") {
    return hostEncoding;
  }
  return navigator.language.toLowerCase().startsWith("tr") ? "iso-8859-9" : "utf-8";
}

/** Width of the Show Timestamps column ("00:00:00" in the terminal font, a bit smaller). */
function timestampColumnWidth(fontSize: number) {
  return Math.ceil(Math.max(9, fontSize - 2) * 0.62 * 8) + 2;
}

function getTerminalFontWeight(fontStyle: TerminalFontStyle) {
  return fontStyle === "bold" || fontStyle === "boldItalic" ? "bold" : "normal";
}



function normalizePasteTextForDialog(text: string) {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function normalizePasteTextForTerminal(text: string) {
  return normalizePasteTextForDialog(text).replace(/\n/g, "\r");
}

/** Lines the paste sends: blank lines count, a final line break only ends the last line. */
function countPasteLines(text: string) {
  return normalizePasteTextForDialog(text).replace(/\n$/, "").split("\n").length;
}

/** Lines with visible content - typed input (Alt+Enter, IME) is not mistaken for a paste. */
function countContentLines(text: string) {
  return normalizePasteTextForDialog(text).replace(/\n+$/, "").split("\n").length;
}

/** Written (dim) under a session that ended; Enter in that terminal connects again. */
const RECONNECT_HINT = "\x1b[2mPress Enter to reconnect.\x1b[22m";

const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";

const TerminalPane = forwardRef<TerminalPaneHandle, TerminalPaneProps>(function TerminalPane({ session, isActive, uiScale, terminalAppearance, terminalScheme, scrollback, selectionStyle, wordDelimiters, scrollOnOutput, keepFullScreenOutput, backspaceKey, highlights, broadcastTo, onCommandDone, recordingDirectory, focusVersion, isInteractionBlocked, reconnectToken = 0, onStatusChange, onActivity, onBell, onNotice, onSftpTransferActivityChange, onTranscriptRecordingActivityChange, onCloseSession, onProtectionChange, onReconnectingChange, pasteDialogBounds: storedPasteDialogBounds, onPasteDialogBoundsChange }, ref) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const reconnectRef = useRef<(() => void) | null>(null);
  const protection = useSessionProtection({
    sessionId: session.id,
    protection: session.protection,
    protectOnConnect: session.protectOnConnect,
    status: session.status,
    terminalRef,
    reconnectRef,
    onProtectionChange,
    onReconnectingChange,
  });
  // the connection effect must not run again when these change
  const protectionApiRef = useRef(protection);
  protectionApiRef.current = protection;
  const sessionStateRef = useRef({ status: session.status, reconnecting: Boolean(session.reconnecting) });
  sessionStateRef.current = { status: session.status, reconnecting: Boolean(session.reconnecting) };
  const fitAddonRef = useRef<FitAddon | null>(null);
  const lastDimensionsRef = useRef({ cols: 0, rows: 0 });
  const syncTerminalSizeRef = useRef<((force?: boolean) => void) | null>(null);
  const copySelectionRef = useRef<() => void>(() => undefined);
  const pasteFromClipboardRef = useRef<() => void>(() => undefined);
  const openFindRef = useRef<() => void>(() => undefined);
  const saveTranscriptRef = useRef<() => void>(() => undefined);
  const toggleRecordingRef = useRef<() => void>(() => undefined);
  const isTranscriptRecordingRef = useRef(false);
  const isTranscriptRecordingStartingRef = useRef(false);
  const disconnectRef = useRef<() => void>(() => undefined);
  const pasteDialogRef = useRef<HTMLDivElement | null>(null);
  const storedPasteDialogBoundsRef = useRef(storedPasteDialogBounds);
  const customSelectionRef = useRef<TerminalSelectionRange | null>(null);
  const isCustomSelectingRef = useRef(false);
  const customClickTrackerRef = useRef({ lastAt: 0, x: 0, y: 0, count: 0 });
  const wordDelimitersRef = useRef(wordDelimiters);
  wordDelimitersRef.current = wordDelimiters;
  const scrollOnOutputRef = useRef(scrollOnOutput);
  scrollOnOutputRef.current = scrollOnOutput;
  const keepFullScreenOutputRef = useRef(keepFullScreenOutput);
  keepFullScreenOutputRef.current = keepFullScreenOutput;
  const backspaceKeyRef = useRef(backspaceKey);
  backspaceKeyRef.current = backspaceKey;
  const highlightsRef = useRef(highlights);
  highlightsRef.current = highlights;
  const broadcastToRef = useRef(broadcastTo);
  broadcastToRef.current = broadcastTo;
  const rescanHighlightsRef = useRef<(() => void) | null>(null);
  const notifyWhenDoneRef = useRef(Boolean(session.notifyWhenDone));
  notifyWhenDoneRef.current = Boolean(session.notifyWhenDone);
  const onCommandDoneRef = useRef(onCommandDone);
  onCommandDoneRef.current = onCommandDone;
  const commandWatchRef = useRef<{ noteInput(text: string): void; beginScript(): void; endScript(): void } | null>(null);
  const showTimestamps = Boolean(session.showTimestamps);
  const showTimestampsRef = useRef(showTimestamps);
  showTimestampsRef.current = showTimestamps;
  const timestampsRef = useRef<TimestampTracker | null>(null);
  const refreshTimestampsRef = useRef<() => void>(() => undefined);
  const [timestampLabels, setTimestampLabels] = useState<TimestampLabel[]>([]);
  const [jumpFlash, setJumpFlash] = useState<{ top: number; left: number; width: number; height: number; key: number } | null>(null);
  const findPanelRef = useRef<HTMLFormElement | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const terminalFindRef = useRef<TerminalFind | null>(null);
  const clearCustomSelectionRef = useRef<() => void>(() => undefined);
  const terminalAppearanceRef = useRef(terminalAppearance);
  const isInteractionBlockedRef = useRef(isInteractionBlocked);
  const [pendingPaste, setPendingPaste] = useState<string | null>(null);
  const [customSelectionRects, setCustomSelectionRects] = useState<TerminalSelectionRect[]>([]);
  const [isFindOpen, setIsFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findStatus, setFindStatus] = useState("");
  const [isFindCaseSensitive, setIsFindCaseSensitive] = useState(false);
  const [isFindWholeWord, setIsFindWholeWord] = useState(false);
  const [isFindRegex, setIsFindRegex] = useState(false);
  const findQueryRef = useRef("");
  findQueryRef.current = findQuery;
  const [isTranscriptRecording, setIsTranscriptRecording] = useState(false);
  const [isTranscriptRecordingStarting, setIsTranscriptRecordingStarting] = useState(false);
  const [transcriptRecordingPath, setTranscriptRecordingPath] = useState("");
  const [isSftpOpen, setIsSftpOpen] = useState(false);
  // "terminal", "sftp", or the id of a file open in the built-in editor (a tab after SFTP)
  const [activeTerminalView, setActiveTerminalView] = useState<string>("terminal");
  const [editorTabs, setEditorTabs] = useState<EditorTab[]>([]);
  const editorTabsRef = useRef(editorTabs);
  editorTabsRef.current = editorTabs;
  const activeTerminalViewRef = useRef(activeTerminalView);
  activeTerminalViewRef.current = activeTerminalView;
  const [pendingSftpCloseConfirm, setPendingSftpCloseConfirm] = useState(false);
  const [sftpCloseConfirmFrame, setSftpCloseConfirmFrame] = useState<SftpCloseConfirmFrame>(() => createDefaultSftpCloseConfirmFrame());
  const [sftpActivity, setSftpActivity] = useState<SftpActivity>({ active: false });
  const [sftpReveal, setSftpReveal] = useState<{ path: string; seq: number } | null>(null);
  const onBellRef = useRef(onBell);
  onBellRef.current = onBell;
  const onNoticeRef = useRef(onNotice);
  onNoticeRef.current = onNotice;
  const sftpForwardedActivityRef = useRef<SftpActivity>({ active: false });
  const pendingPasteRef = useRef<string | null>(pendingPaste);
  const antiIdleDefaults = useAntiIdleDefaults();
  const antiIdleDefaultsRef = useRef(antiIdleDefaults);
  antiIdleDefaultsRef.current = antiIdleDefaults;
  const [pasteDialogBounds, setPasteDialogBounds] = useState(storedPasteDialogBounds);

  terminalAppearanceRef.current = terminalAppearance;
  const terminalSchemeRef = useRef(terminalScheme);
  terminalSchemeRef.current = terminalScheme;
  isInteractionBlockedRef.current = isInteractionBlocked;
  isTranscriptRecordingRef.current = isTranscriptRecording;
  isTranscriptRecordingStartingRef.current = isTranscriptRecordingStarting;
  pendingPasteRef.current = pendingPaste;
  storedPasteDialogBoundsRef.current = storedPasteDialogBounds;

  useEffect(() => {
    setPasteDialogBounds(storedPasteDialogBounds);
  }, [storedPasteDialogBounds]);

  useImperativeHandle(ref, () => ({
    beginScript() {
      commandWatchRef.current?.beginScript();
    },
    endScript() {
      commandWatchRef.current?.endScript();
    },
    protect() {
      void protectionApiRef.current.protect();
    },
    unprotect() {
      void protectionApiRef.current.stopProtection();
    },
    copySelection() {
      copySelectionRef.current();
    },
    pasteFromClipboard() {
      pasteFromClipboardRef.current();
    },
    openFind() {
      openFindRef.current();
    },
    openSftp() {
      openSftpPanel();
    },
    saveTranscript() {
      saveTranscriptRef.current();
    },
    toggleRecording() {
      toggleRecordingRef.current();
    },
    disconnect() {
      disconnectRef.current();
    },
    focus() {
      terminalRef.current?.focus();
    },
  }), []);

  const openFindPanel = useCallback(() => {
    // a fresh search starts at the bottom (the latest output), not at an old match
    terminalFindRef.current?.clear();
    setFindStatus("");
    setIsFindOpen(true);
    window.setTimeout(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    }, 0);
  }, []);

  openFindRef.current = openFindPanel;

  const closeFindPanel = () => {
    terminalFindRef.current?.clear();
    setIsFindOpen(false);
    setFindStatus("");
    terminalRef.current?.focus();
  };

  const markTranscriptRecordingStopped = () => {
    if (!isTranscriptRecordingRef.current) {
      return;
    }

    isTranscriptRecordingRef.current = false;
    setIsTranscriptRecording(false);
    setTranscriptRecordingPath("");
    onTranscriptRecordingActivityChange(session.id, { active: false });
  };

  disconnectRef.current = () => {
    window.shellium?.terminal.disconnect(session.id).catch(() => undefined);
    window.shellium?.sftp.disconnect(session.id).catch(() => undefined);
    markTranscriptRecordingStopped();
    setIsSftpOpen(false);
    terminalRef.current?.writeln("\r\n[Disconnected]");
    terminalRef.current?.writeln(RECONNECT_HINT);
    onStatusChange(session.id, "disconnected");
    if (session.protection) {
      protection.showNotice("info", "Disconnected. The protected session keeps running on the server; Reconnect (tab menu) goes back into it.", 12000);
    }
  };

  const getTerminalTranscript = () => {
    const terminal = terminalRef.current;

    if (!terminal) {
      return "";
    }

    const lines: string[] = [];
    // with Show Timestamps on, each line starts with the time it began, as on screen
    const timestamps = showTimestampsRef.current ? timestampsRef.current : null;

    for (let line = 0; line < terminal.buffer.active.length; line += 1) {
      const text = terminal.buffer.active.getLine(line)?.translateToString(true) ?? "";
      if (!timestamps) {
        lines.push(text);
        continue;
      }
      const time = timestamps.timeAt(line);
      lines.push(text ? (time === null ? "           " : `[${formatTimestamp(time)}] `) + text : "");
    }

    while (lines.length > 0 && lines[lines.length - 1].trim().length === 0) {
      lines.pop();
    }

    return lines.join("\n");
  };

  const saveTerminalTranscript = () => {
    const transcript = getTerminalTranscript();

    if (!transcript.trim()) {
      onNotice(session.id, "No terminal output to save");
      return;
    }

    window.shellium?.terminal.saveTranscript({
      title: session.title?.trim() || session.host.name,
      transcript,
    })
      .then((result) => {
        if (!result?.canceled && result?.filePath) {
          onNotice(session.id, "Transcript saved: " + result.filePath);
        }
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : "Terminal transcript could not be saved.";
        onNotice(session.id, "Transcript save failed: " + message);
      });
  };

  saveTranscriptRef.current = saveTerminalTranscript;

  const startTranscriptRecording = () => {
    if (isTranscriptRecordingStartingRef.current) {
      return;
    }
    isTranscriptRecordingStartingRef.current = true;
    setIsTranscriptRecordingStarting(true);
    onTranscriptRecordingActivityChange(session.id, { active: false, starting: true });

    window.shellium?.terminal.startRecording({
      sessionId: session.id,
      title: session.title?.trim() || session.host.name,
      directoryPath: recordingDirectory,
    })
      .then((result) => {
        if (result?.canceled) {
          onTranscriptRecordingActivityChange(session.id, { active: false, starting: false });
          return;
        }

        isTranscriptRecordingRef.current = true;
        setIsTranscriptRecording(true);
        setTranscriptRecordingPath(result?.filePath ?? "");
        onTranscriptRecordingActivityChange(session.id, { active: true, starting: false, filePath: result?.filePath, startedAt: Date.now() });
        onNotice(session.id, "Recording started" + (result?.filePath ? ": " + result.filePath : ""));
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : "Terminal recording could not be started.";
        onTranscriptRecordingActivityChange(session.id, { active: false, starting: false });
        onNotice(session.id, "Recording start failed: " + message);
      })
      .finally(() => {
        isTranscriptRecordingStartingRef.current = false;
        setIsTranscriptRecordingStarting(false);
      });
  };

  const stopTranscriptRecording = () => {
    window.shellium?.terminal.stopRecording(session.id)
      .then((result) => {
        isTranscriptRecordingRef.current = false;
        setIsTranscriptRecording(false);
        setTranscriptRecordingPath("");
        onTranscriptRecordingActivityChange(session.id, { active: false, starting: false });
        onNotice(session.id, "Recording stopped" + (result?.filePath ? ": " + result.filePath : ""));
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : "Terminal recording could not be stopped.";
        onNotice(session.id, "Recording stop failed: " + message);
      });
  };

  const toggleTranscriptRecording = () => {
    if (isTranscriptRecordingRef.current) {
      stopTranscriptRecording();
      return;
    }

    startTranscriptRecording();
  };

  toggleRecordingRef.current = toggleTranscriptRecording;
  void transcriptRecordingPath;
  const findOptions: TerminalFindOptions = { caseSensitive: isFindCaseSensitive, wholeWord: isFindWholeWord, regex: isFindRegex };

  /**
   * "older" goes up the scrollback (Enter), "newer" down (Shift+Enter). `incremental` (typing) keeps
   * the current match while it still fits. The query is not trimmed: " ORA-" finds what it says.
   */
  const runFind = (direction: "older" | "newer", incremental = false, query = findQuery, options = findOptions) => {
    const terminalFind = terminalFindRef.current;
    if (!terminalFind) {
      return;
    }
    if (!query) {
      terminalFind.clear();
      setFindStatus("");
      return;
    }
    if (findPatternError(query, options)) {
      terminalFind.clear();
      setFindStatus("Invalid pattern");
      return;
    }
    // the match is shown with xterm's selection: an older selection of ours would be copied instead
    clearCustomSelectionRef.current();
    if (!terminalFind.find(query, options, direction, incremental)) {
      setFindStatus("No matches");
    }
  };

  const changeFindOptions = (next: Partial<TerminalFindOptions>) => {
    const options = { ...findOptions, ...next };
    setIsFindCaseSensitive(options.caseSensitive);
    setIsFindWholeWord(options.wholeWord);
    setIsFindRegex(options.regex);
    runFind("older", true, findQuery, options);
    findInputRef.current?.focus({ preventScroll: true });
  };

  /** Input for the server: also to the other sessions of a running broadcast. */
  const sendInput = (text: string) => {
    window.shellium?.terminal.write(session.id, text);
    for (const targetId of broadcastToRef.current) {
      window.shellium?.terminal.write(targetId, text);
    }
  };
  const sendInputRef = useRef(sendInput);
  sendInputRef.current = sendInput;

  const writeToTerminal = (text: string) => {
    if (!text) {
      return;
    }

    terminalRef.current?.scrollToBottom();
    commandWatchRef.current?.noteInput(text);
    sendInput(text);
  };

  const handleSftpActivityChange = useCallback((activity: SftpActivity) => {
    setSftpActivity((current) => current.active === activity.active && current.direction === activity.direction
      && current.fileName === activity.fileName && current.unsavedEdits === activity.unsavedEdits ? current : activity);
    // The app only tracks running transfers (quit / close-tab confirmation); skip updates that do not change them.
    const forwarded = sftpForwardedActivityRef.current;
    if (forwarded.active !== activity.active || forwarded.direction !== activity.direction || forwarded.fileName !== activity.fileName) {
      sftpForwardedActivityRef.current = activity;
      onSftpTransferActivityChange(session.id, { active: activity.active, direction: activity.direction, fileName: activity.fileName });
    }
  }, [onSftpTransferActivityChange, session.id]);

  const closeSftpPanel = useCallback(() => {
    // Disconnecting also cancels queued transfers and closes files open for editing (main process).
    window.shellium?.sftp.disconnect(session.id).catch(() => undefined);
    setIsSftpOpen(false);
    setActiveTerminalView("terminal");
    setEditorTabs([]);
    setSftpActivity({ active: false });
    sftpForwardedActivityRef.current = { active: false };
    onSftpTransferActivityChange(session.id, { active: false });
    terminalRef.current?.focus();
  }, [onSftpTransferActivityChange, session.id]);

  const openSftpPanel = () => {
    setIsSftpOpen(true);
    setActiveTerminalView("sftp");
  };

  // Ctrl+click on a link in the output (terminalLinks.ts): web addresses go to the browser, paths to SFTP.
  const openTerminalLinkRef = useRef<(link: TerminalLink) => void>(() => undefined);
  openTerminalLinkRef.current = (link) => {
    if (link.kind === "url") {
      window.shellium?.app.openExternal(link.text).catch((error: unknown) => {
        onNotice(session.id, `Could not open ${link.text}: ${error instanceof Error ? error.message : String(error)}`);
      });
      return;
    }

    setIsSftpOpen(true);
    setActiveTerminalView("sftp");
    setSftpReveal((current) => ({ path: link.text, seq: (current?.seq ?? 0) + 1 }));
  };

  // Built-in editor: open a file in a tab (or show its tab), close it, load it again from the server.
  const openEditor = (remotePath: string) => {
    const open = editorTabsRef.current.find((tab) => tab.remotePath === remotePath);
    if (open) {
      setActiveTerminalView(open.id);
      return Promise.resolve();
    }
    const api = window.shellium?.sftp;
    if (!api) {
      return Promise.resolve();
    }
    return withSftpConnection(session, () => api.editOpen(session.id, remotePath, editFallbackEncoding(session)))
      .then(({ edit, document }) => {
        setEditorTabs((current) => current.some((tab) => tab.id === edit.id) ? current : [...current, { id: edit.id, remotePath, document, dirty: false }]);
        setActiveTerminalView(edit.id);
      });
  };

  const confirmDiscard = (tab: EditorTab, action: string) => !tab.dirty ? Promise.resolve(true) : askConfirm({
    title: `${action} without saving?`,
    body: `${tab.remotePath} has changes that are not saved on the server. They will be lost.`,
    confirmLabel: action,
    tone: "danger",
  });

  const closeEditor = (editId: string) => {
    const tab = editorTabsRef.current.find((item) => item.id === editId);
    if (!tab) {
      return;
    }
    void confirmDiscard(tab, "Close").then((confirmed) => {
      if (!confirmed) {
        return;
      }
      window.shellium?.sftp.editStop(editId).catch(() => undefined);
      setEditorTabs((current) => current.filter((item) => item.id !== editId));
      setActiveTerminalView((current) => (current === editId ? "sftp" : current));
    });
  };

  const reloadEditor = useCallback((editId: string) => {
    const tab = editorTabsRef.current.find((item) => item.id === editId);
    const api = window.shellium?.sftp;
    if (!tab || !api) {
      return;
    }
    void confirmDiscard(tab, "Reload").then(async (confirmed) => {
      if (!confirmed) {
        return;
      }
      await api.editStop(editId).catch(() => undefined);
      try {
        const { edit, document } = await withSftpConnection(session, () => api.editOpen(session.id, tab.remotePath, editFallbackEncoding(session)));
        setEditorTabs((current) => current.map((item) => (item.id === editId ? { id: edit.id, remotePath: tab.remotePath, document, dirty: false } : item)));
        setActiveTerminalView((current) => (current === editId ? edit.id : current));
      } catch (error) {
        setEditorTabs((current) => current.filter((item) => item.id !== editId));
        setActiveTerminalView("sftp");
        onNoticeRef.current(session.id, `Could not open ${tab.remotePath}: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
    // confirmDiscard only reads its argument
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);

  const handleEditorDirtyChange = useCallback((editId: string, dirty: boolean) => {
    setEditorTabs((current) => current.map((tab) => (tab.id === editId && tab.dirty !== dirty ? { ...tab, dirty } : tab)));
  }, []);

  // The main process ended an edit (SFTP closed, session ended): its tab goes too.
  useEffect(() => window.shellium?.sftp.onEdit((edit) => {
    if (edit.status === "closed" && editorTabsRef.current.some((tab) => tab.id === edit.id)) {
      setEditorTabs((current) => current.filter((tab) => tab.id !== edit.id));
      setActiveTerminalView((current) => (current === edit.id ? "sftp" : current));
    }
  }), []);

  const unsavedEditorCount = editorTabs.filter((tab) => tab.dirty).length;
  const unsavedEdits = (sftpActivity.unsavedEdits ?? 0) + unsavedEditorCount;

  const requestCloseSftpPanel = () => {
    if (sftpActivity.active || unsavedEdits) {
      setSftpCloseConfirmFrame(createDefaultSftpCloseConfirmFrame());
      setPendingSftpCloseConfirm(true);
      return;
    }

    closeSftpPanel();
  };

  const cancelSftpCloseConfirm = () => {
    setPendingSftpCloseConfirm(false);
  };
  useEscapeLayer(cancelSftpCloseConfirm, pendingSftpCloseConfirm);

  const confirmSftpClose = () => {
    setPendingSftpCloseConfirm(false);
    closeSftpPanel();
  };

  const handleSftpCloseConfirmDragPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0 || event.target instanceof HTMLElement && event.target.closest("button, input, textarea, select")) {
      return;
    }

    event.preventDefault();
    const startX = event.clientX;
    const startY = event.clientY;
    const startFrame = sftpCloseConfirmFrame;

    const handlePointerMove = (moveEvent: PointerEvent) => {
      setSftpCloseConfirmFrame(clampSftpCloseConfirmFrame({
        ...startFrame,
        left: startFrame.left + moveEvent.clientX - startX,
        top: startFrame.top + moveEvent.clientY - startY,
      }));
    };

    const handlePointerUp = () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp);
  };

  const getActiveSftpTransferCloseMessage = () => {
    if (!sftpActivity.active && unsavedEdits) {
      return unsavedEdits === 1
        ? "A file you edited has changes that are not uploaded. Closing SFTP throws them away. Are you sure?"
        : `${unsavedEdits} files you edited have changes that are not uploaded. Closing SFTP throws them away. Are you sure?`;
    }

    if (sftpActivity.direction === "upload") {
      return "An upload is in progress or queued. Closing this view will interrupt it. Are you sure?";
    }

    if (sftpActivity.direction === "download") {
      return "A download is in progress or queued. Closing this view will interrupt it. Are you sure?";
    }

    return "A file transfer is currently in progress. Closing this view will interrupt the transfer. Are you sure?";
  };

  const handleConfirmPaste = () => {
    if (pendingPaste) {
      writeToTerminal(normalizePasteTextForTerminal(pendingPaste));
    }

    setPendingPaste(null);
    terminalRef.current?.focus();
  };

  const handleCancelPaste = () => {
    setPendingPaste(null);
    terminalRef.current?.focus();
  };
  useEscapeLayer(handleCancelPaste, pendingPaste !== null);

  const getPasteDialogViewportSize = useCallback(() => {
    const rect = pasteDialogRef.current?.parentElement?.getBoundingClientRect() ?? containerRef.current?.parentElement?.getBoundingClientRect();

    return {
      width: rect?.width ?? window.innerWidth,
      height: rect?.height ?? window.innerHeight,
    };
  }, []);

  const clampPasteDialogBounds = useCallback((bounds: PasteDialogBounds): PasteDialogBounds => {
    const viewport = getPasteDialogViewportSize();
    const maxWidth = Math.max(320, viewport.width - pasteDialogViewportMargin * 2);
    const maxHeight = Math.max(240, viewport.height - pasteDialogViewportMargin * 2);
    const width = Math.min(maxWidth, Math.max(420, bounds.width));
    const height = Math.min(maxHeight, Math.max(300, bounds.height));
    const maxLeft = Math.max(pasteDialogViewportMargin, viewport.width - width - pasteDialogViewportMargin);
    const maxTop = Math.max(pasteDialogViewportMargin, viewport.height - height - pasteDialogViewportMargin);

    return {
      left: Math.min(maxLeft, Math.max(pasteDialogViewportMargin, bounds.left)),
      top: Math.min(maxTop, Math.max(pasteDialogViewportMargin, bounds.top)),
      width,
      height,
    };
  }, [getPasteDialogViewportSize]);

  const centerPasteDialogBounds = useCallback((bounds: PasteDialogBounds): PasteDialogBounds => {
    const viewport = getPasteDialogViewportSize();
    const clamped = clampPasteDialogBounds({
      ...bounds,
      left: 0,
      top: 0,
    });

    return clampPasteDialogBounds({
      ...clamped,
      left: Math.round((viewport.width - clamped.width) / 2),
      top: Math.round((viewport.height - clamped.height) / 2),
    });
  }, [clampPasteDialogBounds, getPasteDialogViewportSize]);


  const handlePasteDialogHeaderPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.target instanceof HTMLElement && event.target.closest("button")) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();

    const startX = event.clientX;
    const startY = event.clientY;
    const startBounds = pasteDialogBounds;

    const handlePointerMove = (moveEvent: PointerEvent) => {
      setPasteDialogBounds(clampPasteDialogBounds({
        ...startBounds,
        left: startBounds.left + moveEvent.clientX - startX,
        top: startBounds.top + moveEvent.clientY - startY,
      }));
    };

    const handlePointerUp = () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      syncPasteDialogBounds();
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp, { once: true });
  };

  const syncPasteDialogBounds = () => {
    const dialogRect = pasteDialogRef.current?.getBoundingClientRect();
    const viewportRect = pasteDialogRef.current?.parentElement?.getBoundingClientRect();

    if (!dialogRect || !viewportRect) {
      return;
    }

    const nextBounds = clampPasteDialogBounds({
      left: dialogRect.left - viewportRect.left,
      top: dialogRect.top - viewportRect.top,
      width: dialogRect.width,
      height: dialogRect.height,
    });
    setPasteDialogBounds(nextBounds);
    onPasteDialogBoundsChange(nextBounds);
  };
  useEffect(() => {
    if (!containerRef.current) {
      return;
    }

    const container = containerRef.current;
    const initialAppearance = terminalAppearanceRef.current;
    const terminal = new Terminal({
      cursorBlink: true,
      // xterm's default hollow box lost its top and bottom edges on some screens ("| |")
      cursorInactiveStyle: "none",
      // Off, as in any real terminal: the server's pty already sends CR LF, and a bare LF is "cursor
      // down" (terminfo cud1) that full-screen programs (top, vim, mc) use to move without a CR.
      convertEol: false,
      // With "keep full-screen output", a cleared screen (vi starting, `clear`) goes to the scrollback.
      scrollOnEraseInDisplay: keepFullScreenOutputRef.current,
      // terminal.unicode (Unicode 11 widths) is a proposed API in xterm 6
      allowProposedApi: true,
      fontFamily: terminalFontStack(initialAppearance.fontFamily),
      fontSize: initialAppearance.fontSize,
      fontWeight: getTerminalFontWeight(initialAppearance.fontStyle),
      fontWeightBold: "bold",
      lineHeight: 1.15,
      scrollback,
      theme: xtermTheme(terminalSchemeRef.current),
    });
    const fitAddon = new FitAddon();

    terminal.loadAddon(fitAddon);
    terminal.open(container);
    terminalRef.current = terminal;
    fitAddonRef.current = fitAddon;

    // Unicode 11 character widths: emoji and other wide characters take the two cells the server
    // expects, so columns and box drawing after them stay aligned.
    terminal.loadAddon(new Unicode11Addon());
    terminal.unicode.activeVersion = "11";

    // Drawn on the GPU (WebGL): far less CPU for fast output (tail -f, long query results). Without
    // WebGL2, or when the context is lost (driver reset, too many tabs), xterm's DOM renderer takes over.
    let webglAddon: WebglAddon | null = null;
    try {
      const addon = new WebglAddon();
      addon.onContextLoss(() => {
        addon.dispose();
        webglAddon = null;
      });
      terminal.loadAddon(addon);
      webglAddon = addon;
    } catch {
      webglAddon = null;
    }
    // Glyphs are cached in a texture: redraw them once the bundled fonts have loaded.
    const handleFontsLoaded = () => webglAddon?.clearTextureAtlas();
    document.fonts?.addEventListener("loadingdone", handleFontsLoaded);

    const bellDisposable = terminal.onBell(() => onBellRef.current(session.id));

    // vi / less / top: kept on the normal screen when "keep full-screen output" is on (SecureCRT)
    const alternateScreenDisposable = trackAlternateScreen(terminal, () => keepFullScreenOutputRef.current);

    const showFindResults = ({ index, count, limited }: TerminalFindResults) => {
      const total = limited ? `${count}+` : String(count);
      if (count === 0) {
        setFindStatus(findQueryRef.current ? "No matches" : "");
      } else {
        setFindStatus(index >= 0 ? `${index + 1} of ${total}` : `${total} matches`);
      }
    };
    const terminalFind = createTerminalFind(terminal, showFindResults);
    terminalFindRef.current = terminalFind;

    const writeClipboardText = (text: string) => {
      window.shellium?.clipboard.writeText(text).catch(() => undefined);
      navigator.clipboard?.writeText(text).catch(() => undefined);
    };

    const readClipboardText = async () => {
      const electronText = await window.shellium?.clipboard.readText();

      if (electronText) {
        return electronText;
      }

      try {
        return await navigator.clipboard?.readText() ?? "";
      } catch {
        return "";
      }
    };

    const hasMeaningfulSelection = (selection: string) => selection.replace(/[\s\u00a0]/g, "").length > 0;

    const normalizeSelectionText = (selection: string) => {
      const lines = selection.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n").map((line) => line.trimEnd());

      while (lines.length > 0 && !hasMeaningfulSelection(lines[lines.length - 1])) {
        lines.pop();
      }

      return lines.join("\n");
    };

    const getLineText = (lineIndex: number) => terminal.buffer.active.getLine(lineIndex)?.translateToString(true) ?? "";
    const getLineTextLength = (lineIndex: number) => getLineText(lineIndex).length;
    const selectionRows: SelectionRows = {
      get length() {
        return terminal.buffer.active.length;
      },
      text: (row) => terminal.buffer.active.getLine(row)?.translateToString(false) ?? "",
      contentLength: getLineTextLength,
      isWrapped: (row) => Boolean(terminal.buffer.active.getLine(row)?.isWrapped),
    };
    /** An Alt+click that has not moved yet selects nothing. */
    const isEmptyBlock = (selection: TerminalSelectionRange) =>
      Boolean(selection.block) && comparePoints(selection.anchor, selection.focus) === 0;

    const getOrderedSelection = () => {
      const selection = customSelectionRef.current;

      if (!selection) {
        return null;
      }

      const { anchor, focus } = selection;
      const isForward = anchor.row < focus.row || (anchor.row === focus.row && anchor.column <= focus.column);
      return isForward ? { start: anchor, end: focus } : { start: focus, end: anchor };
    };

    const getCustomSelectionText = () => {
      const selection = customSelectionRef.current;
      if (selection?.block) {
        return isEmptyBlock(selection) ? "" : normalizeSelectionText(getBlockText(selectionRows, selection.anchor, selection.focus));
      }

      const range = getOrderedSelection();

      if (!range) {
        return "";
      }

      const buffer = terminal.buffer.active;
      const lines: string[] = [];
      // A long line (an ssh key, a long command) that the terminal wrapped onto several rows is one
      // line: its rows are joined without line breaks, so pasting it runs one command, not several.
      let current = "";
      let continues = false;

      for (let row = range.start.row; row <= range.end.row; row += 1) {
        const wrapsOn = row < range.end.row && Boolean(buffer.getLine(row + 1)?.isWrapped);
        // keep the spaces at the end of a row that continues: they belong to the text
        const line = wrapsOn ? buffer.getLine(row)?.translateToString(false) ?? "" : getLineText(row);
        const startColumn = row === range.start.row ? range.start.column : 0;
        const endColumn = row === range.end.row ? range.end.column : line.length;
        const piece = endColumn > startColumn ? line.slice(startColumn, Math.min(endColumn, line.length)) : "";

        if (wrapsOn) {
          current += piece;
          continues = true;
          continue;
        }

        current += piece.trimEnd();
        if (current || (!continues && endColumn > startColumn)) {
          lines.push(current);
        }
        current = "";
        continues = false;
      }

      return normalizeSelectionText(lines.join("\n"));
    };

    const copySelectionToClipboard = () => {
      const selection = getCustomSelectionText() || normalizeSelectionText(terminal.getSelection());

      if (selection && hasMeaningfulSelection(selection)) {
        writeClipboardText(selection);
      }
    };

    const scheduleSelectionCopy = () => {
      window.setTimeout(copySelectionToClipboard, 0);
      window.setTimeout(copySelectionToClipboard, 40);
      window.setTimeout(copySelectionToClipboard, 120);
    };

    const handleSelectionChange = () => {
      const selection = terminal.getSelection();

      if (selection && !hasMeaningfulSelection(selection)) {
        terminal.clearSelection();
      }
    };

    /**
     * Every paste ends here (right / middle click, Ctrl+Shift+V, Shift+Insert, Win+V, the toolbar).
     * Text without a line break is typed straight away. Anything with a line break - even one line
     * followed by a blank line - opens the review dialog exactly as copied: nothing is dropped and
     * nothing runs before the user confirms.
     */
    const handlePastedText = (text: string) => {
      const normalized = normalizePasteTextForDialog(text);
      if (!normalized) {
        return;
      }

      terminal.scrollToBottom();
      if (normalized.includes("\n")) {
        setPasteDialogBounds(centerPasteDialogBounds(storedPasteDialogBoundsRef.current));
        setPendingPaste(normalized);
        return;
      }

      noteCommandInput(normalized);
      sendInputRef.current(normalized);
    };

    const writeTerminalInput = (text: string) => {
      if (!text) {
        return;
      }

      // xterm's own paste (only if one slips past the paste listener below) arrives wrapped in
      // bracketed-paste markers when the remote shell enabled that mode.
      if (text.startsWith(BRACKETED_PASTE_START) && text.endsWith(BRACKETED_PASTE_END)) {
        handlePastedText(text.slice(BRACKETED_PASTE_START.length, -BRACKETED_PASTE_END.length));
        return;
      }

      if (text.length > 1 && countContentLines(text) > 1) {
        handlePastedText(text);
        return;
      }

      noteCommandInput(text);
      sendInputRef.current(text);
    };

    const pasteFromClipboard = () => {
      readClipboardText().then(handlePastedText).catch(() => undefined);
    };

    copySelectionRef.current = copySelectionToClipboard;
    pasteFromClipboardRef.current = pasteFromClipboard;

    terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown") {
        return true;
      }

      const key = event.key.toLowerCase();
      const modifier = event.ctrlKey || event.metaKey;
      const isCopy = modifier && event.shiftKey && key === "c";
      const isPaste = (modifier && event.shiftKey && key === "v")
        || (event.shiftKey && !modifier && !event.altKey && event.key === "Insert");
      // Ctrl+F stays the remote side's (bash forward-char, less / vim page down), as in SecureCRT.
      const isFind = modifier && event.shiftKey && !event.altKey && key === "f";
      // Ctrl+Up / Ctrl+Down (Cmd on a Mac): to the previous / next command typed at a prompt. While a
      // full-screen program runs (vim, less, mc) the keys are its own.
      const jumpModifier = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      const isJump = jumpModifier && !event.shiftKey && !event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown");
      // Ctrl+Shift+A: select and copy the output of that command (or of the last one)
      const isSelectOutput = modifier && event.shiftKey && !event.altKey && key === "a";

      if (isJump && !isFullScreenProgram(terminal)) {
        event.preventDefault();
        jumpToCommand(event.key === "ArrowUp" ? "up" : "down");
        return false;
      }

      if (isSelectOutput) {
        event.preventDefault();
        selectCommandOutput();
        return false;
      }

      // Returning false only stops xterm; the browser would still run its own default for the key.
      // For Shift+Insert / Ctrl+Shift+V that is a native paste into xterm's textarea, whose "paste"
      // event (handled below for Win+V) typed a one-line clipboard a second time.
      if (isCopy) {
        event.preventDefault();
        copySelectionToClipboard();
        return false;
      }

      if (isPaste) {
        event.preventDefault();
        pasteFromClipboard();
        return false;
      }

      if (isFind) {
        event.preventDefault();
        openFindPanel();
        return false;
      }

      // PageUp / PageDown scroll the scrollback at the shell (bash would otherwise walk the command
      // history with them); while a full-screen program runs (less, vim, mc, top) they go to it, as in
      // SecureCRT. Shift+PageUp / PageDown always scroll.
      const isPageKey = !modifier && !event.altKey && (event.key === "PageUp" || event.key === "PageDown");
      const isScrollKey = isPageKey && (event.shiftKey || !isFullScreenProgram(terminal));
      if (isScrollKey) {
        event.preventDefault();
        terminal.scrollPages(event.key === "PageUp" ? -1 : 1);
        return false;
      }

      if (event.key === "Backspace" && !modifier && !event.altKey && backspaceKeyRef.current === "ctrl-h") {
        event.preventDefault();
        // through onData like any key, so a closed tab ignores it as well
        terminal.input("\x08");
        return false;
      }

      return true;
    });

    // A tab whose session is over: Enter connects again in the same terminal (scrollback stays), a
    // protected one goes back into its tmux / screen session. Other keys go nowhere.
    const dataDisposable = terminal.onData((data) => {
      const state = sessionStateRef.current;
      if (state.status !== "disconnected" || state.reconnecting) {
        writeTerminalInput(data);
        return;
      }
      if (data !== "\r") {
        return;
      }
      // a second Enter before the next render must not connect twice
      sessionStateRef.current = { ...state, status: "connecting" };
      if (protectionApiRef.current.isProtected()) {
        protectionApiRef.current.reconnectNow();
      } else {
        terminal.writeln("\r\n[Reconnecting]");
        reconnectRef.current?.();
      }
    });

    // While text is being selected with the mouse the view stands still (like SecureCRT): output that
    // arrives meanwhile is held and written when the button is released. Very large amounts are
    // written anyway so memory stays bounded.
    let heldOutput: string[] = [];
    let heldOutputLength = 0;
    const flushHeldOutput = () => {
      if (heldOutput.length === 0) {
        return;
      }
      const data = heldOutput.join("");
      heldOutput = [];
      heldOutputLength = 0;
      terminal.write(data);
    };

    const disposeData = window.shellium?.terminal.onData((payload) => {
      if (payload.sessionId === session.id) {
        if (isCustomSelectingRef.current && heldOutputLength + payload.data.length <= 8 * 1024 * 1024) {
          heldOutput.push(payload.data);
          heldOutputLength += payload.data.length;
        } else {
          flushHeldOutput();
          terminal.write(payload.data);
        }
        onActivity(session.id);
      }
    });

    const disposeExit = window.shellium?.terminal.onExit((payload) => {
      if (payload.sessionId === session.id) {
        markTranscriptRecordingStopped();
        terminal.writeln(`\r\n[${payload.reason}]`);
        onStatusChange(session.id, "disconnected");
        if (!protectionApiRef.current.handleExit(payload)) {
          terminal.writeln(RECONNECT_HINT);
        }
      }
    });

    // `clamp`: a pointer outside the terminal (a selection drag that left it) gives the nearest
    // edge cell instead of nothing, so the drag keeps extending the selection.
    const getTerminalCellFromPointer = (event: MouseEvent | PointerEvent, clamp = false) => {
      const screen = container.querySelector<HTMLElement>(".xterm-screen");

      if (!screen || terminal.cols === 0 || terminal.rows === 0) {
        return null;
      }

      const screenRect = screen.getBoundingClientRect();
      const containerRect = container.getBoundingClientRect();

      if (!clamp && (event.clientX < containerRect.left || event.clientX > containerRect.right || event.clientY < containerRect.top || event.clientY > containerRect.bottom)) {
        return null;
      }

      const cellWidth = screenRect.width / terminal.cols;
      const cellHeight = screenRect.height / terminal.rows;

      if (!Number.isFinite(cellWidth) || !Number.isFinite(cellHeight) || cellWidth <= 0 || cellHeight <= 0) {
        return null;
      }

      const rawColumn = Math.floor((event.clientX - screenRect.left) / cellWidth);
      const rawRow = Math.floor((event.clientY - screenRect.top) / cellHeight);

      return {
        column: Math.max(0, Math.min(terminal.cols - 1, rawColumn)),
        row: Math.max(0, Math.min(terminal.rows - 1, rawRow)),
      };
    };

    const getSelectablePointFromPointer = (event: MouseEvent | PointerEvent, anchor?: TerminalSelectionPoint, clamp = false) => {
      const cell = getTerminalCellFromPointer(event, clamp);

      if (!cell) {
        return null;
      }

      const row = terminal.buffer.active.viewportY + cell.row;
      const lineLength = getLineTextLength(row);

      if (lineLength === 0) {
        return { row, column: 0 };
      }

      if (!anchor) {
        return { row, column: Math.min(cell.column, lineLength) };
      }

      const isBackward = row < anchor.row || (row === anchor.row && cell.column < anchor.column);
      const column = isBackward ? Math.min(cell.column, lineLength - 1) : Math.min(cell.column + 1, lineLength);
      return { row, column };
    };

    // Links (terminalLinks.ts) are found in the logical line: rows the terminal wrapped are joined, so a
    // long path or address that runs over two rows is still one link. cells[i] is the cell of text[i].
    const getLogicalLine = (row: number) => {
      const buffer = terminal.buffer.active;
      let first = row;
      while (first > 0 && buffer.getLine(first)?.isWrapped && row - first < 64) {
        first -= 1;
      }

      let text = "";
      const cells: Array<{ row: number; x: number }> = [];
      for (let lineRow = first; lineRow < buffer.length && lineRow - first < 128; lineRow += 1) {
        const line = buffer.getLine(lineRow);
        if (!line || (lineRow > first && !line.isWrapped)) {
          break;
        }
        for (let x = 0; x < line.length; x += 1) {
          const cell = line.getCell(x);
          if (!cell || cell.getWidth() === 0) {
            continue;
          }
          const chars = cell.getChars() || " ";
          for (let index = 0; index < chars.length; index += 1) {
            cells.push({ row: lineRow, x });
          }
          text += chars;
        }
      }

      return { text, cells };
    };

    const getLinksOnRow = (row: number) => {
      const { text, cells } = getLogicalLine(row);
      return findTerminalLinks(text).flatMap((link) => {
        const start = cells[link.start];
        const end = cells[link.end - 1];
        return start && end && start.row <= row && end.row >= row ? [{ link, start, end }] : [];
      });
    };

    const getLinkAtCell = (row: number, x: number) => getLinksOnRow(row).find(({ start, end }) =>
      (row > start.row || x >= start.x) && (row < end.row || x <= end.x))?.link ?? null;

    // Links open with Ctrl+click (Cmd+click on a Mac) only: a plain click still selects text. While the
    // key is held over a link it is underlined and the pointer becomes a hand.
    const isMac = window.shellium?.app.platform === "darwin";
    const isLinkModifier = (event: { ctrlKey: boolean; metaKey: boolean }) => (isMac ? event.metaKey : event.ctrlKey);
    const linkModifierName = isMac ? "Cmd" : "Ctrl";
    let hoveredLink: { ilink: ILink; link: TerminalLink } | null = null;
    let isLinkModifierHeld = false;
    const syncLinkHover = () => {
      const armed = Boolean(hoveredLink) && isLinkModifierHeld;
      container.classList.toggle("terminal-link-armed", armed);
      if (hoveredLink?.ilink.decorations) {
        hoveredLink.ilink.decorations.underline = armed;
        hoveredLink.ilink.decorations.pointerCursor = armed;
      }
      container.title = hoveredLink
        ? `${linkModifierName}+click: ${hoveredLink.link.kind === "url" ? "open in the browser" : "show in SFTP"}`
        : "";
    };
    const handleLinkModifierKey = (event: KeyboardEvent) => {
      if (isLinkModifier(event) !== isLinkModifierHeld) {
        isLinkModifierHeld = isLinkModifier(event);
        syncLinkHover();
      }
    };
    const handleLinkWindowBlur = () => {
      isLinkModifierHeld = false;
      syncLinkHover();
    };

    const linkProviderDisposable = terminal.registerLinkProvider({
      provideLinks(bufferLineNumber, callback) {
        const row = bufferLineNumber - 1;
        const links = getLinksOnRow(row).map(({ link, start, end }): ILink => {
          const ilink: ILink = {
            text: link.text,
            range: { start: { x: start.x + 1, y: start.row + 1 }, end: { x: end.x + 1, y: end.row + 1 } },
            decorations: { underline: isLinkModifierHeld, pointerCursor: isLinkModifierHeld },
            // Opened from handlePointerDown: the custom selection takes every left click first.
            activate: () => undefined,
            hover: (event) => {
              hoveredLink = { ilink, link };
              isLinkModifierHeld = isLinkModifier(event);
              // xterm swaps in its own (tracked) decorations right after this callback returns.
              queueMicrotask(syncLinkHover);
            },
            leave: () => {
              if (hoveredLink?.ilink === ilink) {
                hoveredLink = null;
                syncLinkHover();
              }
            },
          };
          return ilink;
        });
        callback(links.length > 0 ? links : undefined);
      },
    });
    window.addEventListener("keydown", handleLinkModifierKey, true);
    window.addEventListener("keyup", handleLinkModifierKey, true);
    window.addEventListener("blur", handleLinkWindowBlur);

    const buildSelectionRects = () => {
      const range = getOrderedSelection();
      const screen = container.querySelector<HTMLElement>(".xterm-screen");

      if (!range || !screen || terminal.cols === 0 || terminal.rows === 0) {
        return [];
      }

      const screenRect = screen.getBoundingClientRect();
      const containerRect = container.getBoundingClientRect();
      const cellWidth = screenRect.width / terminal.cols;
      const cellHeight = screenRect.height / terminal.rows;

      if (!Number.isFinite(cellWidth) || !Number.isFinite(cellHeight) || cellWidth <= 0 || cellHeight <= 0) {
        return [];
      }

      const rects: TerminalSelectionRect[] = [];
      const topOffset = screenRect.top - containerRect.top;
      const leftOffset = screenRect.left - containerRect.left;

      const selection = customSelectionRef.current;
      if (selection?.block) {
        if (isEmptyBlock(selection)) {
          return [];
        }
        // the rectangle covers its columns also past the end of short rows, as it will be copied
        const { top, bottom, left, right } = getBlockBounds(selection.anchor, selection.focus);
        const clippedRight = Math.min(right, terminal.cols);
        for (let row = top; row <= bottom; row += 1) {
          const screenRow = row - terminal.buffer.active.viewportY;
          if (screenRow < 0 || screenRow >= terminal.rows || clippedRight <= left) {
            continue;
          }
          rects.push({
            top: topOffset + screenRow * cellHeight,
            left: leftOffset + left * cellWidth,
            width: (clippedRight - left) * cellWidth,
            height: cellHeight,
          });
        }
        return rects;
      }

      for (let row = range.start.row; row <= range.end.row; row += 1) {
        const lineLength = getLineTextLength(row);
        const startColumn = row === range.start.row ? range.start.column : 0;
        const endColumn = row === range.end.row ? range.end.column : lineLength;
        const clippedEndColumn = Math.min(endColumn, lineLength);
        const screenRow = row - terminal.buffer.active.viewportY;

        if (screenRow < 0 || screenRow >= terminal.rows || clippedEndColumn <= startColumn) {
          continue;
        }

        rects.push({
          top: topOffset + screenRow * cellHeight,
          left: leftOffset + startColumn * cellWidth,
          width: (clippedEndColumn - startColumn) * cellWidth,
          height: cellHeight,
        });
      }

      return rects;
    };

    const syncCustomSelectionRects = () => {
      setCustomSelectionRects(buildSelectionRects());
    };

    const selectionDisposable = terminal.onSelectionChange(handleSelectionChange);
    const scrollDisposable = terminal.onScroll(syncCustomSelectionRects);

    // The selection holds buffer row numbers. Once the scrollback is full, every new line drops the
    // oldest one and the same row number points at newer text, so the selection stayed on the screen
    // while the output ran through it. Markers move with their line: the rows are read back from them
    // after each write, and when the selected text leaves the scrollback the selection goes too.
    let selectionMarkers: { anchor: IMarker; focus: IMarker } | null = null;
    const disposeSelectionMarkers = () => {
      selectionMarkers?.anchor.dispose();
      selectionMarkers?.focus.dispose();
      selectionMarkers = null;
    };
    const pinCustomSelection = () => {
      disposeSelectionMarkers();
      const selection = customSelectionRef.current;
      if (!selection) {
        return;
      }
      const buffer = terminal.buffer.active;
      const cursorLine = buffer.baseY + buffer.cursorY;
      const anchor = terminal.registerMarker(selection.anchor.row - cursorLine);
      const focus = terminal.registerMarker(selection.focus.row - cursorLine);
      if (anchor && focus) {
        selectionMarkers = { anchor, focus };
      } else {
        anchor?.dispose();
        focus?.dispose();
      }
    };

    const clearCustomSelection = () => {
      disposeSelectionMarkers();
      customSelectionRef.current = null;
      isCustomSelectingRef.current = false;
      flushHeldOutput();
      setCustomSelectionRects([]);
    };
    clearCustomSelectionRef.current = clearCustomSelection;

    const followCustomSelection = () => {
      const selection = customSelectionRef.current;
      if (!selection || !selectionMarkers) {
        return;
      }
      const { anchor, focus } = selectionMarkers;
      if (anchor.isDisposed || focus.isDisposed || anchor.line < 0 || focus.line < 0) {
        clearCustomSelection();
        return;
      }
      if (anchor.line !== selection.anchor.row || focus.line !== selection.focus.row) {
        customSelectionRef.current = {
          anchor: { ...selection.anchor, row: anchor.line },
          focus: { ...selection.focus, row: focus.line },
        };
        syncCustomSelectionRects();
      }
    };
    const writeParsedDisposable = terminal.onWriteParsed(followCustomSelection);

    // SecureCRT's "Scroll to bottom on output": new output brings the view back down when the user
    // scrolled back less than one screen; further up it stays, so older output can be read. How far
    // back is measured when the user scrolls (wheel, scrollbar, Shift+PageUp) - after output it would
    // only grow, because a scrolled-back view stays put while new lines are added below it.
    let userScrollBack = 0;
    let scrollMeasureFrame: number | null = null;
    const measureUserScrollBack = () => {
      if (scrollMeasureFrame !== null) {
        return;
      }
      scrollMeasureFrame = window.requestAnimationFrame(() => {
        scrollMeasureFrame = null;
        const buffer = terminal.buffer.active;
        userScrollBack = buffer.baseY - buffer.viewportY;
      });
    };
    const measureOnPointer = (event: PointerEvent) => {
      if (event.type === "pointerup" || event.buttons !== 0) {
        measureUserScrollBack();
      }
    };
    const scrollToBottomOnOutput = () => {
      const buffer = terminal.buffer.active;
      if (!scrollOnOutputRef.current || isCustomSelectingRef.current || buffer.viewportY >= buffer.baseY) {
        return;
      }
      // one page (Shift+PageUp = rows - 1 lines) or more stays up
      if (userScrollBack > 0 && userScrollBack < terminal.rows - 1) {
        userScrollBack = 0;
        terminal.scrollToBottom();
      }
    };
    const scrollOnOutputDisposable = terminal.onWriteParsed(scrollToBottomOnOutput);

    // Highlight rules: matches in new output get a colored foreground (xterm decorations, drawn by the
    // WebGL renderer). Once a frame, the rows from where the last pass stopped down to the cursor are
    // scanned - the cursor's row again each time, since it is still being written. A line the
    // terminal wrapped is matched as one line. Full-screen programs (vim, top) are left alone.
    type HighlightEntry = { marker: IMarker; decoration: IDecoration | undefined };
    let highlightEntries: HighlightEntry[] = [];
    let highlightRules = compileHighlightRules(highlightsRef.current);
    let highlightScanFrom = 0;
    let highlightFrame: number | null = null;
    const maxHighlightEntries = 5000;
    const maxHighlightScanRows = 2000;

    const disposeHighlightEntry = (entry: HighlightEntry) => {
      entry.decoration?.dispose();
      entry.marker.dispose();
    };

    const runHighlightScan = () => {
      highlightFrame = null;
      const buffer = terminal.buffer.active;
      const cursorRow = buffer.baseY + buffer.cursorY;
      if (isFullScreenProgram(terminal) || highlightRules.length === 0) {
        highlightScanFrom = cursorRow;
        return;
      }

      let from = Math.max(highlightScanFrom, cursorRow - maxHighlightScanRows, 0);
      while (from > 0 && buffer.getLine(from)?.isWrapped) {
        from -= 1;
      }
      const to = Math.min(cursorRow, buffer.length - 1);

      highlightEntries = highlightEntries.filter((entry) => {
        const line = entry.marker.line;
        if (entry.marker.isDisposed || line < 0 || (line >= from && line <= to)) {
          disposeHighlightEntry(entry);
          return false;
        }
        return true;
      });

      const ansi = terminalSchemeRef.current.ansi;
      let row = from;
      while (row <= to) {
        let next = row + 1;
        while (next < buffer.length && buffer.getLine(next)?.isWrapped) {
          next += 1;
        }
        const { text, cells } = getLogicalLine(row);
        for (const match of text.trim() ? findHighlights(text, highlightRules) : []) {
          const color = highlightColorHex(match.color, ansi);
          // one decoration per row the match covers
          let index = match.start;
          while (index < match.end && cells[index]) {
            const segmentRow = cells[index].row;
            const firstX = cells[index].x;
            let lastX = firstX;
            while (index < match.end && cells[index] && cells[index].row === segmentRow) {
              lastX = cells[index].x;
              index += 1;
            }
            const marker = terminal.registerMarker(segmentRow - cursorRow);
            if (marker) {
              const decoration = terminal.registerDecoration({ marker, x: firstX, width: lastX - firstX + 1, foregroundColor: color });
              highlightEntries.push({ marker, decoration });
            }
          }
        }
        row = next;
      }

      if (highlightEntries.length > maxHighlightEntries) {
        highlightEntries.splice(0, highlightEntries.length - maxHighlightEntries).forEach(disposeHighlightEntry);
      }
      highlightScanFrom = cursorRow;
    };

    const scheduleHighlightScan = () => {
      if (highlightFrame === null) {
        highlightFrame = window.requestAnimationFrame(runHighlightScan);
      }
    };

    // The rules or the color scheme changed: repaint the lines on screen and those just above.
    rescanHighlightsRef.current = () => {
      highlightEntries.forEach(disposeHighlightEntry);
      highlightEntries = [];
      highlightRules = compileHighlightRules(highlightsRef.current);
      const buffer = terminal.buffer.active;
      highlightScanFrom = Math.max(0, Math.min(buffer.viewportY, buffer.baseY) - terminal.rows);
      scheduleHighlightScan();
    };
    const highlightDisposable = terminal.onWriteParsed(scheduleHighlightScan);

    // "Notify When Done" (tab menu): no setup on the server, like iTerm2's "alert on next mark".
    // When the user starts typing, the text before the cursor is the prompt ("[oracle@db01 ~]$ ",
    // "SQL> "); Enter starts the command; when that prompt is back on a later row the command has
    // finished - after five seconds or five hours. Keys typed while a program runs (answers to its
    // questions) belong to it, unless they are typed at a prompt (sqlplus started from bash).
    type RunningCommand = { prompt: string; command: string; marker: IMarker; startedAt: number };
    let runningCommand: RunningCommand | null = null;
    const commandMarks = createCommandMarks(terminal);
    let commandPrompt: string | null = null;
    let commandFirstRow = 0;
    let awaitingFirstKey = true;
    // something besides Enter was typed since the first key: a command, not an empty line
    let commandTyped = false;
    let scriptPrompt: string | null = null;
    let scriptStartedAt = 0;

    const cursorRowNow = () => terminal.buffer.active.baseY + terminal.buffer.active.cursorY;
    const textBeforeCursor = () => {
      const buffer = terminal.buffer.active;
      return buffer.getLine(cursorRowNow())?.translateToString(false, 0, buffer.cursorX) ?? "";
    };
    const looksLikePrompt = (text: string) => text.trim().length > 0 && text.trim().length <= 120 && /[$#>%\]]$/.test(text.trimEnd());

    const startCommand = (prompt: string, firstRow: number, startedAt: number) => {
      if (isFullScreenProgram(terminal) || !prompt.trim() || (runningCommand && !looksLikePrompt(prompt))) {
        return;
      }
      const line = getLogicalLine(firstRow).text.trimEnd();
      const command = (line.startsWith(prompt) ? line.slice(prompt.length) : line).trim();
      const marker = terminal.registerMarker(0);
      runningCommand?.marker.dispose();
      runningCommand = marker ? { prompt, command, marker, startedAt } : null;
    };

    const noteCommandInput = (text: string) => {
      if (scriptPrompt !== null) {
        return;
      }
      if (awaitingFirstKey) {
        commandPrompt = textBeforeCursor();
        commandFirstRow = cursorRowNow();
        awaitingFirstKey = false;
        commandTyped = false;
      }
      if (text.includes("\x03")) {
        // Ctrl+C: the typed line is dropped and a new prompt follows
        awaitingFirstKey = true;
        commandPrompt = null;
        return;
      }
      const lineEnd = text.search(/[\r\n]/);
      if ((lineEnd < 0 ? text : text.slice(0, lineEnd)).length > 0) {
        commandTyped = true;
      }
      if (lineEnd >= 0) {
        if (commandPrompt !== null) {
          // a command entered at a prompt: Ctrl+Up / Ctrl+Down stop here (not a password, not vim)
          if (commandTyped && looksLikePrompt(commandPrompt) && !isFullScreenProgram(terminal)) {
            commandMarks.add(commandFirstRow);
          }
          startCommand(commandPrompt, commandFirstRow, Date.now());
        }
        awaitingFirstKey = true;
        commandPrompt = null;
      }
    };

    const promptsMatch = (current: string, prompt: string) => {
      const left = current.trimEnd();
      const right = prompt.trimEnd();
      if (!left || !right) {
        return false;
      }
      if (left === right) {
        return true;
      }
      // the same prompt in another directory: "[oracle@db01 ~]$" / "[oracle@db01 dbs]$"
      let common = 0;
      while (common < left.length && common < right.length && left[common] === right[common]) {
        common += 1;
      }
      return left[left.length - 1] === right[right.length - 1] && looksLikePrompt(left) && common >= Math.min(8, right.length - 1);
    };

    const checkCommandDone = () => {
      if (!runningCommand || scriptPrompt !== null || isFullScreenProgram(terminal)) {
        return;
      }
      // a marker that left the scrollback (hours of output) lies above the cursor in any case
      const commandRow = runningCommand.marker.isDisposed ? -1 : runningCommand.marker.line;
      if (cursorRowNow() <= commandRow || !promptsMatch(textBeforeCursor(), runningCommand.prompt)) {
        return;
      }
      const done = runningCommand;
      runningCommand = null;
      done.marker.dispose();
      if (notifyWhenDoneRef.current) {
        onCommandDoneRef.current(session.id, { command: done.command, durationMs: Date.now() - done.startedAt });
      }
    };
    const commandDoneDisposable = terminal.onWriteParsed(checkCommandDone);

    commandWatchRef.current = {
      noteInput: noteCommandInput,
      // a script button sends its lines one by one (main process): the last one is the command to wait for
      beginScript: () => {
        scriptPrompt = textBeforeCursor();
        scriptStartedAt = Date.now();
        if (looksLikePrompt(scriptPrompt) && !isFullScreenProgram(terminal)) {
          commandMarks.add(cursorRowNow());
        }
      },
      endScript: () => {
        const prompt = scriptPrompt;
        scriptPrompt = null;
        awaitingFirstKey = true;
        commandPrompt = null;
        if (prompt !== null) {
          startCommand(prompt, cursorRowNow(), scriptStartedAt);
          checkCommandDone();
        }
      },
    };

    // Where the terminal's cells are, relative to the viewport shell (the overlays' parent).
    const getScreenGeometry = () => {
      const screen = container.querySelector<HTMLElement>(".xterm-screen");
      const shell = container.parentElement;
      if (!screen || !shell || terminal.rows === 0) {
        return null;
      }
      const screenRect = screen.getBoundingClientRect();
      const shellRect = shell.getBoundingClientRect();
      const cellHeight = screenRect.height / terminal.rows;
      if (!Number.isFinite(cellHeight) || cellHeight <= 0) {
        return null;
      }
      return { top: screenRect.top - shellRect.top, left: screenRect.left - shellRect.left, width: screenRect.width, cellHeight };
    };

    // Jumping between commands (terminalCommandMarks.ts). The view puts the command on its top row
    // and flashes it. The next Ctrl+Up goes on from there while the view has not been moved since.
    let jump: { row: number; viewportY: number } | null = null;
    let jumpFlashKey = 0;
    const flashRow = (row: number) => {
      const geometry = getScreenGeometry();
      const screenRow = row - terminal.buffer.active.viewportY;
      if (!geometry || screenRow < 0 || screenRow >= terminal.rows) {
        return;
      }
      jumpFlashKey += 1;
      setJumpFlash({ top: geometry.top + screenRow * geometry.cellHeight, left: geometry.left, width: geometry.width, height: geometry.cellHeight, key: jumpFlashKey });
    };
    const currentJumpRow = (rows: number[]) =>
      jump && terminal.buffer.active.viewportY === jump.viewportY && rows.includes(jump.row) ? jump.row : null;

    const jumpToCommand = (direction: "up" | "down") => {
      const buffer = terminal.buffer.active;
      const rows = commandMarks.rows();
      const from = currentJumpRow(rows);
      if (from === null && direction === "down" && buffer.viewportY >= buffer.baseY) {
        return;   // already at the bottom
      }
      // without a jump to go on from: up from below the view, down from its top
      const target = findCommandRow(rows, from ?? (direction === "up" ? buffer.viewportY + terminal.rows : buffer.viewportY), direction);
      if (target === null) {
        if (direction === "down") {
          jump = null;
          terminal.scrollToBottom();
        }
        return;
      }
      terminal.scrollToLine(target);
      jump = { row: target, viewportY: terminal.buffer.active.viewportY };
      flashRow(target);
    };

    // Ctrl+Shift+A: the output of the command jumped to (else the latest one with output) is selected
    // and copied - from the row after the command to the row before the next command or the prompt.
    const selectCommandOutput = () => {
      const buffer = terminal.buffer.active;
      const rows = commandMarks.rows();
      const cursorRow = cursorRowNow();
      const outputOf = (commandRow: number) => {
        let start = commandRow;
        while (start + 1 < buffer.length && buffer.getLine(start + 1)?.isWrapped) {
          start += 1;
        }
        start += 1;
        const nextCommand = findCommandRow(rows, commandRow, "down");
        let end = nextCommand !== null ? nextCommand - 1 : looksLikePrompt(textBeforeCursor()) ? cursorRow - 1 : cursorRow;
        while (end >= start && !getLineText(end).trim()) {
          end -= 1;
        }
        return end >= start ? { start, end } : null;
      };

      let commandRow = currentJumpRow(rows);
      let range = commandRow !== null ? outputOf(commandRow) : null;
      if (commandRow === null) {
        // the latest command that printed something (the one typed at the prompt now has none yet)
        for (let index = rows.length - 1; index >= 0 && !range; index -= 1) {
          if (rows[index] <= cursorRow) {
            commandRow = rows[index];
            range = outputOf(commandRow);
          }
        }
      }
      if (commandRow === null) {
        onNoticeRef.current(session.id, "No command to select the output of yet");
        return;
      }
      if (!range) {
        onNoticeRef.current(session.id, "That command printed nothing");
        return;
      }
      customSelectionRef.current = { anchor: { row: range.start, column: 0 }, focus: { row: range.end, column: getLineTextLength(range.end) } };
      pinCustomSelection();
      syncCustomSelectionRects();
      copySelectionToClipboard();
      const lineCount = range.end - range.start + 1;
      onNoticeRef.current(session.id, `Output copied (${lineCount} line${lineCount === 1 ? "" : "s"})`);
    };

    // Show Timestamps (tab menu): the time each line began, in a column left of the text. Times are
    // recorded all along; the labels are only built while the column is shown, once a frame.
    const timestamps = createTimestampTracker(terminal);
    timestampsRef.current = timestamps;
    let timestampFrame: number | null = null;
    const buildTimestampLabels = () => {
      timestampFrame = null;
      const geometry = getScreenGeometry();
      if (!showTimestampsRef.current || !geometry) {
        setTimestampLabels((current) => (current.length === 0 ? current : []));
        return;
      }
      const buffer = terminal.buffer.active;
      const labelWidth = timestampColumnWidth(terminal.options.fontSize ?? 14);
      const labels: TimestampLabel[] = [];
      let previous = "";
      for (let screenRow = 0; screenRow < terminal.rows; screenRow += 1) {
        const time = buffer.type === "normal" ? timestamps.timeAt(buffer.viewportY + screenRow) : null;
        if (time === null) {
          continue;
        }
        const text = formatTimestamp(time);
        labels.push({
          top: geometry.top + screenRow * geometry.cellHeight,
          left: geometry.left - labelWidth - 8,
          width: labelWidth,
          height: geometry.cellHeight,
          text,
          repeat: text === previous,
        });
        previous = text;
      }
      setTimestampLabels(labels);
    };
    const refreshTimestamps = () => {
      if (timestampFrame === null) {
        timestampFrame = window.requestAnimationFrame(buildTimestampLabels);
      }
    };
    refreshTimestampsRef.current = refreshTimestamps;
    const timestampWriteDisposable = terminal.onWriteParsed(() => {
      timestamps.update();
      if (showTimestampsRef.current) {
        refreshTimestamps();
      }
    });
    const timestampScrollDisposable = terminal.onScroll(() => {
      if (showTimestampsRef.current) {
        refreshTimestamps();
      }
    });
    const timestampResizeDisposable = terminal.onResize(refreshTimestamps);
    container.addEventListener("wheel", measureUserScrollBack, { capture: true, passive: true });
    container.addEventListener("keydown", measureUserScrollBack, true);
    document.addEventListener("pointermove", measureOnPointer, true);
    document.addEventListener("pointerup", measureOnPointer, true);

    const isFindPanelEventTarget = (target: EventTarget | null) => target instanceof Node && Boolean(findPanelRef.current?.contains(target));
    const isPasteDialogEventTarget = (target: EventTarget | null) => target instanceof Node && Boolean(pasteDialogRef.current?.contains(target));
    const isTerminalEventTarget = (target: EventTarget | null) => target instanceof Node && container.contains(target) && !isPasteDialogEventTarget(target) && !isFindPanelEventTarget(target);

    // xterm's own scrollbar (slider drag, click on the track) must get its pointer events: the
    // custom selection below captures every left click in the terminal on the document.
    const isScrollbarEventTarget = (target: EventTarget | null) =>
      target instanceof Element && Boolean(target.closest(".xterm-scrollable-element > .scrollbar"));

    const isTerminalPointerEvent = (event: MouseEvent | PointerEvent) => {
      if (isPasteDialogEventTarget(event.target) || isFindPanelEventTarget(event.target) || isScrollbarEventTarget(event.target)) {
        return false;
      }

      if (isInteractionBlockedRef.current || pendingPasteRef.current !== null) {
        return false;
      }

      if (isTerminalEventTarget(event.target)) {
        return true;
      }

      // A dialog, menu or popup over the terminal owns its own clicks and text selection (About,
      // host key prompts, the status bar's connection card...), even when it is not in the list of
      // windows that block the terminal.
      if (event.target instanceof Element && event.target.closest('[role="dialog"], [role="menu"], [aria-modal="true"]')) {
        return false;
      }

      const rect = container.getBoundingClientRect();
      return event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom;
    };

    // SecureCRT-style mouse selection. Clicks are counted here (not by the browser's dblclick):
    // 2 = word, 3 = whole line, and dragging on from the 2nd / 3rd click grows the selection word by
    // word / line by line. Shift+click extends the current selection, Alt+drag selects a block.
    const multiClickMs = 500; // Windows' default double-click time
    const multiClickSlopPx = 4;
    // the word / line the double / triple click started on, while its drag lasts
    let dragUnit: { unit: "word" | "line"; origin: SelectionSpan } | null = null;

    const getUnitSpan = (unit: "word" | "line", point: TerminalSelectionPoint): SelectionSpan =>
      unit === "line"
        ? findLineSpan(selectionRows, point.row)
        : findWordSpan(selectionRows, point, wordDelimitersRef.current) ?? { start: point, end: point };

    const startCustomSelection = (selection: TerminalSelectionRange) => {
      isCustomSelectingRef.current = true;
      customSelectionRef.current = selection;
      pinCustomSelection();
      syncCustomSelectionRects();
    };

    const getBlockPointFromPointer = (event: MouseEvent | PointerEvent, clamp = false): TerminalSelectionPoint | null => {
      const cell = getTerminalCellFromPointer(event, clamp);
      return cell ? { row: terminal.buffer.active.viewportY + cell.row, column: cell.column } : null;
    };

    // Clicks are handled on pointerdown; only keep xterm from selecting a word of its own.
    const handleDoubleClick = (event: MouseEvent) => {
      if (!isTerminalPointerEvent(event)) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    };

    const handlePointerDown = (event: PointerEvent) => {
      if (event.button !== 0 || !isTerminalPointerEvent(event)) {
        return;
      }

      if (isLinkModifier(event)) {
        const cell = getTerminalCellFromPointer(event);
        const link = cell ? getLinkAtCell(terminal.buffer.active.viewportY + cell.row, cell.column) : null;
        if (link) {
          event.preventDefault();
          event.stopPropagation();
          event.stopImmediatePropagation();
          openTerminalLinkRef.current(link);
          return;
        }
      }

      const point = getSelectablePointFromPointer(event);
      const now = Date.now();

      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      terminal.focus();
      terminal.clearSelection();
      dragUnit = null;

      if (!point) {
        customClickTrackerRef.current = { lastAt: 0, x: 0, y: 0, count: 0 };
        clearCustomSelection();
        return;
      }

      const previousClick = customClickTrackerRef.current;
      const isRepeat = now - previousClick.lastAt <= multiClickMs
        && Math.abs(event.clientX - previousClick.x) <= multiClickSlopPx
        && Math.abs(event.clientY - previousClick.y) <= multiClickSlopPx;
      // a 4th click starts over with a single click
      const clickCount = isRepeat ? (previousClick.count % 3) + 1 : 1;
      customClickTrackerRef.current = { lastAt: now, x: event.clientX, y: event.clientY, count: clickCount };

      const current = customSelectionRef.current;
      if (clickCount === 1 && event.shiftKey && current && !current.block) {
        // Shift+click: from the far end of the current selection to here
        const range = getOrderedSelection();
        if (range) {
          const anchor = comparePoints(point, range.start) < 0 ? range.end : range.start;
          const focus = getSelectablePointFromPointer(event, anchor) ?? point;
          startCustomSelection({ anchor, focus });
          return;
        }
      }

      if (clickCount === 1 && event.altKey) {
        const blockPoint = getBlockPointFromPointer(event) ?? point;
        startCustomSelection({ anchor: blockPoint, focus: blockPoint, block: true });
        return;
      }

      if (clickCount >= 2) {
        const unit = clickCount === 2 ? "word" : "line";
        const origin = getUnitSpan(unit, point);
        dragUnit = { unit, origin };
        startCustomSelection({ anchor: origin.start, focus: origin.end });
        return;
      }

      startCustomSelection({ anchor: point, focus: point });
    };

    // The drag moves the selection's focus to the pointer; outside the terminal the nearest edge cell.
    const extendSelectionToPointer = (event: MouseEvent | PointerEvent) => {
      const currentSelection = customSelectionRef.current;
      if (!currentSelection) {
        return;
      }

      let next: TerminalSelectionRange | null = null;
      if (currentSelection.block) {
        const focus = getBlockPointFromPointer(event, true);
        next = focus ? { ...currentSelection, focus } : null;
      } else if (dragUnit) {
        const point = getSelectablePointFromPointer(event, undefined, true);
        next = point ? extendSpan(dragUnit.origin, getUnitSpan(dragUnit.unit, point)) : null;
      } else {
        const focus = getSelectablePointFromPointer(event, currentSelection.anchor, true);
        next = focus ? { ...currentSelection, focus } : null;
      }

      if (!next) {
        return;
      }

      customSelectionRef.current = next;
      pinCustomSelection();
      syncCustomSelectionRects();
    };

    // Dragging a selection above or below the terminal scrolls it, faster the farther the pointer is,
    // and the selection follows, so text that is not on the screen can be selected (as in SecureCRT).
    const autoScrollMs = 50;
    let autoScrollTimer: number | null = null;
    let lastDragEvent: PointerEvent | null = null;
    const stopAutoScroll = () => {
      if (autoScrollTimer !== null) {
        window.clearInterval(autoScrollTimer);
        autoScrollTimer = null;
      }
    };
    const autoScrollLines = (event: MouseEvent | PointerEvent) => {
      const screen = container.querySelector<HTMLElement>(".xterm-screen");
      if (!screen || terminal.rows === 0) {
        return 0;
      }
      const rect = screen.getBoundingClientRect();
      const cellHeight = rect.height / terminal.rows;
      if (!Number.isFinite(cellHeight) || cellHeight <= 0) {
        return 0;
      }
      const distance = event.clientY < rect.top ? event.clientY - rect.top : event.clientY > rect.bottom ? event.clientY - rect.bottom : 0;
      if (distance === 0) {
        return 0;
      }
      // 1 line per tick right at the edge, one more for every two rows of distance, at most 20
      const lines = Math.min(20, 1 + Math.floor(Math.abs(distance) / (cellHeight * 2)));
      return distance < 0 ? -lines : lines;
    };
    const autoScrollTick = () => {
      const event = lastDragEvent;
      if (!isCustomSelectingRef.current || !event) {
        stopAutoScroll();
        return;
      }
      const lines = autoScrollLines(event);
      if (lines === 0) {
        stopAutoScroll();
        return;
      }
      terminal.scrollLines(lines);
      extendSelectionToPointer(event);
    };
    const updateAutoScroll = (event: PointerEvent) => {
      lastDragEvent = event;
      if (autoScrollLines(event) === 0) {
        stopAutoScroll();
      } else if (autoScrollTimer === null) {
        autoScrollTick();
        autoScrollTimer = window.setInterval(autoScrollTick, autoScrollMs);
      }
    };

    const handlePointerMove = (event: PointerEvent) => {
      const currentSelection = customSelectionRef.current;

      if (!isCustomSelectingRef.current || !currentSelection) {
        return;
      }

      // The button was released where no pointerup reached us (outside the window): end the drag.
      if (event.buttons !== 1) {
        handleMouseUp();
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();

      extendSelectionToPointer(event);
      updateAutoScroll(event);
    };

    const handleMouseUp = () => {
      stopAutoScroll();
      lastDragEvent = null;
      if (isCustomSelectingRef.current) {
        isCustomSelectingRef.current = false;
        scheduleSelectionCopy();
        flushHeldOutput();
      }
    };

    const handleContextMenu = (event: MouseEvent) => {
      if (!isTerminalPointerEvent(event)) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();

      if (isInteractionBlockedRef.current || pendingPasteRef.current !== null) {
        return;
      }

      pasteFromClipboard();
      terminal.focus();
    };

    const handleAuxClick = (event: MouseEvent) => {
      if (event.button !== 1 || !isTerminalPointerEvent(event)) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();

      if (isInteractionBlockedRef.current || pendingPasteRef.current !== null) {
        return;
      }

      pasteFromClipboard();
      terminal.focus();
    };

    document.addEventListener("pointerdown", handlePointerDown, true);
    container.addEventListener("pointerdown", handlePointerDown, true);
    container.addEventListener("dblclick", handleDoubleClick, true);
    document.addEventListener("pointermove", handlePointerMove, true);
    document.addEventListener("mouseup", handleMouseUp, true);
    document.addEventListener("pointerup", handleMouseUp, true);
    // Switching away mid-drag must not leave the output held.
    window.addEventListener("blur", handleMouseUp);
    // Pastes the browser delivers itself (Win+V clipboard history, IME / accessibility tools) take
    // the same path instead of xterm's, which would send several lines straight away.
    const handlePasteEvent = (event: ClipboardEvent) => {
      if (!isTerminalEventTarget(event.target)) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();

      if (isInteractionBlockedRef.current || pendingPasteRef.current !== null) {
        return;
      }

      handlePastedText(event.clipboardData?.getData("text/plain") ?? "");
    };

    document.addEventListener("contextmenu", handleContextMenu, true);
    document.addEventListener("auxclick", handleAuxClick, true);
    container.addEventListener("paste", handlePasteEvent, true);
    lastDimensionsRef.current = { cols: terminal.cols, rows: terminal.rows };

    const connect = async () => {
      onStatusChange(session.id, "connecting");
      fitAddon.fit();
      lastDimensionsRef.current = { cols: terminal.cols, rows: terminal.rows };
      await window.shellium?.terminal.connect({
        sessionId: session.id,
        host: session.host,
        cols: terminal.cols || 80,
        rows: terminal.rows || 24,
        // The host's own anti-idle settings, else the Options default (read at connect time).
        keepalive: resolveConnectionKeepalive(session.host.antiIdle, antiIdleDefaultsRef.current.antiIdle, antiIdleDefaultsRef.current.keepaliveCountMax),
        // a protected tab goes back into its tmux session; a new tab with "Protect new sessions" starts one
        protection: protectionApiRef.current.connectProtection(),
      });
      onStatusChange(session.id, "connected");
    };
    // a protected tab that lost its connection reconnects here, keeping this terminal and its scrollback
    const connectOrReport = () => {
      connect().catch((error: unknown) => {
        const message = error instanceof Error ? error.message : "SSH connection failed";
        terminal.writeln(`\r\n${message.replace(/\r?\n/g, "\r\n")}`);
        if (!protectionApiRef.current.isProtected()) {   // a protected tab shows its own strip
          terminal.writeln(RECONNECT_HINT);
        }
        onStatusChange(session.id, "disconnected");
      });
    };
    reconnectRef.current = connectOrReport;

    const connectFrame = window.requestAnimationFrame(connectOrReport);
    let resizeFrame: number | null = null;

    const syncTerminalSize = (force = false) => {
      resizeFrame = null;

      if (container.clientWidth === 0 || container.clientHeight === 0) {
        return;
      }

      const dimensions = fitAddon.proposeDimensions();

      if (!dimensions) {
        return;
      }

      if (!force && dimensions.cols === lastDimensionsRef.current.cols && dimensions.rows === lastDimensionsRef.current.rows) {
        return;
      }

      fitAddon.fit();
      lastDimensionsRef.current = { cols: terminal.cols, rows: terminal.rows };
      window.shellium?.terminal.resize(session.id, terminal.cols, terminal.rows);
      setCustomSelectionRects(buildSelectionRects());
    };
    syncTerminalSizeRef.current = syncTerminalSize;

    const scheduleResize = () => {
      if (resizeFrame !== null) {
        return;
      }

      resizeFrame = window.requestAnimationFrame(() => syncTerminalSize());
    };

    const resizeObserver = new ResizeObserver(scheduleResize);
    resizeObserver.observe(container);
    window.addEventListener("resize", scheduleResize);

    // Size and cursor for the status bar, at most once a frame.
    let viewFrame: number | null = null;
    const publishView = () => {
      if (viewFrame !== null) {
        return;
      }
      viewFrame = window.requestAnimationFrame(() => {
        viewFrame = null;
        const buffer = terminal.buffer.active;
        setTerminalView(session.id, { cols: terminal.cols, rows: terminal.rows, cursorRow: buffer.cursorY + 1, cursorCol: buffer.cursorX + 1 });
      });
    };
    const cursorDisposable = terminal.onCursorMove(publishView);
    const viewResizeDisposable = terminal.onResize(publishView);
    publishView();

    return () => {
      window.shellium?.sftp.disconnect(session.id).catch(() => undefined);
      if (resizeFrame !== null) {
        window.cancelAnimationFrame(resizeFrame);
      }
      window.cancelAnimationFrame(connectFrame);
      dataDisposable.dispose();
      cursorDisposable.dispose();
      viewResizeDisposable.dispose();
      if (viewFrame !== null) {
        window.cancelAnimationFrame(viewFrame);
      }
      setTerminalView(session.id, null);
      selectionDisposable.dispose();
      scrollDisposable.dispose();
      writeParsedDisposable.dispose();
      scrollOnOutputDisposable.dispose();
      highlightDisposable.dispose();
      commandDoneDisposable.dispose();
      runningCommand?.marker.dispose();
      commandMarks.dispose();
      timestampWriteDisposable.dispose();
      timestampScrollDisposable.dispose();
      timestampResizeDisposable.dispose();
      if (timestampFrame !== null) {
        window.cancelAnimationFrame(timestampFrame);
      }
      timestamps.dispose();
      timestampsRef.current = null;
      refreshTimestampsRef.current = () => undefined;
      commandWatchRef.current = null;
      if (highlightFrame !== null) {
        window.cancelAnimationFrame(highlightFrame);
      }
      highlightEntries.forEach(disposeHighlightEntry);
      rescanHighlightsRef.current = null;
      if (scrollMeasureFrame !== null) {
        window.cancelAnimationFrame(scrollMeasureFrame);
      }
      container.removeEventListener("wheel", measureUserScrollBack, true);
      container.removeEventListener("keydown", measureUserScrollBack, true);
      document.removeEventListener("pointermove", measureOnPointer, true);
      document.removeEventListener("pointerup", measureOnPointer, true);
      disposeSelectionMarkers();
      window.removeEventListener("blur", handleMouseUp);
      stopAutoScroll();
      disposeData?.();
      disposeExit?.();
      syncTerminalSizeRef.current = null;
      window.removeEventListener("resize", scheduleResize);
      document.removeEventListener("pointerdown", handlePointerDown, true);
      container.removeEventListener("pointerdown", handlePointerDown, true);
      container.removeEventListener("dblclick", handleDoubleClick, true);
      document.removeEventListener("pointermove", handlePointerMove, true);
      document.removeEventListener("mouseup", handleMouseUp, true);
      document.removeEventListener("pointerup", handleMouseUp, true);
      document.removeEventListener("contextmenu", handleContextMenu, true);
      document.removeEventListener("auxclick", handleAuxClick, true);
      container.removeEventListener("paste", handlePasteEvent, true);
      window.removeEventListener("keydown", handleLinkModifierKey, true);
      window.removeEventListener("keyup", handleLinkModifierKey, true);
      window.removeEventListener("blur", handleLinkWindowBlur);
      document.fonts?.removeEventListener("loadingdone", handleFontsLoaded);
      linkProviderDisposable.dispose();
      bellDisposable.dispose();
      alternateScreenDisposable.dispose();
      terminalFind.dispose();
      terminalFindRef.current = null;
      markTranscriptRecordingStopped();
      window.shellium?.terminal.disconnect(session.id);
      terminal.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
    };
  }, [onActivity, onStatusChange, onTranscriptRecordingActivityChange, reconnectToken, session.id, session.host]);



  useEffect(() => {
    const terminal = terminalRef.current;

    if (!terminal) {
      return;
    }

    terminal.options.scrollback = scrollback;
  }, [scrollback]);
  useEffect(() => {
    if (terminalRef.current) {
      terminalRef.current.options.scrollOnEraseInDisplay = keepFullScreenOutput;
    }
  }, [keepFullScreenOutput]);
  useEffect(() => {
    const terminal = terminalRef.current;

    if (!terminal) {
      return;
    }

    terminal.options.fontFamily = terminalFontStack(terminalAppearance.fontFamily);
    terminal.options.fontSize = terminalAppearance.fontSize;
    terminal.options.fontWeight = getTerminalFontWeight(terminalAppearance.fontStyle);
    terminal.options.fontWeightBold = "bold";
    syncTerminalSizeRef.current?.(true);
  }, [
    terminalAppearance,
    terminalAppearance.fontFamily,
    terminalAppearance.fontSize,
    terminalAppearance.fontStyle,
  ]);
  useEffect(() => {
    if (terminalRef.current) {
      terminalRef.current.options.theme = xtermTheme(terminalScheme);
    }
  }, [terminalScheme]);
  useEffect(() => {
    // the column takes room on the left: the terminal gets narrower (ResizeObserver), then labels follow
    refreshTimestampsRef.current();
    const frame = window.requestAnimationFrame(() => refreshTimestampsRef.current());
    return () => window.cancelAnimationFrame(frame);
  }, [showTimestamps, terminalAppearance.fontSize]);
  useEffect(() => {
    rescanHighlightsRef.current?.();
  }, [highlights, terminalScheme]);
  useEffect(() => {
    if (!isActive) {
      return;
    }

    const terminal = terminalRef.current;
    let secondFrame: number | null = null;
    const firstFrame = window.requestAnimationFrame(() => {
      secondFrame = window.requestAnimationFrame(() => {
        syncTerminalSizeRef.current?.(true);
      });
    });

    // Not while the SFTP view is shown: keys typed there would land in the hidden terminal.
    if (activeTerminalViewRef.current === "terminal") {
      terminal?.focus();
    }

    return () => {
      window.cancelAnimationFrame(firstFrame);
      if (secondFrame !== null) {
        window.cancelAnimationFrame(secondFrame);
      }
    };
  }, [focusVersion, isActive, session.id, uiScale]);

  return (
    <div
      className={"terminal-pane" + (isSftpOpen ? " terminal-pane-sftp-tabs" : "") + (isSftpOpen && activeTerminalView !== "terminal" ? " ft-mode" : "")}
      aria-label={`${session.host.name} terminal`}
      style={{ "--sh-terminal-bg": terminalScheme.background, "--sh-term-selection": terminalScheme.selection } as CSSProperties}
    >
      {isSftpOpen && (
        <nav className="ft-tabs" aria-label="Terminal views">
          <div className={"ft-tab" + (activeTerminalView === "terminal" ? " active" : "")}>
            <button type="button" className="ft-tab-main" onClick={() => setActiveTerminalView("terminal")}>
              <SquareTerminal aria-hidden="true" size={14} />
              Terminal
            </button>
            <button type="button" className="ft-tab-close" aria-label="Close terminal" title="Close terminal (ends the session)" onClick={() => onCloseSession(session.id)}>
              <X aria-hidden="true" size={12} />
            </button>
          </div>
          <div className={"ft-tab" + (activeTerminalView === "sftp" ? " active" : "")}>
            <button type="button" className="ft-tab-main" onClick={() => setActiveTerminalView("sftp")}>
              <FolderOpen aria-hidden="true" size={14} />
              SFTP
            </button>
            <button type="button" className="ft-tab-close" aria-label="Close SFTP" title="Close SFTP" onClick={requestCloseSftpPanel}>
              <X aria-hidden="true" size={12} />
            </button>
          </div>
          {editorTabs.map((tab) => {
            const name = tab.remotePath.split("/").pop() || tab.remotePath;
            return (
              <div key={tab.id} className={"ft-tab ft-tab-file" + (activeTerminalView === tab.id ? " active" : "") + (tab.dirty ? " is-dirty" : "")}>
                <button type="button" className="ft-tab-main" title={tab.remotePath} onClick={() => setActiveTerminalView(tab.id)}>
                  <FileText aria-hidden="true" size={14} />
                  <span className="ft-tab-name">{name}</span>
                  {tab.dirty && <span className="ft-tab-dirty" aria-label="not saved">●</span>}
                </button>
                <button type="button" className="ft-tab-close" aria-label={`Close ${name}`} title="Close the file" onClick={() => closeEditor(tab.id)}>
                  <X aria-hidden="true" size={12} />
                </button>
              </div>
            );
          })}
        </nav>
      )}
      <div
        className={"terminal-viewport-shell" + (isSftpOpen && activeTerminalView !== "terminal" ? " terminal-viewport-shell-hidden" : "") + (showTimestamps ? " terminal-has-stamps" : "")}
        style={showTimestamps ? { "--sh-stamp-w": `${timestampColumnWidth(terminalAppearance.fontSize) + 10}px` } as CSSProperties : undefined}
      >
        {activeTerminalView === "terminal" && (
          <div className="terminal-inline-actions" aria-label="Terminal actions">
            <button type="button" onClick={() => copySelectionRef.current()} disabled={isInteractionBlocked}>Copy</button>
            <button type="button" onClick={() => pasteFromClipboardRef.current()} disabled={isInteractionBlocked}>Paste</button>
            <button type="button" onClick={() => openFindRef.current()} disabled={isInteractionBlocked}>Find</button>
          </div>
        )}
        <div className="terminal-viewport" ref={containerRef} />
        {protection.bar && activeTerminalView === "terminal" && (
          <ProtectionBar
            state={protection.bar}
            onStart={(tool, adopt, force) => void protection.startProtection(tool, adopt, force)}
            onStop={(force) => void protection.stopProtection(force)}
            onRetryNow={protection.retryNow}
            onReconnect={protection.reconnectNow}
            onStopRetrying={protection.stopRetrying}
            onDismiss={protection.dismiss}
          />
        )}
        {showTimestamps && timestampLabels.length > 0 && (
          <div
            className="terminal-stamps"
            aria-hidden="true"
            style={{ fontFamily: terminalFontStack(terminalAppearance.fontFamily), fontSize: Math.max(9, terminalAppearance.fontSize - 2), color: terminalScheme.foreground }}
          >
            {timestampLabels.map((label) => (
              <span
                key={label.top}
                className={label.repeat ? "terminal-stamp-repeat" : undefined}
                style={{ top: label.top, left: label.left, width: label.width, height: label.height, lineHeight: `${label.height}px` }}
              >
                {label.text}
              </span>
            ))}
          </div>
        )}
        {jumpFlash && (
          <span
            key={jumpFlash.key}
            className="terminal-jump-flash"
            aria-hidden="true"
            style={{ top: jumpFlash.top, left: jumpFlash.left, width: jumpFlash.width, height: jumpFlash.height }}
            onAnimationEnd={() => setJumpFlash(null)}
          />
        )}
        {customSelectionRects.length > 0 && (
          <div className={`terminal-custom-selection terminal-selection-${selectionStyle}`} aria-hidden="true">
            {customSelectionRects.map((rect, index) => (
              <span
                key={`${rect.top}-${rect.left}-${rect.width}-${index}`}
                style={{ top: rect.top, left: rect.left, width: rect.width, height: rect.height }}
              />
            ))}
          </div>
        )}
      </div>
      {isSftpOpen && (
        <SftpBrowser session={session} hidden={activeTerminalView !== "sftp"} onActivityChange={handleSftpActivityChange} reveal={sftpReveal} onOpenEditor={openEditor} />
      )}
      {isSftpOpen && editorTabs.length > 0 && (
        <Suspense fallback={null}>
          {editorTabs.map((tab) => (
        <FileEditor
          key={tab.id}
          session={session}
          editId={tab.id}
          remotePath={tab.remotePath}
          document={tab.document}
          hidden={activeTerminalView !== tab.id}
          onDirtyChange={handleEditorDirtyChange}
          onReload={reloadEditor}
        />
          ))}
        </Suspense>
      )}
      {pendingSftpCloseConfirm && (
        <section className="md-overlay md-overlay-sftp" aria-label="SFTP close confirmation">
          <form
            className="md-dialog"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="sftp-close-title"
            style={{ left: sftpCloseConfirmFrame.left, top: sftpCloseConfirmFrame.top, width: sftpCloseConfirmFrame.width }}
            onSubmit={(event) => {
              event.preventDefault();
              confirmSftpClose();
            }}
          >
            <header className="md-header" onPointerDown={handleSftpCloseConfirmDragPointerDown}>
              <span className="md-icon md-icon-danger" aria-hidden="true">
                <X size={18} />
              </span>
              <div className="md-title">
                <h2 id="sftp-close-title">Close SFTP</h2>
              </div>
              <button type="button" className="md-close" aria-label="Close" onClick={cancelSftpCloseConfirm}>
                <X size={16} />
              </button>
            </header>
            <div className="md-body">
              <p className="md-text">{getActiveSftpTransferCloseMessage()}</p>
            </div>
            <div className="md-actions">
              <button type="button" className="sh-btn sh-btn-ghost" onClick={cancelSftpCloseConfirm}>
                Cancel
              </button>
              <button type="submit" className="sh-btn sh-btn-danger" autoFocus>Close</button>
            </div>
          </form>
        </section>
      )}
      {isFindOpen && (
        <form
          ref={findPanelRef}
          className="tf-bar"
          role="search"
          onSubmit={(event) => {
            event.preventDefault();
            runFind("older");
          }}
        >
          <Search className="tf-icon" aria-hidden="true" size={14} />
          <input
            ref={findInputRef}
            value={findQuery}
            placeholder="Find in terminal"
            aria-label="Find in terminal"
            spellCheck={false}
            onChange={(event) => {
              const query = event.target.value;
              setFindQuery(query);
              runFind("older", true, query);
            }}
            onKeyDown={(event) => {
              event.stopPropagation();

              if (event.key === "Escape") {
                event.preventDefault();
                closeFindPanel();
                return;
              }

              if (event.key === "Enter") {
                event.preventDefault();
                runFind(event.shiftKey ? "newer" : "older");
              }
            }}
          />
          {findStatus && (
            <span className={"tf-status" + (findStatus === "Invalid pattern" || findStatus === "No matches" ? " tf-status-none" : "")} aria-live="polite">
              {findStatus}
            </span>
          )}
          <button
            type="button"
            className={"tf-btn tf-case" + (isFindCaseSensitive ? " active" : "")}
            aria-pressed={isFindCaseSensitive}
            title="Match case"
            aria-label="Match case"
            onClick={() => changeFindOptions({ caseSensitive: !isFindCaseSensitive })}
          >
            Aa
          </button>
          <button
            type="button"
            className={"tf-btn tf-case tf-word" + (isFindWholeWord ? " active" : "")}
            aria-pressed={isFindWholeWord}
            title="Match whole word"
            aria-label="Match whole word"
            onClick={() => changeFindOptions({ wholeWord: !isFindWholeWord })}
          >
            ab
          </button>
          <button
            type="button"
            className={"tf-btn tf-case" + (isFindRegex ? " active" : "")}
            aria-pressed={isFindRegex}
            title="Use regular expression"
            aria-label="Use regular expression"
            onClick={() => changeFindOptions({ regex: !isFindRegex })}
          >
            .*
          </button>
          <span className="tf-sep" aria-hidden="true" />
          <button type="submit" className="tf-btn" disabled={!findQuery} title="Previous match, older output (Enter)" aria-label="Previous match">
            <ChevronUp aria-hidden="true" size={15} />
          </button>
          <button type="button" className="tf-btn" onClick={() => runFind("newer")} disabled={!findQuery} title="Next match, newer output (Shift+Enter)" aria-label="Next match">
            <ChevronDown aria-hidden="true" size={15} />
          </button>
          <button type="button" className="tf-btn" aria-label="Close find" title="Close (Esc)" onClick={closeFindPanel}>
            <X aria-hidden="true" size={15} />
          </button>
        </form>
      )}
      {pendingPaste !== null && (
        <section className="md-overlay md-overlay-local" aria-label="Confirm multi-line paste">
          <div
            className="md-dialog md-dialog-resizable"
            ref={pasteDialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="paste-confirm-title"
            style={{
              left: pasteDialogBounds.left,
              top: pasteDialogBounds.top,
              width: pasteDialogBounds.width,
              height: pasteDialogBounds.height,
            } as CSSProperties}
            onPointerUp={syncPasteDialogBounds}
          >
            <header className="md-header" onPointerDown={handlePasteDialogHeaderPointerDown}>
              <span className="md-icon md-icon-warn" aria-hidden="true">
                <ClipboardPaste size={18} />
              </span>
              <div className="md-title">
                <h2 id="paste-confirm-title">Paste {countPasteLines(pendingPaste)} line{countPasteLines(pendingPaste) === 1 ? "" : "s"}?</h2>
                <p>
                  {broadcastTo.length > 0
                    ? `Broadcast: each line goes to this session and ${broadcastTo.length} other${broadcastTo.length === 1 ? "" : "s"} as if typed. Review or edit before pasting.`
                    : "Each line is sent to the session as if typed. Review or edit before pasting."}
                </p>
              </div>
              <button type="button" className="md-close" aria-label="Close" onClick={handleCancelPaste}>
                <X size={16} />
              </button>
            </header>
            <div className="md-body md-body-fill">
              <textarea
                className="md-input md-mono md-textarea-fill"
                aria-label="Clipboard contents"
                value={pendingPaste}
                spellCheck={false}
                onChange={(event) => setPendingPaste(normalizePasteTextForDialog(event.target.value))}
                autoFocus
              />
            </div>
            <div className="md-actions">
              <span className="md-actions-start md-actions-note">
                {pendingPaste.endsWith("\n")
                  ? "Ends with a line break - the last line is sent with Enter."
                  : "No line break at the end - the last line waits at the prompt."}
              </span>
              <button type="button" className="sh-btn sh-btn-ghost" onClick={handleCancelPaste}>Cancel</button>
              <button type="button" className="sh-btn sh-btn-primary" onClick={handleConfirmPaste}>Paste</button>
            </div>
          </div>
        </section>
      )}
    </div>
  );
});

export default TerminalPane;
