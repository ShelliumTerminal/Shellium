import type { IMarker, Terminal } from "@xterm/xterm";

/**
 * The rows where the user ran a command at a prompt (Enter after typing at "$ ", "SQL> "...), for
 * jumping between commands (Ctrl+Up / Ctrl+Down) and selecting a command's output. Nothing is set
 * up on the server. Markers move with their row and disappear when it leaves the scrollback.
 */
export type CommandMarks = {
  /** A command was entered; its first row is `row` (buffer row). */
  add(row: number): void;
  /** Rows of the commands still in the scrollback, oldest first. */
  rows(): number[];
  dispose(): void;
};

const maxMarks = 5000;

export function createCommandMarks(terminal: Terminal): CommandMarks {
  let marks: IMarker[] = [];

  const rows = () => {
    marks = marks.filter((marker) => {
      if (marker.isDisposed || marker.line < 0) {
        marker.dispose();
        return false;
      }
      return true;
    });
    return marks.map((marker) => marker.line);
  };

  return {
    add(row) {
      const buffer = terminal.buffer.active;
      const cursorRow = buffer.baseY + buffer.cursorY;
      const last = marks[marks.length - 1];
      // a second Enter on the same row (a line continued with "\") is the same command
      if (last && !last.isDisposed && last.line >= row) {
        return;
      }
      const marker = terminal.registerMarker(row - cursorRow);
      if (!marker) {
        return;
      }
      marks.push(marker);
      if (marks.length > maxMarks) {
        marks.splice(0, marks.length - maxMarks).forEach((old) => old.dispose());
      }
    },
    rows,
    dispose() {
      marks.forEach((marker) => marker.dispose());
      marks = [];
    },
  };
}

/** The command row to jump to from `from` (a buffer row): the nearest one above or below it. */
export function findCommandRow(rows: number[], from: number, direction: "up" | "down") {
  if (direction === "up") {
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      if (rows[index] < from) {
        return rows[index];
      }
    }
    return null;
  }
  return rows.find((row) => row > from) ?? null;
}
