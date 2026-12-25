// Head/tail retention follows OpenAI Codex b8dceb0d (Apache-2.0).
import { stripVTControlCharacters } from "node:util";

import { visibleWidth } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";

export const terminalOutputSchema = Type.Object({
  read_in_progress: Type.Optional(Type.Boolean({ description: "Another call held the session for the entire wait. This call neither read output nor sent input." })),
  preempted: Type.Optional(Type.Literal(true, { description: "The wait yielded early to another input or interrupt. Any input already sent still applies." })),
  input_sent: Type.Optional(Type.Boolean({ description: "True when the terminal accepted chars, even if the program has not handled them. False on a busy timeout or after exit." })),
  wall_time_seconds: Type.Number({ minimum: 0 }),
  output: Type.String(),
  source_context: Type.Optional(Type.String()),
  session_id: Type.Optional(Type.Integer({ minimum: 1 })),
  detached_pid: Type.Optional(Type.Integer({ minimum: 1, description: "PID of the detached command's root process, which may be the shell. Launch does not confirm readiness." })),
  stdin_pending_bytes: Type.Optional(Type.Integer({ minimum: 1 })),
  exit_code: Type.Optional(Type.Integer({ description: "Exit status of the launched shell or direct command." })),
  original_token_count: Type.Integer({ minimum: 0 }),
  truncated: Type.Optional(Type.Boolean()),
  full_output_path: Type.Optional(Type.String()),
  log_truncated: Type.Optional(Type.Boolean({ description: "True when full_output_path is partial due to the log size cap or a write error." })),
  cancelled: Type.Optional(Type.Boolean()),
  interrupt_sent: Type.Optional(Type.Boolean()),
  termination_reason: Type.Optional(Type.Literal("ctrl_c")),
}, { additionalProperties: false });

export type TerminalOutput = Static<typeof terminalOutputSchema>;

export const MAX_OUTPUT_BYTES = 1024 * 1024;
export const TTY_PAUSE_MS = 100;
const CR = Buffer.from("\r");

export function utf8FloorBoundary(bytes: Uint8Array, limit: number): number {
  const capped = Math.min(limit, bytes.length);
  if (capped <= 0) return 0;
  let lead = capped - 1;
  const floor = Math.max(0, capped - 4);
  while (lead > floor && (bytes[lead] & 0xc0) === 0x80) lead--;
  const b = bytes[lead];
  let width = 0;
  if (b < 0x80) {
    width = 1;
  } else if (b >= 0xc2 && b <= 0xdf) {
    width = 2;
  } else if (b >= 0xe0 && b <= 0xef) {
    width = 3;
  } else if (b >= 0xf0 && b <= 0xf4) {
    width = 4;
  }
  return width > 0 && lead + width > capped ? lead : capped;
}

function utf8(bytes: Buffer, trimStart: boolean, trimEnd: boolean): string {
  let start = 0;
  let end = bytes.length;
  if (trimStart) while (start < end && (bytes[start] & 0xc0) === 0x80) start++;
  if (trimEnd && end > start) {
    let lead = end - 1;
    while (lead > start && (bytes[lead] & 0xc0) === 0x80) lead--;
    const byte = bytes[lead];
    let width = 4;
    if (byte < 0x80) {
      width = 1;
    } else if (byte < 0xe0) {
      width = 2;
    } else if (byte < 0xf0) {
      width = 3;
    }
    if (lead + width > end) end = lead;
  }
  return bytes.subarray(start, end).toString("utf8");
}

const nonPrintingControls = /[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

export function stripTerminalControls(text: string): string {
  // Node's stripper leaves the final byte of CSI sequences such as ConPTY's erase-character (X).
  return stripVTControlCharacters(text.replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, ""));
}

