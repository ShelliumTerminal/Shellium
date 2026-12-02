import { encodeForTerminal } from "./terminalEncoding";
import { isTerminalEncoding } from "../src/components/common/hostTerminalModel";
import type { TerminalEncoding } from "../src/components/common/hostTerminalModel";

/**
 * Text of a remote file for the built-in editor (SFTP > Edit), and back to bytes on save, so that a
 * file keeps its character set, byte order mark and line ends. No React, no Electron: pure.
 */

export type EditEncoding = TerminalEncoding | "utf-16le" | "utf-16be";
export type EditEol = "lf" | "crlf";

export type EditFormat = {
  encoding: EditEncoding;
  /** The file starts with a byte order mark (kept on save). */
  bom: boolean;
  /** Line ends written on save; the editor itself works with "\n". */
  eol: EditEol;
};

export type EditDocument = EditFormat & {
  text: string;
  /** The file had both LF and CRLF line ends: all of them become `eol` on save. */
  mixedEol: boolean;
};

/** Bigger files keep opening in the external editor. */
export const MAX_BUILTIN_EDIT_BYTES = 5 * 1024 * 1024;

export function isEditEncoding(value: unknown): value is EditEncoding {
  return value === "utf-16le" || value === "utf-16be" || isTerminalEncoding(value);
}

const BOMS: Array<{ encoding: EditEncoding; bytes: number[] }> = [
  { encoding: "utf-8", bytes: [0xef, 0xbb, 0xbf] },
  { encoding: "utf-16le", bytes: [0xff, 0xfe] },
  { encoding: "utf-16be", bytes: [0xfe, 0xff] },
];

function startsWith(bytes: Uint8Array, prefix: number[]) {
  return prefix.every((byte, index) => bytes[index] === byte);
}

/**
 * The character set of a file: its byte order mark, else UTF-8 when the bytes are valid UTF-8, else
 * `fallback` (the host's terminal character set, ISO-8859-1 when that is UTF-8). A NUL byte without a
 * UTF-16 mark means a binary file, which the editor refuses.
 */
export function detectEncoding(bytes: Uint8Array, fallback: EditEncoding): { encoding: EditEncoding; bom: boolean } {
  for (const bom of BOMS) {
    if (startsWith(bytes, bom.bytes)) {
      return { encoding: bom.encoding, bom: true };
    }
  }
  if (bytes.subarray(0, 64 * 1024).includes(0)) {
    throw new Error("This looks like a binary file - open it in an external editor or download it.");
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { encoding: "utf-8", bom: false };
  } catch {
    return { encoding: fallback === "utf-8" ? "iso-8859-1" : fallback, bom: false };
  }
}

export function decodeBytes(bytes: Uint8Array, encoding: EditEncoding, bom: boolean) {
  const bomLength = bom ? BOMS.find((item) => item.encoding === encoding)?.bytes.length ?? 0 : 0;
  // ignoreBOM: the mark (if any) is cut off here, so a second one in the text stays text
  return new TextDecoder(encoding, { ignoreBOM: true }).decode(bytes.subarray(bomLength));
}

/** Text with "\n" line ends, and which line ends the file had. */
export function splitLineEnds(text: string): { text: string; eol: EditEol; mixedEol: boolean } {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/\n/g) ?? []).length - crlf;
  return { text: text.replace(/\r\n/g, "\n"), eol: crlf > lf ? "crlf" : "lf", mixedEol: crlf > 0 && lf > 0 };
}

export function readDocument(bytes: Uint8Array, fallback: EditEncoding): EditDocument {
  const { encoding, bom } = detectEncoding(bytes, fallback);
  return { ...splitLineEnds(decodeBytes(bytes, encoding, bom)), encoding, bom };
}

/** The same bytes read with another character set (the user picked one in the editor). */
export function rereadDocument(bytes: Uint8Array, encoding: EditEncoding): EditDocument {
  const bom = BOMS.some((item) => item.encoding === encoding && startsWith(bytes, item.bytes));
  return { ...splitLineEnds(decodeBytes(bytes, encoding, bom)), encoding, bom };
}

/**
 * Bytes to write for the editor's text. Refuses characters a single-byte set does not have (they
 * would silently become "?" on the server).
 */
export function encodeDocument(text: string, format: EditFormat): Buffer {
  const lines = text.replace(/\r\n/g, "\n");
  const withEol = format.eol === "crlf" ? lines.replace(/\n/g, "\r\n") : lines;
  const bom = format.bom ? Buffer.from(BOMS.find((item) => item.encoding === format.encoding)?.bytes ?? []) : Buffer.alloc(0);

  if (format.encoding === "utf-8") {
    return Buffer.concat([bom, Buffer.from(withEol, "utf8")]);
  }
  if (format.encoding === "utf-16le" || format.encoding === "utf-16be") {
    const body = Buffer.from(withEol, "utf16le");
    if (format.encoding === "utf-16be") {
      body.swap16();
    }
    return Buffer.concat([bom, body]);
  }

  const encoding: TerminalEncoding = format.encoding;
  const encoded = encodeForTerminal(withEol, encoding);
  const body = typeof encoded === "string" ? Buffer.from(encoded, "utf8") : encoded;
  const decoder = new TextDecoder(encoding);
  if (decoder.decode(body) !== withEol) {
    const missing = [...new Set([...withEol].filter((char) => decoder.decode(encodeForTerminal(char, encoding) as Buffer) !== char))];
    throw new Error(`${encoding.toUpperCase()} has no ${missing.slice(0, 5).map((char) => `"${char}"`).join(", ")}${missing.length > 5 ? "..." : ""} - change them, or save as UTF-8.`);
  }
  return Buffer.concat([bom, body]);
}
