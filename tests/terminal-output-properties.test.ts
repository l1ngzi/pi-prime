import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { OutputBuffer, TerminalDecoder, plainText } from "../src/terminal/output.ts";

// Replay with FC_SEED and --test-name-pattern. fast-check shrinks failures and
// prints the seed, shrink path and minimal input. CI is deterministic.
const settings = {
  seed: Number(process.env.FC_SEED ?? 47321),
  numRuns: process.env.PI_PRIME_DIFFERENTIAL_FULL === "1" ? 2000 : 100,
  ...(process.env.FC_PATH ? { path: process.env.FC_PATH } : {}),
};

const word = fc.array(fc.constantFrom("abc", " ", "中", "🟢", "e\u0301", "\t", "β", "x"), { maxLength: 6 }).map(a => a.join(""));
const label = fc.constantFrom("plain", "HiT", "\x1b[32mh\x1b[0mit", "skip", "HIT skip", "跳过");
const row = fc.tuple(word, label, word, fc.constantFrom("\n", "\r\n", "\r")).map(a => a.join(""));
const log = fc.array(row, { minLength: 1, maxLength: 14 }).map(a => a.join(""));
// Deliberately independent: one whole string, only the grammar we generate.
// No production parser, clipping, byte offsets or cursor calculations.
function reference(input: string) {
  const clean = input.replace(/\x1b\[\d+m/g, "").replaceAll("\r\n", "\n");
  const lines = clean.split("\n").map(s => s.replace(/\r+$/, "").split("\r").at(-1)).join("\n");
  return lines.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

test("differential: consuming arbitrary poll fragments agrees with ordinary log replay", async () => {
  await fc.assert(fc.asyncProperty(log, fc.integer({ min: 1, max: 16 }), async (raw, step) => {
    const input = raw.replace(/\r\n?/g, "\n");
    const bytes = Buffer.from(input);
    const decoder = new TerminalDecoder();
    let collected = "";
    for (let i = 0; i < bytes.length; i += step) collected += plainText(decoder.decode(bytes.subarray(i, i + step)));
    collected += plainText(decoder.decode());
    assert.equal(collected, reference(input).join(""));
  }), settings);
});

test("property: the visible byte budget includes any marker, even on split UTF-8 and CRLF", () => {
  fc.assert(fc.property(log, fc.integer({ min: 0, max: 128 }), fc.nat(256), (source, budget, split) => {
    const input = source.replace(/\r?\n|\r/g, "\r\n");
    const bytes = Buffer.from(input);
    const visible = reference(input).join("");
    const decoder = new TerminalDecoder(), output = new OutputBuffer(budget);
    for (const part of [bytes.subarray(0, split), bytes.subarray(split)]) {
      output.append(Buffer.from(decoder.decode(part)));
    }
    assert.ok(Buffer.byteLength(output.text) <= budget);
    assert.ok(!output.text.includes("\uFFFD"));
    // Original line endings count against the budget before normalizing
    // for display, as in the native file and search tools.
    assert.equal(output.truncated, Buffer.byteLength(visible.replaceAll("\n", "\r\n")) > budget);
    if (!output.truncated) assert.equal(output.text, visible);
  }), settings);
});

test("a short budget keeps usable text and avoids splitting a line just to keep its final newline", () => {
  for (const [input, budget, expected] of [
    ["HEADTAIL", 4, "HEAD"], ["🟢🟠🔴", 4, "🟢"],
    ["abc\r\ndef\r\n", 8, "abc\ndef"], ["abc\r\ndef\r\n", 10, "abc\ndef\n"],
    ["start 完成\n", 12, "start 完成"],
    ["START-" + "a".repeat(8) + "TARGET" + "b".repeat(8) + "-END\n", 32, "START-aaaaaaaaTARGETbbbbbbbb-END"],
  ] as const) {
    const output = new OutputBuffer(budget);
    output.append(Buffer.from(input));
    assert.equal(output.text, expected);
    assert.equal(output.truncated, expected !== input.replaceAll("\r\n", "\n"));
  }
  for (const budget of [8, 20, 32, 64, 256]) {
    const output = new OutputBuffer(budget);
    output.append(Buffer.from("ABC".repeat(50)));
    output.omit(100);
    output.append(Buffer.from("XYZ".repeat(50)));
    assert.ok(output.truncated);
    assert.match(output.text, /^A.*(?:…|output truncated).*Z$/s);
    assert.ok(Buffer.byteLength(output.text) <= budget);
  }
});

test("differential: hidden titles never appear when split or larger than the visible budget", () => {
  const title = "hidden".repeat(3000);
  for (const end of ["\x07", "\x1b\\", "\x9c"]) {
    const raw = Buffer.from("O\x1b]0;" + title + end + "K\n");
    for (const step of [1, 857, 8192, 12000, raw.length]) {
      const decoder = new TerminalDecoder();
      const parts: string[] = [];
      for (let i = 0; i < raw.length; i += step) {
        const output = new OutputBuffer(4);
        output.append(Buffer.from(decoder.decode(raw.subarray(i, i + step))));
        assert.equal(output.truncated, false);
        if (output.text) parts.push(output.text);
      }
      assert.equal(parts.join("") + decoder.decode(), "OK\n");
    }
  }
});

test("ConPTY screen fills do not consume visible budget while preserving real blank lines and spacing", () => {
  const fill = (n: number) => "\x1b[K\r\n".repeat(n) + "\x1b[K\x1b[?25l\x1b[120C";
  const menu = "  Region\x1b[K\r\n\x1b[7m北京\x1b[27m\x1b[K\r\nOK? ";
  const frame = "\x1b[2J\x1b[H" + menu + fill(27);
  const expected = "  Region\n北京\nOK? ";
  const tty = new TerminalDecoder();
  const output = new OutputBuffer(64, true);
  for (const byte of Buffer.from(frame)) output.append(Buffer.from(tty.decode(Buffer.of(byte))));
  assert.equal(output.text, expected);
  assert.equal(output.truncated, false);
  assert.equal(plainText("Pick a file:" + "\r\n".repeat(29) + "\x1b[1;14H\x1b[?25h", true), "Pick a file: ");
  assert.equal(plainText("heading\r\n\r\n  item\r\n", true), "heading\n\n  item\n");
  assert.equal(plainText("\x1b[2J\x1b[Hheading" + "\r\n".repeat(29) + "\x1b[2;1Hnext", true), "heading\nnext");
  assert.equal(plainText("  data \r\n\r\n    \r\nnext ", true), "  data \n\n    \nnext ");
  assert.equal(plainText("one\x1b[120Ctwo", true), "one" + " ".repeat(120) + "two");
});

test("inline ANSI edits and erasures apply to visible text cleanly", () => {
  for (const [raw, visible] of [
    ["READY\r\x1b[K\n", "\n"],
    ["READY\r\x1b[0m\x1b[K\n", "\n"],
    ["READY\r\x1b[32;1m\x1b[2KDone\n", "Done\n"],
    ["READY\r\x1b[2K\n", "\n"],
    ["READY\r\x1b[0m\n", "READY\n"],
    ["READY\x1b[2K\n", "\n"],
    ["Downloading 100%\x1b[16D\x1b[KDone\n", "Done\n"],
    ["READY\x1b[5D\x1b[0KSTART\n", "START\n"],
    ["bad\x1b[3D\x1b[2K好\n", "好\n"],
    ["begin\r\nresult=PASS\x1b[4DFAIL\r\n", "begin\nresult=FAIL\n"],
    ["begin\r\nresult=PASS\x1b[8GFAIL\r\n", "begin\nresult=FAIL\n"],
    ["begin\r\nresult=PASS\x1b[2;8HFAIL\r\n", "begin\nresult=FAIL\n"],
    ["A中👩‍💻e\u0301B\bZ\n", "A中👩‍💻e\u0301Z\n"],
    ["中a\x1b[2D\x1b[0K", " "],
    ["中a\x1b[3D\x1b[1K", "  a"],
  ]) {
    assert.equal(plainText(raw, true), visible);
    assert.equal(plainText(raw, false), visible);
  }
});

test("repeated CSI 2K and CSI 1K erasures scale linearly without quadratic blank materialization", () => {
  const push = Array.prototype.push;
  let spaces = 0;
  const started = performance.now();
  try {
    Array.prototype.push = function (...items: unknown[]) {
      for (const item of items) if (item === " ") spaces++;
      return push.apply(this, items);
    };
    const out = new OutputBuffer(32);
    out.append(Buffer.from("\x1b[2Kx".repeat(4096)));
    assert.ok(Buffer.byteLength(out.text) <= 32);
    assert.match(out.text, /x$/);
    assert.equal(plainText("\x1b[2Kx".repeat(16)), " ".repeat(15) + "x");
    const sparseLeft = plainText("a".repeat(4000) + "\x1b[2Ga\x1b[2000G\x1b[1K".repeat(1000));
    assert.equal(sparseLeft.length, 4000);
    assert.equal(sparseLeft, " ".repeat(2000) + "a".repeat(2000));
  } finally {
    Array.prototype.push = push;
  }
  assert.equal(spaces, 0, "editRow must not build quadratic dense space arrays");
  assert.ok(performance.now() - started < 2000, "sparse line edits must complete quickly");
});

test("absolute cursor jumps to earlier or off-row lines never overwrite the current row inline", () => {
  for (const conPty of [false, true]) {
    assert.equal(plainText("first\r\nSECOND\x1b[1;2Hend", conPty), "first\nSECOND\n end");
    assert.equal(plainText("first\r\nSECOND\x1b[3;2Hend", conPty), "first\nSECOND\n\n end");
    assert.equal(plainText("\x1b[2Jfirst\r\nSECOND\x1b[5;2Hend", conPty), "first\nSECOND\n\n\n\n end");
    assert.equal(plainText("\x1b[2J\x1b[Hfirst\r\nSECOND\x1b[5;2Hend", conPty), "first\nSECOND\n\n\n end");
    assert.equal(plainText("\x1b[1;5HABC\x1b[1;6HZ", conPty), "    AZC");
    assert.equal(plainText("\x1b[1;5HABC\x1b[1;2HZ", conPty), " Z  ABC");
  }
});

test("OutputBuffer appends CR redraws after a large committed prefix in linear time without quadratic Buffer.concat copies", () => {
  const concat = Buffer.concat;
  let copied = 0;
  try {
    Buffer.concat = ((list: readonly Uint8Array[], totalLength?: number) => {
      const merged = concat(list, totalLength);
      copied += merged.length;
      return merged;
    }) as typeof Buffer.concat;
    const raw = Buffer.from("X".repeat(500_000) + "\n" + "\r50%".repeat(16_384) + "\r100%\n");
    const started = performance.now();
    const out = new OutputBuffer(32, true);
    out.append(raw);
    assert.equal(copied, 0, "append() must not re-copy head/tail via Buffer.concat on CR redraws");
    assert.ok(performance.now() - started < 500, "500 KiB + 16384 CR redraws must append quickly");
    assert.ok(Buffer.byteLength(out.text) <= 32);
    assert.match(out.text, /^X.*100%\n$/s);
  } finally {
    Buffer.concat = concat;
  }
});

test("multiline OSC 52 and CSI-aborted OSC titles decode identically across whole and chunked streams", () => {
  const multiOsc = "\x1b]52;c;" + ("B".repeat(76) + "\n").repeat(200) + "\x07END";
  const abortedOsc = "\x1b]0;title\x1b[0mBODY\nERROR";
  for (const [raw, expected] of [
    [multiOsc, "END"],
    [abortedOsc, "BODY\nERROR"],
    ["\x1b]0;first\x1b]0;second\x07OK", "OK"],
  ] as const) {
    const bytes = Buffer.from(raw);
    for (const step of [1, 7, 13, 257, bytes.length]) {
      const decoder = new TerminalDecoder();
      let decoded = "";
      for (let i = 0; i < bytes.length; i += step) decoded += decoder.decode(bytes.subarray(i, i + step));
      decoded += decoder.decode();
      assert.equal(plainText(decoded), expected, `step=${step}`);
    }
  }
});
