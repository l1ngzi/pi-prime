// Head/tail retention follows OpenAI Codex b8dceb0d (Apache-2.0).
import { stripVTControlCharacters } from "node:util";

import { Type } from "typebox";

export const terminalOutputSchema = Type.Object({
  wall_time_seconds: Type.Number({ minimum: 0 }),
  output: Type.String(),
  session_id: Type.Optional(Type.Integer({ minimum: 1 })),
  stdin_pending_bytes: Type.Optional(Type.Integer({ minimum: 1 })),
  exit_code: Type.Optional(Type.Integer()),
  original_token_count: Type.Integer({ minimum: 0 }),
  truncated: Type.Optional(Type.Boolean()),
  full_output_path: Type.Optional(Type.String()),
  log_truncated: Type.Optional(Type.Boolean({ description: "True when full_output_path is partial due to the log size cap or a write error." })),
  cancelled: Type.Optional(Type.Boolean()),
  interrupt_sent: Type.Optional(Type.Boolean()),
  termination_reason: Type.Optional(Type.Literal("ctrl_c")),
}, { additionalProperties: false });

export const MAX_OUTPUT_BYTES = 1024 * 1024;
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

export function stripTerminalControls(text: string): string {
  // Node's stripper leaves the final byte of CSI sequences such as ConPTY's erase-character (X).
  return stripVTControlCharacters(text.replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, ""));
}

export function plainText(text: string): string {
  // ConPTY also redraws via column-1 moves. Fold same-row updates while
  // preserving moves to other rows as log boundaries.
  text = text.replace(/(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)/g, "");
  // On ConPTY's initially cleared screen, row positioning preserves real leading blank lines.
  const initial = /^((?:\x1b\[[0-?]*[ -/]*[@-~])*)\x1b\[([1-9]\d?);1[Hf]/.exec(text);
  let output = initial?.[1].includes("\x1b[2J") ? "\n".repeat(Number(initial[2]) - 1) : "";
  let row: number | undefined;
  let outputRow: number | undefined;
  let moved = false;
  for (const [index, part] of text.split(/(\x1b\[(?:\d*(?:;1?)?[Hf]|1?G))/g).entries()) {
    if (index % 2) {
      if (!part.endsWith("G")) row = Number.parseInt(part.slice(2), 10) || 1;
      moved = true;
      continue;
    }
    const plain = stripTerminalControls(part).replace(/\r\n/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
    if (!plain) continue;
    if (moved && output && !output.endsWith("\n") && !plain.startsWith("\n")) output += row === outputRow ? "\r" : "\n";
    output += plain;
    if (row !== undefined) row += plain.split("\n").length - 1;
    outputRow = row;
    moved = false;
  }
  return output.split("\n").map(line => {
    // CR redraws replace the line; a trailing CR awaits the next write.
    line = line.replace(/\r+$/, "");
    return line.slice(line.lastIndexOf("\r") + 1);
  }).join("\n");
}

export class OutputBuffer {
  private head = Buffer.alloc(0);
  private tail = Buffer.alloc(0);
  // The editable line shares the bounded head and tail with committed output.
  private lineStart: number | undefined = 0;
  private lastByte = 0;
  omittedBytes = 0;
  originalBytes = 0;

  readonly maxBytes: number;

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
  }

  append(bytes: Buffer): void {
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
        this.lineStart = this.retainedBytes + this.omittedBytes;
      } else if (first === 9 || (first >= 0x20 && first !== 0x7f && (first !== 0xc2 || bytes[1] >= 0xa0))) {
        this.head = this.head.subarray(0, end);
        const rest = end - this.head.length;
        this.omittedBytes = Math.min(this.omittedBytes, rest);
        this.tail = this.tail.subarray(0, rest - this.omittedBytes);
      } else this.retain(CR);
    }
    this.retain(bytes);
    for (let i = bytes.length - 1; i >= 0; i--) {
      const byte = bytes[i];
      if (byte === 10) {
        this.lineStart = this.retainedBytes + this.omittedBytes - (bytes.length - i - 1);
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
    const headBudget = Math.floor(this.maxBytes / 2);
    const fill = Math.min(bytes.length, headBudget - this.head.length);
    if (fill) this.head = Buffer.concat([this.head, bytes.subarray(0, fill)]);
    bytes = bytes.subarray(fill);
    const tailBudget = this.maxBytes - headBudget;
    if (bytes.length >= tailBudget) {
      this.omittedBytes += this.tail.length + bytes.length - tailBudget;
      this.tail = Buffer.from(bytes.subarray(bytes.length - tailBudget));
    } else if (bytes.length) {
      const excess = Math.max(0, this.tail.length + bytes.length - tailBudget);
      this.omittedBytes += excess;
      this.tail = Buffer.concat([this.tail, bytes]).subarray(excess);
    }
  }

  get retainedBytes(): number {
    return this.head.length + this.tail.length;
  }

  get truncated(): boolean {
    return this.omittedBytes > 0;
  }

  get text(): string {
    if (this.maxBytes === 0) return "";
    if (!this.truncated) return plainText(Buffer.concat([this.head, this.tail]).toString("utf8"));
    let head = plainText(utf8(this.head, false, true));
    let tail = plainText(utf8(this.tail, true, false));
    const headBreak = head.lastIndexOf("\n");
    const tailBreak = tail.indexOf("\n");
    if (headBreak >= 0 && head.slice(0, headBreak + 1).trim()) head = head.slice(0, headBreak + 1);
    if (tailBreak >= 0 && tail.slice(tailBreak + 1).trim()) tail = tail.slice(tailBreak + 1);
    return `${head}${head && !head.endsWith("\n") ? "\n" : ""}... output truncated ...\n${tail}`;
  }
}