export function hasVisibleTerminalText(text: string): boolean {
  return Boolean(stripTerminalControls(text).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").trim());
}

const osc = /(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|(?=\x1b[^\\]))/g;

// An OSC (title, hyperlink, OSC 52) can span arbitrarily many native reads
// and lines; non-ST ESC aborts an unterminated OSC and starts a new sequence.
export function completeTerminalText(text: string): string {
  const start = Math.max(text.lastIndexOf("\x1b]"), text.lastIndexOf("\x9d"));
  if (start >= 0 && /^[^\x07\x1b\x9c]*\x1b?$/.test(text.slice(start + 1))) return text.slice(0, start);
  const partial = /(?:\x1b$|(?:\x1b\[|\x9b)[0-?]*[ -/]*$)/.exec(text.slice(-8192));
  return partial ? text.slice(0, -partial[0].length) : text;
}

// Own one decoder per stream, not per call to terminal_io.
export class TerminalDecoder {
  private utf8 = new TextDecoder();
  private pending: string;

  constructor(pending = "") {
    this.pending = pending;
  }

  decode(bytes?: Uint8Array): string {
    if (!bytes && (this.pending === "\x1b]" || this.pending === "\x1b]\x1b")) {
      this.pending = "";
      return this.utf8.decode();
    }
    const text = this.pending + this.utf8.decode(bytes, { stream: !!bytes });
    const complete = completeTerminalText(text);
    this.pending = bytes ? text.slice(complete.length) : "";
    // Retain the open delimiter and possible first half of ST, never the
    // invisible payload. This also bounds memory for unterminated titles.
    if (this.pending.startsWith("\x1b]") || this.pending.startsWith("\x9d")) {
      this.pending = this.pending.endsWith("\x1b") ? "\x1b]\x1b" : "\x1b]";
    }
    const stripped = complete.replace(osc, "");
    // Strip an unterminated OSC that was aborted by the buffered ESC sequence.
    return this.pending.startsWith("\x1b") ? stripped.replace(/(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*$/, "") : stripped;
  }
}

// The pseudo-terminal size passed to openpty in native/src/session.rs.
const PTY_COLUMNS = 120;
const PTY_ROWS = 30;

// ConPTY clears unused rows before restoring the cursor, or advances
// across the entire erased bottom row while the cursor is hidden.
function* screenFills(text: string) {
  const pattern = /(?:\x1b\[K\r\n){1,29}\x1b\[K(?:\x1b\[\?25[hl])?\x1b\[120C|(?:(?:\x1b\[K)?\r\n){2,29}(?:\x1b\[K)?\x1b\[(\d{0,2})(?:;(\d{0,3}))?[Hf]/g;
  for (const match of text.matchAll(pattern)) {
    const column = Number(match[2]) || 1;
    if (column > PTY_COLUMNS) continue;
    let start = match.index;
    if (!match[0].endsWith("C")) {
      const blanks = PTY_ROWS - (Number(match[1]) || 1);
      const extra = match[0].split("\n").length - 1 - blanks;
      if (blanks < 1 || extra < 0 || (extra && column !== 1 && !match[0].includes("\x1b[K"))) continue;
      // A restore at the start of a new row includes real line breaks
      // before the blank part of the screen, even without erase-line
      // controls on a freshly cleared screen. Keep those breaks.
      for (let i = 0; i < extra; i++) start = text.indexOf("\n", start) + 1;
    }
    yield { start, end: match.index + match[0].length, column };
  }
}

function normalizeConPty(text: string, previous: string): string {
  text = text.replace(/\x1b\[(?:\?25[hl]|[\d;:]*m)/g, "");
  let start = 0, restored = "";
  for (const span of screenFills(text)) {
    const width = visibleWidth(stripTerminalControls(text.slice(text.lastIndexOf("\n", span.start - 1) + 1, span.start)));
    restored += text.slice(start, span.start) + " ".repeat(Math.max(0, span.column - 1 - width));
    start = span.end;
  }
  if (start) text = restored + text.slice(start);
  // ConPTY clears the unused end of the bottom row with spaces and
  // positions the cursor back where the next write will continue.
  text = text.replace(/(?<! ) +\x1b\[(\d{1,2});(\d{1,3})[Hf]/g, (match, row, column) => {
    const clear = PTY_COLUMNS + 1 - Number(column);
    const blanks = match.indexOf("\x1b");
    return Number(row) === PTY_ROWS && clear > 0 && clear <= blanks ? match.slice(0, blanks - clear) : match;
  });
  // On scroll, ConPTY sends CRLF, returns to the right edge of the
  // penultimate row and repaints its final cell to force a soft wrap.
  // Only join a verified replay. A real newline followed by the same
  // character, or a cursor motion elsewhere, must keep both characters.
  return (previous + text).replace(
    /([^\r\n])\r\n\x1b\[(\d{1,2});(\d{1,3})[Hf]\1/gu,
    (match, cell, row, column) =>
      Number(row) === PTY_ROWS - 1 && Number(column) + visibleWidth(cell) === PTY_COLUMNS + 1 ? cell : match,
  ).slice(previous.length);
}

const editsLine = /\x08|(?:\x1b\[|\x9b)\d*[DGK]/;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// ConPTY encodes tabs as cursor motion. Bound padding even for a stream
// of arbitrarily large CSI distances.
function boundedGap() {
  let padding = MAX_OUTPUT_BYTES;
  return (width: number) => {
    const n = Math.min(PTY_COLUMNS, width, padding);
    padding -= n;
    return " ".repeat(n);
  };
}

// Pipes can contain the same inline edits a PTY would paint. Backspace
// moves the cursor; it does not delete the suffix or join two versions.
// Store cells sparsely and record CSI 0K / 1K erasures on monotonic stacks
// so no sequence of erasures can trigger O(n^2) clearing or blank padding.
// An empty string marks the trailing half of a wide glyph.
function editRow(row: string, gap: (n: number) => string, initialColumn = 0): string {
  if (!editsLine.test(row)) return initialColumn ? " ".repeat(initialColumn) + row : row;
  const cells = new Map<number, { glyph: string; seq: number }>();
  const erasedRight: Array<{ col: number; seq: number }> = [];
  const erasedLeft: Array<{ col: number; seq: number }> = [];
  let seq = 0;
  let column = initialColumn;
  let high = initialColumn;
  const clearAll = () => {
    cells.clear();
    erasedRight.length = 0;
    erasedLeft.length = 0;
    high = 0;
  };
  const isErased = (col: number, writtenAt: number): boolean => {
    if (erasedRight.length) {
      let lo = 0, hi = erasedRight.length - 1, hit = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (erasedRight[mid]!.col <= col) { hit = mid; lo = mid + 1; }
        else hi = mid - 1;
      }
      if (hit >= 0 && erasedRight[hit]!.seq > writtenAt) return true;
    }
    if (erasedLeft.length) {
      let lo = 0, hi = erasedLeft.length - 1, hit = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (erasedLeft[mid]!.col >= col) { hit = mid; lo = mid + 1; }
        else hi = mid - 1;
      }
      if (hit >= 0 && erasedLeft[hit]!.seq > writtenAt) return true;
    }
    return false;
  };
  const alive = (col: number) => {
    const entry = cells.get(col);
    return entry && !isErased(col, entry.seq) ? entry : undefined;
  };
  const put = (glyph: string, width: number) => {
    if (!width) {
      if (column > 0) {
        const prev = alive(column - 1);
        if (prev) {
          if (prev.glyph === "") {
            const lead = alive(column - 2);
            if (lead) lead.glyph += glyph;
          } else {
            prev.glyph += glyph;
          }
        }
      }
      return;
    }
    const writeSeq = ++seq;
    if (alive(column)?.glyph === "") cells.set(column - 1, { glyph: " ", seq: writeSeq });
    if (alive(column + width)?.glyph === "") cells.set(column + width, { glyph: " ", seq: writeSeq });
    cells.set(column++, { glyph, seq: writeSeq });
    if (width === 2) cells.set(column++, { glyph: "", seq: writeSeq });
    if (column > high) high = column;
  };
  for (const [index, token] of row.split(/(\x08+|(?:\x1b\[|\x9b)\d*[CDGK])/g).entries()) {
    if (index % 2) {
      if (token.endsWith("K")) {
        // Erasing cells does not move the cursor. Delay leading blanks
        // until final rendering.
        const mode = Number(token.slice(token[0] === "\x1b" ? 2 : 1, -1));
        if (mode === 2) {
          clearAll();
        } else if (mode === 0) {
          if (column === 0) {
            clearAll();
          } else if (column < high) {
            const eraseSeq = ++seq;
            if (alive(column)?.glyph === "") cells.set(column - 1, { glyph: " ", seq: eraseSeq });
            while (erasedRight.length && erasedRight.at(-1)!.col >= column) erasedRight.pop();
            erasedRight.push({ col: column, seq: eraseSeq });
            high = column;
          }
        } else if (mode === 1) {
          if (column + 1 >= high) {
            clearAll();
          } else {
            const eraseSeq = ++seq;
            if (alive(column + 1)?.glyph === "") cells.set(column + 1, { glyph: " ", seq: eraseSeq });
            while (erasedLeft.length && erasedLeft.at(-1)!.col <= column) erasedLeft.pop();
            erasedLeft.push({ col: column, seq: eraseSeq });
          }
        }
        continue;
      }
      const distance = token[0] === "\b" ? token.length : Number(token.slice(token[0] === "\x1b" ? 2 : 1, -1)) || 1;
      if (token.endsWith("C") || token.endsWith("G")) {
        const target = token.endsWith("G") ? distance - 1 : column + distance;
        const limit = Math.max(column, high);
        column = target > limit ? limit + gap(target - limit).length : Math.max(0, target);
      } else column = Math.max(0, column - distance);
      continue;
    }
    const run = stripTerminalControls(token).replace(nonPrintingControls, "");
    if (!/[^\x20-\x7e]/.test(run)) {
      for (const ch of run) put(ch, 1);
    } else {
      for (const { segment } of graphemes.segment(run)) {
        if (segment === "\t") {
          for (const ch of gap(8 - column % 8)) put(ch, 1);
        } else put(segment, visibleWidth(segment));
      }
    }
  }
  const surviving: Array<[number, string]> = [];
  for (const [col, entry] of cells) {
    if (!isErased(col, entry.seq)) surviving.push([col, entry.glyph]);
  }
  if (!surviving.length) return "";
  surviving.sort((a, b) => a[0] - b[0]);
  let out = "";
  let pos = 0;
  for (const [col, glyph] of surviving) {
    if (col > pos) out += " ".repeat(col - pos);
    out += glyph;
    pos = col + 1;
  }
  return out;
}

export function plainText(text: string, conPty = false, previous = ""): string {
  return terminalRows(text, conPty, previous).replaceAll("\r\n", "\n");
}

// Keep the producer's line endings until after byte budgeting. This preserves
// native file/search output boundaries without charging for hidden VT data.
function terminalRows(text: string, conPty: boolean, previous = ""): string {
  // ConPTY also redraws via column-1 moves. Fold same-row updates while
  // preserving moves to other rows as log boundaries.
  text = text.replace(osc, "");
  if (conPty) text = normalizeConPty(text, previous);
  // ConPTY may translate cursor-left/backspace into absolute positioning.
  // Keep a horizontal edit inside its original row for editRow to apply,
  // tracking the current row from line 1 + newlines so neither upward nor
  // downward row jumps are mistaken for inline edits.
  if (/\x1b\[\d*;\d+[Hf]/.test(text)) {
    let current = 1;
    let start = 0;
    text = text.replace(/\n|\x1b\[(\d*)(?:;(\d*))?[Hf]/g, (move, row, column, at) => {
      if (move === "\n") {
        current++;
        start = at + 1;
        return move;
      }
      const target = Number(row) || 1;
      const inline = target === current && Number(column) > 1 && stripTerminalControls(text.slice(start, at)).length;
      current = target;
      start = at + move.length;
      return inline ? "\x1b[" + column + "G" : move;
    });
  }
  const gap = boundedGap();
  // On ConPTY's initially cleared screen, row positioning preserves real leading blank lines.
  const initial = /^((?:\x1b\[[0-?]*[ -/]*[@-~])*)\x1b\[([1-9]\d?);\d{1,3}[Hf]/.exec(text);
  let output = initial?.[1].includes("\x1b[2J") ? "\n".repeat(Number(initial[2]) - 1) : "";
  let row: number | undefined;
  let outputRow: number | undefined;
  let moved = false;
  let indent = 0;
  for (const [index, part] of text.split(/(\x1b\[(?:\d*(?:;\d{0,3})?[Hf]|0*1?G))/g).entries()) {
    if (index % 2) {
      if (!part.endsWith("G")) row = Number.parseInt(part.slice(2), 10) || 1;
      indent = (Number(part.slice(2, -1).split(";")[1]) || 1) - 1;
      moved = !indent || row !== outputRow;
      continue;
    }
    // Keep NUL record separators (rg -0, git -z) available to Code Mode.
    const edited = editsLine.test(part) ? part.replace(/[^\n\0]+/g, (line, lineOffset: number) => {
      // Erasing from column one clears the frame even when no replacement
      // text follows (including intervening SGR resets). A style reset alone leaves the frame visible.
      const crErase = /\r(?:(?:\x1b\[|\x9b)[0-9;:]*m)*(?:\x1b\[|\x9b)[02]?K/;
      const hasCrErase = line.includes("\r") && crErase.test(line);
      const visible = hasCrErase ? line.split(crErase).at(-1)! : line;
      let lead = 0;
      if (lineOffset === 0 && indent > 0) {
        if (!hasCrErase && !line.startsWith("\r")) lead = gap(indent).length;
        indent = 0;
      }
      return visible.replace(/[^\r]+/g, (span, spanOffset: number) => editRow(span, gap, spanOffset === 0 ? lead : 0));
    }) : part;
    const spaced = edited.replace(/\x1b\[(\d{0,3})C/g, (_, n) => gap(Number(n) || 1));
    const plain = stripTerminalControls(spaced).replace(nonPrintingControls, "");
    if (!plain) continue;
    const startsWithBreak = /^\r?\n/.test(plain);
    if (moved && output && !output.endsWith("\n") && !startsWithBreak) {
      output += row === outputRow ? "\r" : "\n".repeat(Math.min(PTY_ROWS, Math.max(1, (row ?? 1) - (outputRow ?? 1))));
    }
    if (indent && !startsWithBreak) output += gap(indent);
    indent = 0;
    output += plain;
    if (row !== undefined) row += plain.split("\n").length - 1;
    outputRow = row;
    moved = false;
  }
  return output.split("\n").map((line, index, lines) => {
    // CR redraws replace the line; a trailing CR awaits the next write.
    const crlf = index + 1 < lines.length && line.endsWith("\r");
    line = line.replace(/\r+$/, "");
    return line.slice(line.lastIndexOf("\r") + 1) + (crlf ? "\r" : "");
  }).join("\n");
}

const HEAD_BUDGET = MAX_OUTPUT_BYTES / 2;
const TAIL_BUDGET = MAX_OUTPUT_BYTES - HEAD_BUDGET;

function nextBufferSize(needed: number, limit: number): number {
  let size = 4096;
  while (size < needed && size < limit) size <<= 1;
  return Math.min(limit, size);
}

export class OutputBuffer {
  private headBuf = Buffer.alloc(0);
  private headLen = 0;
  private tailBuf = Buffer.alloc(0);
  private tailStart = 0;
  private tailLen = 0;
  private rendered?: { text: string; truncated: boolean };
  // The editable line shares the bounded head and tail with committed output.
  private lineStart: number | undefined = 0;
  private lastByte = 0;
  omittedBytes = 0;
  originalBytes = 0;

  readonly maxBytes: number;
  private readonly conPty: boolean;
  private readonly previous: string;

  constructor(maxBytes: number, conPty = false, previous = "") {
    this.maxBytes = maxBytes;
    this.conPty = conPty;
    this.previous = previous;
  }

  append(bytes: Buffer): void {
    if (!bytes.length) return;
    this.rendered = undefined;
    if (!this.maxBytes) { this.omit(bytes.length); return; }
    let start = 0;
    for (let cr = bytes.indexOf(13); cr >= 0; cr = bytes.indexOf(13, cr + 1)) {
      if (bytes[cr + 1] === 10) continue;
      this.appendRun(bytes.subarray(start, cr));
      if (this.lineStart === undefined) this.retain(CR);
      this.lastByte = 13;
      start = cr + 1;
    }
    this.appendRun(bytes.subarray(start));
  }

  omit(count: number): void {
    this.rendered = undefined;
    this.omittedBytes += count;
    this.lineStart = undefined;
    this.lastByte = 0;
  }

  private appendRun(bytes: Buffer): void {
    if (!bytes.length) return;
    if (this.lastByte === 13) {
      const end = this.lineStart;
      const first = bytes[0];
      if (end === undefined) {
        // The literal CR after a VT sequence starts a new editable span.
        this.lineStart = this.headLen + this.tailLen + this.omittedBytes;
      } else if (first === 9 || (first >= 0x20 && first !== 0x7f && (first !== 0xc2 || bytes[1] >= 0xa0))) {
        this.headLen = Math.min(this.headLen, end);
        const rest = end - this.headLen;
        this.omittedBytes = Math.min(this.omittedBytes, rest);
        this.tailLen = Math.min(this.tailLen, rest - this.omittedBytes);
        if (!this.tailLen) this.tailStart = 0;
      } else this.retain(CR);
    }
    this.retain(bytes);
    for (let i = bytes.length - 1; i >= 0; i--) {
      const byte = bytes[i];
      if (byte === 10) {
        this.lineStart = this.headLen + this.tailLen + this.omittedBytes - (bytes.length - i - 1);
        break;
      }
      // Leave VT controls, including split UTF-8 C1 sequences, to plainText.
      const previous = i ? bytes[i - 1] : this.lastByte;
      if (byte === 7 || byte === 0x1b || (previous === 0xc2 && byte >= 0x80 && byte <= 0x9f)) {
        this.lineStart = undefined;
        break;
      }
    }
    this.lastByte = bytes[bytes.length - 1];
  }

  private retain(bytes: Buffer): void {
    // Stage up to the native byte limit, independently of the requested
    // display size. Cutting a VT sequence can expose hidden title text.
    const fill = this.omittedBytes ? 0 : Math.min(bytes.length, HEAD_BUDGET - this.headLen);
    if (fill) {
      if (this.headLen + fill > this.headBuf.length) {
        const next = Buffer.allocUnsafe(nextBufferSize(this.headLen + fill, HEAD_BUDGET));
        if (this.headLen) this.headBuf.copy(next, 0, 0, this.headLen);
        this.headBuf = next;
      }
      bytes.copy(this.headBuf, this.headLen, 0, fill);
      this.headLen += fill;
    }
    bytes = bytes.subarray(fill);
    if (!bytes.length) return;
    if (bytes.length >= TAIL_BUDGET) {
      this.omittedBytes += this.tailLen + bytes.length - TAIL_BUDGET;
      if (this.tailBuf.length < TAIL_BUDGET) this.tailBuf = Buffer.allocUnsafe(TAIL_BUDGET);
      bytes.copy(this.tailBuf, 0, bytes.length - TAIL_BUDGET, bytes.length);
      this.tailStart = 0;
      this.tailLen = TAIL_BUDGET;
      return;
    }
    const excess = Math.max(0, this.tailLen + bytes.length - TAIL_BUDGET);
    if (excess) {
      this.omittedBytes += excess;
      this.tailStart = (this.tailStart + excess) % this.tailBuf.length;
      this.tailLen -= excess;
    }
    const needed = this.tailLen + bytes.length;
    if (needed > this.tailBuf.length) {
      const next = Buffer.allocUnsafe(nextBufferSize(needed, TAIL_BUDGET));
      if (this.tailLen) {
        const first = Math.min(this.tailLen, this.tailBuf.length - this.tailStart);
        this.tailBuf.copy(next, 0, this.tailStart, this.tailStart + first);
        if (first < this.tailLen) this.tailBuf.copy(next, first, 0, this.tailLen - first);
      }
      this.tailBuf = next;
      this.tailStart = 0;
    }
    const cap = this.tailBuf.length;
    const writeAt = (this.tailStart + this.tailLen) % cap;
    const first = Math.min(bytes.length, cap - writeAt);
    bytes.copy(this.tailBuf, writeAt, 0, first);
    if (first < bytes.length) bytes.copy(this.tailBuf, 0, first, bytes.length);
    this.tailLen += bytes.length;
  }

  private headSlice(): Buffer {
    return this.headBuf.subarray(0, this.headLen);
  }

  private tailSlice(): Buffer {
    if (!this.tailLen) return Buffer.alloc(0);
    const cap = this.tailBuf.length;
    const end = this.tailStart + this.tailLen;
    if (end <= cap) return this.tailBuf.subarray(this.tailStart, end);
    return Buffer.concat([this.tailBuf.subarray(this.tailStart), this.tailBuf.subarray(0, end - cap)], this.tailLen);
  }

  private render() {
    if (!this.maxBytes) return { text: "", truncated: this.omittedBytes > 0 };
    let first: Buffer, last: Buffer;
    const clipped = (text: string) => ({ text: text.replaceAll("\r\n", "\n").replace(/\r$/, ""), truncated: true });
    if (!this.omittedBytes) {
      const head = this.headSlice();
      const raw = this.tailLen ? Buffer.concat([head, this.tailSlice()], this.headLen + this.tailLen) : head;
      const text = terminalRows(raw.toString("utf8"), this.conPty, this.previous);
      if (Buffer.byteLength(text) <= this.maxBytes) return { text: text.replaceAll("\r\n", "\n"), truncated: false };
      first = last = Buffer.from(text);
      // Keep a complete record intact if only its line breaks overflow.
      if (first.subarray(this.maxBytes).every(byte => byte === 10 || byte === 13)) {
        return clipped(first.toString("utf8", 0, this.maxBytes));
      }
    } else {
      first = Buffer.from(terminalRows(completeTerminalText(utf8(this.headSlice(), false, true)), this.conPty, this.previous));
      last = Buffer.from(terminalRows(utf8(this.tailSlice(), true, false), this.conPty, ""));
    }
    // Reserve at least half the budget for content. When even a compact
    // separator would displace one end, show a single contiguous slice.
    // The structured result still reports truncation.
    const full = "\n... output truncated ...\n";
    const marker = this.maxBytes >= 2 * full.length ? full : "…";
    const room = Math.max(0, this.maxBytes - Buffer.byteLength(marker));
    const left = Math.min(Math.floor(room / 2), first.length);
    const right = Math.min(room - left, last.length);
    let head = utf8(first.subarray(0, left), false, true).replace(/\r$/, "");
    let tail = utf8(last.subarray(last.length - right), true, false);
    if (!head || !tail) {
      const text = utf8(first.subarray(0, this.maxBytes), false, true) ||
        utf8(last.subarray(-this.maxBytes), true, false);
      return clipped(text);
    }
    const headBreak = head.lastIndexOf("\n");
    const tailBreak = tail.indexOf("\n");
    if (headBreak >= 0 && head.slice(0, headBreak + 1).trim()) head = head.slice(0, headBreak + 1);
    if (tailBreak >= 0 && tail.slice(tailBreak + 1).trim()) tail = tail.slice(tailBreak + 1);
    const gap = head.endsWith("\n") && marker.startsWith("\n") ? marker.slice(1) : marker;
    return clipped(head + gap + tail);
  }

  private get view() { return this.rendered ??= this.render(); }
  get retainedBytes(): number { return Buffer.byteLength(this.text); }
  get truncated(): boolean { return this.view.truncated; }
  get text(): string { return this.view.text; }
}
