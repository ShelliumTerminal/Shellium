import type { IMarker, Terminal } from "@xterm/xterm";
import { isFullScreenProgram } from "./terminalScreenMode";

/**
 * When each line of output began (Show Timestamps, tab menu). One xterm marker per second that had
 * output, on the first row that second began: a row's time is that of the nearest mark at or above
 * it. Markers move with their line when the scrollback drops its oldest rows, and go with them.
 * Always recorded (cheap), so switching timestamps on also shows the times of earlier output.
 */
export type TimestampTracker = {
  /** Call after each write (terminal.onWriteParsed). */
  update(): void;
  /** When the logical line starting on `row` (buffer row) began, or null (no output, wrapped row). */
  timeAt(row: number): number | null;
  dispose(): void;
};

type Mark = { marker: IMarker; time: number };

const maxMarks = 50000;

export function createTimestampTracker(terminal: Terminal): TimestampTracker {
  let marks: Mark[] = [];
  // where the cursor was after the last write: rows below it are new
  let tail: IMarker | undefined;
  // that row was still empty, so it had not begun yet
  let tailEmpty = true;
  let lastSecond = -1;

  const dropDisposed = () => {
    // trimmed rows leave from the top: disposed markers are at the start
    let first = 0;
    while (first < marks.length && (marks[first].marker.isDisposed || marks[first].marker.line < 0)) {
      first += 1;
    }
    if (first > 0) {
      marks = marks.slice(first);
    }
  };

  const update = () => {
    const buffer = terminal.buffer.active;
    // vi, top: no lines of output (with "keep full-screen output" they draw on the normal screen)
    if (buffer.type !== "normal" || isFullScreenProgram(terminal)) {
      return;
    }
    const cursorRow = buffer.baseY + buffer.cursorY;
    const tailRow = tail && !tail.isDisposed && tail.line >= 0 ? tail.line : -1;
    const firstNew = tailRow < 0 ? Math.max(0, cursorRow - terminal.rows + 1) : tailEmpty ? tailRow : tailRow + 1;

    const now = Date.now();
    const second = Math.floor(now / 1000);
    if (firstNew <= cursorRow && (second !== lastSecond || marks.length === 0)) {
      // the new rows begin now, unless the cursor row is still empty (a bare line feed at the end)
      const lastNewRow = cursorRow;
      let row = firstNew;
      while (row < lastNewRow && !(buffer.getLine(row)?.translateToString(true) ?? "")) {
        row += 1;
      }
      const hasText = Boolean(buffer.getLine(row)?.translateToString(true));
      if (hasText) {
        const marker = terminal.registerMarker(row - cursorRow);
        if (marker) {
          marks.push({ marker, time: now });
          lastSecond = second;
          if (marks.length > maxMarks) {
            marks.splice(0, marks.length - maxMarks).forEach((mark) => mark.marker.dispose());
          }
        }
      }
    }

    // the cursor never moves the tail up (a cleared screen, a redraw): marks stay in row order
    if (cursorRow >= tailRow) {
      const cursorEmpty = buffer.cursorX === 0 && !(buffer.getLine(cursorRow)?.translateToString(true) ?? "");
      if (cursorRow !== tailRow || !cursorEmpty) {
        // a row that was empty and now has text began now; its mark was set above if the second changed
        if (cursorRow !== tailRow) {
          tail?.dispose();
          tail = terminal.registerMarker(0);
        }
        tailEmpty = cursorEmpty;
      }
    }
  };

  const timeAt = (row: number) => {
    dropDisposed();
    const line = terminal.buffer.active.getLine(row);
    if (!line || line.isWrapped || !line.translateToString(true)) {
      return null;
    }
    // last mark at or above the row
    let low = 0;
    let high = marks.length - 1;
    let found = -1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      if (marks[middle].marker.line <= row) {
        found = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    return found >= 0 ? marks[found].time : null;
  };

  return {
    update,
    timeAt,
    dispose() {
      marks.forEach((mark) => mark.marker.dispose());
      marks = [];
      tail?.dispose();
      tail = undefined;
    },
  };
}

/** "14:03:27" in the local time zone. */
export function formatTimestamp(time: number) {
  const date = new Date(time);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
