import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto, { randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import terminal from "../src/terminal/index.ts";
import { DEFAULT_WAIT_MS, TerminalRuntime, type TerminalOutput } from "../src/terminal/runtime.ts";
import { createTerminalWorkspace, delay, node, shell, windows } from "./terminal-helpers.ts";

const { cwd, start, terminalTools } = await createTerminalWorkspace();

test("a tiny visible budget never exposes the hidden title or ConPTY setup", async t => {
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  for (const tty of [false, true]) {
    const cmd = node("console.log('\\x1b]0;'+'hidden-title'.repeat(50)+'\\x07OK')");
    const result = await runtime.exec({ cwd, cmd, tty, max_output_tokens: 1, yield_time_ms: 5000 });
    assert.equal(result.exit_code, 0);
    assert.equal(result.output, "OK\n");
    assert.equal(result.truncated, undefined);
  }
});

test("interleaved pipe writes preserve complete UTF-8 characters in output and log", async t => {
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  const cmd = node("const b=Buffer.from('中🧪');process.stdout.write(b.subarray(0,1));" +
    "setTimeout(()=>process.stderr.write('progress\\n'),100);setTimeout(()=>process.stdout.write(b.subarray(1)),250)");
  const { session_id } = await runtime.exec({ cwd, cmd, yield_time_ms: 0 });
  assert.ok(session_id);
  const ready = await runtime.write({ session_id, yield_time_ms: 5000, max_output_tokens: 3 });
  assert.equal(ready.exit_code, 0);
  assert.ok(ready.full_output_path);
  const data = await readFile(ready.full_output_path, "utf8");
  assert.equal(data.replace("progress\n", ""), "中🧪");
  assert.ok(data.includes("progress\n"));
  assert.doesNotMatch(ready.output, /\uFFFD/);
});

test("a zero-budget drain of an oversized managed log preserves the final diagnostic and marks the gap", async t => {
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  const cmd = node("process.stdout.write('汉🙂'.repeat(2516583));console.log('FINAL_OUTPUT')");
  const result = await runtime.exec({ cwd, cmd, yield_time_ms: 15000, max_output_tokens: 0 });
  assert.equal(result.exit_code, 0);
  assert.equal(result.output, "");
  assert.ok(result.log_truncated && result.full_output_path);
  const data = await readFile(result.full_output_path);
  assert.ok(data.length <= 16 * 1024 * 1024);
  const log = new TextDecoder("utf-8", { fatal: true }).decode(data);
  assert.ok(log.startsWith("汉🙂"));
  assert.equal(log.split("... terminal log truncated ...").length, 2);
  assert.ok(log.endsWith("FINAL_OUTPUT\n"));
});

test("Windows terminal preserves columns separated by tabs", { skip: !windows }, async t => {
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  for (const tty of [false, true]) {
    const result = await runtime.exec({ cwd, tty, cmd: '[Console]::WriteLine("12`t34")', yield_time_ms: 10_000 });
    assert.equal(result.exit_code, 0);
    assert.equal(result.output, tty ? "12      34\n" : "12\t34\n");
  }
});

test("long JSON stays parseable when the Windows terminal scrolls at a soft wrap", { skip: !windows }, async t => {
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  const record = { path: "src/" + "a".repeat(106) + "X.js", ok: true };
  const content = "ok\n".repeat(32) + JSON.stringify(record) + "\n";
  const result = await runtime.exec({
    cwd, tty: true, yield_time_ms: 10_000, cmd: node("process.stdout.write(" + JSON.stringify(content) + ")"),
  });
  assert.equal(result.exit_code, 0);
  assert.deepEqual(JSON.parse(result.output.slice(result.output.indexOf("{"))), record);
  assert.equal(result.output, content);
});

test("Windows terminal keeps split JSON intact across a pause and repeated polls", { skip: !windows }, async t => {
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  const row = JSON.stringify({ id: "a".repeat(155) }) + "\n";
  const logs = "log\n".repeat(35);
  for (const cut of [119, 120]) {
    const cmd = node("process.stdout.write(" + JSON.stringify(logs + row.slice(0, cut)) +
      "); setTimeout(() => process.stdout.write(" + JSON.stringify(row.slice(cut)) + "), 150)");
    let result = await runtime.exec({ cwd, tty: true, yield_time_ms: 0, cmd });
    let text = result.output;
    while (result.session_id !== undefined) {
      result = await runtime.write({ session_id: result.session_id, chars: "", yield_time_ms: 50 });
      text += result.output;
    }
    assert.equal(result.exit_code, 0);
    assert.equal(text, logs + row);
  }
});

test("zero-yield exit waits for a second poll to drain the final bytes", async t => {
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  await runtime.ready;
  const bytes = Buffer.from("终");
  const calls: string[] = [];
  let polls = 0;
  Object.assign(runtime, { async request({ op }: { op: string }) {
    calls.push(op);
    if (op === "spawn") return;
    if (op === "close") return { termination_requested: false, exit_code: 0 };
    assert.equal(op, "poll");
    const closed = ++polls === 2;
    const chunk = closed ? bytes.subarray(1) : bytes.subarray(0, 1);
    return { head: chunk.toString("base64"), tail: "", original_bytes: chunk.length, omitted_bytes: 0,
      exit_code: 0, output_closed: closed, log_available: false, failure: null };
  } });
  const first = await runtime.exec({ cmd: "exit 0", cwd, yield_time_ms: 0 });
  assert.ok(first.session_id);
  assert.equal(first.exit_code, undefined);
  assert.equal(first.output, "");
  assert.deepEqual(calls, ["spawn", "poll"]);
  const last = await runtime.write({ session_id: first.session_id, yield_time_ms: 0 });
  assert.equal(last.output, "终");
  assert.equal(last.exit_code, 0);
  assert.equal(last.session_id, undefined);
  assert.deepEqual(calls, ["spawn", "poll", "poll", "close"]);
});

test("explicit close wakes a live collector and preserves drained output before queued input", { timeout: 10000 }, async t => {
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  let close: Promise<string> | undefined;
  let queued: Promise<unknown> | undefined;
  const running = runtime.exec({
    cwd, cmd: node('console.log("BEFORE_CLOSE"); setTimeout(() => {}, 20000)'), yield_time_ms: 15000,
    update(chunk) {
      if (close || !chunk.output.includes("BEFORE_CLOSE")) return;
      const session_id = chunk.session_id!;
      close = runtime.close(session_id);
      queued = assert.rejects(runtime.write({ session_id, chars: "late" }), /clos/);
    },
  });
  const error = await running.catch((e: Error) => e);
  assert.ok(error instanceof Error, JSON.stringify(error));
  assert.match(error.message, /clos/);
  assert.ok(close && queued);
  assert.equal(await close, "termination_requested");
  await queued;
  const log = /Full output: (.+)/.exec(error.message)?.[1];
  assert.ok(log, error.message);
  assert.match(await readFile(log, "utf8"), /BEFORE_CLOSE/);
});

test("cancellation retains consumed EARLY output through exit and repeated polls", async () => {
  const runtime = new TerminalRuntime();
  try {
    const early = await start(runtime, node('console.log("EARLY");setTimeout(()=>console.log("LATE"),600)'), false, "EARLY");
    assert.ok(early.full_output_path);
    assert.match(await readFile(early.full_output_path, "utf8"), /EARLY/);
    const done = await runtime.write({ session_id: early.session_id, yield_time_ms: 2000 });
    assert.equal(done.exit_code, 0);
    assert.equal(done.full_output_path, early.full_output_path);
    assert.match(await readFile(done.full_output_path!, "utf8"), /EARLY[\s\S]*LATE/);
    assert.equal((await runtime.write({ session_id: early.session_id })).full_output_path, early.full_output_path);
    await assert.rejects(runtime.write({ session_id: early.session_id, chars: "text", interrupt: true }), /without chars/);
  } finally { await runtime.dispose(); }
});

test("TTY trims excess trailing blank rows while pipe output preserves them", async t => {
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  for (const tty of [false, true]) {
    const result = await runtime.exec({ cwd, cmd: node('process.stdout.write("ROW\\n\\n\\n\\n")'), tty, yield_time_ms: 10_000 });
    assert.equal(result.exit_code, 0);
    if (tty) assert.match(result.output, /ROW\n?$/);
    else assert.equal(result.output, "ROW\n\n\n\n");
  }
});

test("six-digit session IDs retry collisions with both live and closed sessions", async t => {
  const candidates = [100_000, 100_000, 999_999, 100_000, 999_999, 482_731];
  const random = t.mock.method(crypto, "randomInt", (min: number, max: number) => {
    assert.equal(min, 100_000);
    assert.equal(max, 1_000_000);
    const id = candidates.shift();
    assert.ok(id, "unexpected ID allocation");
    return id;
  });
  syncBuiltinESMExports();
  t.after(() => { random.mock.restore(); syncBuiltinESMExports(); });
  const runtime = new TerminalRuntime();
  try {
    const options = { cwd, cmd: shell("Start-Sleep -Seconds 30", "sleep 30"), yield_time_ms: 0 };
    const first = await runtime.exec(options);
    const second = await runtime.exec(options);
    assert.equal(first.session_id, 100_000);
    assert.equal(second.session_id, 999_999);
    await runtime.close(first.session_id!);
    const third = await runtime.exec(options);
    assert.equal(third.session_id, 482_731);
    assert.equal(candidates.length, 0);
    await assert.rejects(runtime.write({ session_id: first.session_id! }), /was closed/);
    for (const session_id of [second.session_id!, third.session_id!]) {
      assert.equal((await runtime.write({ session_id, yield_time_ms: 0 })).session_id, session_id);
    }
  } finally { await runtime.dispose(); }
});

test("default pipe waits finish short commands without an extra polling round", async () => {
  const runtime = new TerminalRuntime();
  try {
    const command = shell("Start-Sleep -Milliseconds 1300; 'DONE'", "sleep 1.3; printf 'DONE\\n'");
    const direct = await runtime.exec({ cwd, cmd: command });
    assert.equal(direct.exit_code, 0);
    assert.equal(direct.output.trim(), "DONE");
    const background = await runtime.exec({ cwd, cmd: command, yield_time_ms: 0 });
    assert.ok(background.session_id);
    const polled = await runtime.write({ session_id: background.session_id });
    assert.equal(polled.exit_code, 0);
    assert.equal(polled.output.trim(), "DONE");
  } finally { await runtime.dispose(); }
});

test("long wait windows accept up to 300s, and default collection spans jobs past the 10s exec default", async () => {
  const runtime = new TerminalRuntime();
  try {
    const [direct, background] = await Promise.all([
      runtime.exec({ cwd, cmd: node('setTimeout(() => console.log("LONG_DONE"), 1500)'), yield_time_ms: 60_000 }),
      runtime.exec({ cwd, cmd: node('setTimeout(() => console.log("COLLECT_DONE"), 11000)'), yield_time_ms: 0 }),
    ]);
    assert.equal(direct.exit_code, 0, JSON.stringify(direct));
    assert.match(direct.output, /LONG_DONE/);
    assert.ok(background.session_id);
    const finished = await runtime.write({ session_id: background.session_id });
    assert.equal(finished.exit_code, 0, JSON.stringify(finished));
    assert.match(finished.output, /COLLECT_DONE/);
  } finally { await runtime.dispose(); }
});

test("session discovery recovers unknown IDs and closing one session preserves another", async () => {
  const runtime = new TerminalRuntime();
  try {
    const cmd = node('console.log("READY"); setInterval(() => {}, 1000)');
    const first = await start(runtime, cmd, false);
    const second = await start(runtime, cmd, false);
    const sessions = runtime.list();
    assert.equal(sessions.length, 2);
    assert.ok(sessions.every(s => s.cwd === cwd && !s.tty && s.status === "running" && s.command.includes("READY")));
    await assert.rejects(runtime.write({ session_id: 42 }), error => {
      const message = String(error);
      return message.includes(String(first.session_id)) && message.includes(String(second.session_id)) && message.includes("terminal_sessions");
    });
    await runtime.close(first.session_id);
    await runtime.close(first.session_id); // Repeated cleanup is harmless.
    assert.deepEqual(runtime.list().map(s => s.session_id), [second.session_id]);
    assert.equal((await runtime.write({ session_id: second.session_id, yield_time_ms: 0 })).session_id, second.session_id);
    await assert.rejects(runtime.close(42), /Unknown terminal session 42/);
  } finally { await runtime.dispose(); }
});

test("TTY survives cancelled wait; native line endings and Unicode input are incremental", async () => {
  const runtime = new TerminalRuntime();
  try {
    const initial = await start(runtime, shell("[Console]::Write('progress 0%'); Start-Sleep -Milliseconds 150; [Console]::Write(\"`rprogress 50%\"); Start-Sleep -Milliseconds 150; [Console]::WriteLine(\"`rprogress 100%\"); [Console]::WriteLine('READY'); for($i=0;$i -lt 2;$i++){ $line=[Console]::ReadLine(); [Console]::WriteLine(\"OUT[$i]=$line\") }", "printf 'progress 0%%'; sleep .15; printf '\\rprogress 50%%'; sleep .15; printf '\\rprogress 100%%\\nREADY\\n'; for i in 0 1; do IFS= read -r line; printf 'OUT[%s]=%s\\n' \"$i\" \"$line\"; done"), true);
    assert.match(initial.output, /^progress 100%\nREADY/, initial.output);
    const first = await runtime.write({ session_id: initial.session_id, chars: windows ? "first\r" : "first\n" });
    assert.ok(first.output.includes("OUT[0]=first"));
    assert.ok(!first.output.includes("READY"));
    const second = await runtime.write({ session_id: initial.session_id, chars: windows ? "\n中文😀\n" : "中文😀\n", yield_time_ms: 2000 });
    assert.ok(second.output.includes("OUT[1]=中文😀"));
    assert.ok(!second.output.includes("OUT[0]"));
    assert.equal(second.exit_code, 0);
    const finished = await runtime.write({ session_id: initial.session_id });
    assert.equal(finished.exit_code, 0);
    assert.equal(finished.output, "");
    const late = await runtime.write({ session_id: initial.session_id, chars: "more\n" });
    assert.equal(late.input_sent, false);
    assert.equal(late.exit_code, 0);
    assert.equal(late.output, "");
    const spacing = await runtime.exec({ cwd, tty: true, yield_time_ms: 10_000, cmd: shell('[Console]::Write("`n`n  indented`n")', "printf '\\n\\n  indented\\n'") });
    assert.equal(spacing.output, "\n\n  indented\n");
  } finally { await runtime.dispose(); }
});

test("a Windows TTY restores processed Ctrl+C when Pi runs in a detached process group", { skip: !windows }, () => {
  const cmd = node(`
    process.once('SIGINT', () => { console.log('HANDLED'); process.exit(0) });
    console.log('READY');
    setTimeout(() => console.log('MISSED'), 3000);
  `);
  const probe = `
    import { TerminalRuntime } from ${JSON.stringify(new URL("../src/terminal/runtime.ts", import.meta.url).href)};
    const rt = new TerminalRuntime();
    try {
      const {session_id} = await rt.exec({cwd:${JSON.stringify(cwd)}, cmd:${JSON.stringify(cmd)}, tty:true, yield_time_ms:0});
      const ready = await rt.write({session_id});
      if (!ready.output.includes("READY")) throw new Error(ready.output);
      const result = await rt.write({session_id, interrupt:true, yield_time_ms:5000});
      console.log(JSON.stringify(result));
    } finally { await rt.dispose(); }
  `;
  const options = { input: probe, detached: true, windowsHide: true, encoding: "utf8" as const, timeout: 20000 };
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-"], options);
  assert.equal(child.status, 0, child.stderr);
  const reply = JSON.parse(child.stdout);
  assert.equal(reply.interrupt_sent, true);
  assert.match(reply.output, /HANDLED/);
  assert.doesNotMatch(reply.output, /MISSED/);
});

test("a TTY can handle Ctrl+C and apply input even when the response wait is cancelled", async t => {
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  const cmd = node(`
    process.stdin.setRawMode(true);
    process.stdin.on("data", chunk => {
      for (const key of chunk.toString()) {
        if (key === "\\x03") console.log("HANDLED");
        if (key === "x") process.stdout.write("APPLIED\\n", () => process.exit(0));
      }
    });
    console.log("READY");
  `);
  const { session_id, output } = await runtime.exec({ cwd, cmd, tty: true });
  assert.ok(session_id && output.includes("READY"), output);
  const interrupt = await runtime.write({ session_id, interrupt: true });
  assert.equal(interrupt.interrupt_sent, true);
  assert.equal(interrupt.session_id, session_id);

  // The first update comes after input has been enqueued. Resume with a poll only.
  const controller = new AbortController();
  const cancelled = await runtime.write({ session_id, chars: "x", signal: controller.signal, update: () => controller.abort() });
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.input_sent, true);
  assert.equal(cancelled.session_id, session_id);
  const final = await runtime.write({ session_id, yield_time_ms: 5000 });
  assert.equal(final.exit_code, 0);
  assert.match(interrupt.output + cancelled.output + final.output, /HANDLED\s+APPLIED/);
});

test("readline can edit TTY input with backspace and arrow keys while pipes stay plain", async t => {
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  const shell = await runtime.exec({ cwd, cmd: node("console.log(process.env.TERM)") });
  assert.equal(shell.output.trim(), "dumb");
  const cmd = node(`
    const rl = require("node:readline").createInterface({ input: process.stdin, output: process.stdout });
    rl.question("READY> ", answer => { console.log("ANSWER=" + answer); rl.close(); });
  `);
  const { session_id } = await start(runtime, cmd, true);
  const reply = await runtime.write({ session_id, chars: "ace\x7f\x1b[Db\r", yield_time_ms: 5000 });
  assert.equal(reply.exit_code, 0);
  assert.match(reply.output, /ANSWER=abc/);
});

test("a backpressured TTY reports pending bytes and remains usable until a large write drains", { timeout: 30_000 }, async t => {
  const run = terminalTools(t);
  const gate = join(cwd, "start-stdin-reader");
  // Place a four-byte UTF-8 character across each 1024-byte write boundary.
  const chars = "xxx" + "中😀a".repeat(8191) + "xxxxx";
  const size = Buffer.byteLength(chars);
  const digest = crypto.createHash("sha256").update(chars).digest("hex");
  const cmd = node(`
    process.stdin.setRawMode(true);
    const timer = setInterval(() => {
      if (!require("fs").existsSync(${JSON.stringify(gate)})) return;
      clearInterval(timer);
      let bytes = 0;
      const hash = require("crypto").createHash("sha256");
      process.stdin.on("data", chunk => {
        if (chunk.includes(33)) process.exit(0);
        bytes += chunk.length;
        hash.update(chunk);
        if (bytes >= ${size}) console.log("READ=" + bytes + " " + hash.digest("hex"));
      });
    }, 20);
    console.log("READY");
  `);
  const initial = (await run("exec_command", { cmd, tty: true })).structuredContent as TerminalOutput;
  assert.match(initial.output, /READY/);
  const session_id = initial.session_id;
  assert.ok(session_id);
  const write = await run("terminal_io", { session_id, chars, yield_time_ms: 0 });
  let pending = (write.structuredContent as TerminalOutput).stdin_pending_bytes;
  assert.ok(pending && pending <= size);
  assert.ok(write.content.some(part => part.type === "text" && part.text.includes(`${pending} stdin bytes pending`)));
  assert.equal(((await run("exec_command", { cmd: "exit 42" })).structuredContent as TerminalOutput).exit_code, 42);
  await writeFile(gate, "");
  let output = "";
  const deadline = performance.now() + 20_000;
  while (pending || !output.includes("READ=")) {
    assert.ok(performance.now() < deadline, "the reader did not receive the queued input");
    const poll = (await run("terminal_io", { session_id, yield_time_ms: 200 })).structuredContent as TerminalOutput;
    assert.equal(poll.session_id, session_id);
    assert.ok((poll.stdin_pending_bytes ?? 0) <= (pending ?? 0));
    pending = poll.stdin_pending_bytes;
    output += poll.output;
  }
  assert.ok(output.includes(`READ=${size} ${digest}`), output);
  const end = (await run("terminal_io", { session_id, chars: "!", yield_time_ms: 5000 })).structuredContent as TerminalOutput;
  assert.equal(end.exit_code, 0);
  assert.equal(end.stdin_pending_bytes, undefined);
});

test("TTY waits respect the deadline and report pending input even if cancelled after enqueue", async t => {
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  await runtime.ready;
  let writing = false, shown = false;
  let cancelOnWrite: AbortController | undefined;
  Object.assign(runtime, { async request({ op }: { op: string }) {
    if (op === "spawn") return;
    if (op === "write") {
      writing = true;
      cancelOnWrite?.abort();
      return true;
    }
    assert.equal(op, "poll");
    const bytes = Buffer.from(writing && !shown ? "prompt" : "");
    shown ||= writing;
    return { head: bytes.toString("base64"), tail: "", original_bytes: bytes.length, omitted_bytes: 0,
      pending_stdin_bytes: writing ? 1024 : 0, exit_code: null, output_closed: false, log_available: false, failure: null };
  } });
  const { session_id } = await runtime.exec({ cwd, cmd: "interactive", tty: true, yield_time_ms: 0 });
  assert.ok(session_id);
  const started = performance.now();
  const result = await runtime.write({ session_id, chars: "x".repeat(1024) });
  assert.ok(performance.now() - started >= 200, "the 100ms TTY quiet period cut short the 250ms write wait");
  assert.equal(result.output, "prompt");
  assert.equal(result.stdin_pending_bytes, 1024);
  cancelOnWrite = new AbortController();
  const cancelled = await runtime.write({ session_id, chars: "x", signal: cancelOnWrite.signal });
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.stdin_pending_bytes, 1024);
  assert.equal(cancelled.input_sent, true);
});

test("cancelled queued writer cannot unlock an active collector", async () => {
  const runtime = new TerminalRuntime();
  try {
    const initial = await start(runtime, shell("[Console]::WriteLine('READY'); for($i=0;$i -lt 2;$i++){ $line=[Console]::ReadLine(); if($line -eq 'A'){ Start-Sleep -Milliseconds 800 }; [Console]::WriteLine(\"OUT=$line\") }", "printf 'READY\\n'; for i in 0 1; do IFS= read -r line; if [[ $line == A ]]; then sleep .8; fi; printf 'OUT=%s\\n' \"$line\"; done"), true);
    const first = runtime.write({ session_id: initial.session_id, chars: "A\n", yield_time_ms: 1500 });
    const controller = new AbortController();
    const queued = runtime.write({ session_id: initial.session_id, chars: "X\n", signal: controller.signal });
    const rejected = assert.rejects(queued, /abort/i);
    controller.abort();
    const third = runtime.write({ session_id: initial.session_id, chars: "B\n", yield_time_ms: 2000 });
    const [a, b] = await Promise.all([first, third, rejected]).then(values => [values[0], values[1]]);
    assert.ok(a.output.includes("OUT=A"));
    assert.ok(!a.output.includes("OUT=B"));
    assert.ok(b.output.includes("OUT=B"));
    assert.ok(!b.output.includes("OUT=A"));
    assert.equal(b.exit_code, 0);
  } finally { await runtime.dispose(); }
});

test("default TTY settles promptly; explicit zero drains or starts without waiting", async t => {
  const runtime = new TerminalRuntime();
  try {
    let readyAt = 0;
    const began = performance.now();
    const initial = await runtime.exec({ cwd, tty: true,
      cmd: shell("[Console]::WriteLine('READY'); $line=[Console]::ReadLine(); [Console]::WriteLine(\"OUT=$line\"); [Console]::ReadLine() > $null", "printf 'READY\\n'; IFS= read -r line; printf 'OUT=%s\\n' \"$line\"; read -r"),
      update: output => { if (!readyAt && output.output.includes("READY")) readyAt = performance.now(); },
    });
    const startup = performance.now() - began;
    assert.ok(initial.session_id);
    assert.ok(readyAt);
    assert.ok(performance.now() - readyAt < 500, "a visible prompt must not wait for the default deadline");
    const polling = performance.now();
    const empty = await runtime.write({ session_id: initial.session_id, yield_time_ms: 0 });
    assert.equal(empty.output, "");
    assert.ok(performance.now() - polling < 500, "explicit zero polling must not acquire a hidden wait floor");
    const typing = performance.now();
    const echo = await runtime.write({ session_id: initial.session_id, chars: "first\n" });
    const input = performance.now() - typing;
    assert.ok(echo.output.includes("OUT=first"));
    assert.ok(!echo.output.includes("READY"));
    assert.equal((await runtime.write({ session_id: initial.session_id, chars: "quit\n", yield_time_ms: 5000 })).exit_code, 0);
    const burst = await runtime.exec({ cwd, tty: true,
      cmd: shell("[Console]::WriteLine('WAVE_ONE'); Start-Sleep -Milliseconds 350; [Console]::WriteLine('WAVE_TWO'); $null=[Console]::ReadLine()", "printf 'WAVE_ONE\\n'; sleep .35; printf 'WAVE_TWO\\n'; read -r"),
    });
    assert.ok(burst.session_id);
    const late = await runtime.write({ session_id: burst.session_id, yield_time_ms: 2000 });
    assert.ok((burst.output + late.output).includes("WAVE_TWO"), "early quiet return must preserve later output");
    assert.ok(!late.output.includes("WAVE_ONE"));
    assert.equal((await runtime.write({ session_id: burst.session_id, chars: "quit\n", yield_time_ms: 5000 })).exit_code, 0);
    const explicit = await runtime.exec({
      cwd, tty: true, yield_time_ms: DEFAULT_WAIT_MS,
      cmd: node("console.log('WAVE_ONE'); setTimeout(() => console.log('WAVE_TWO'), 350)"),
    });
    assert.equal(explicit.exit_code, 0, "an explicit wait must span the pause even when it equals the default");
    assert.match(explicit.output, /WAVE_ONE\s+WAVE_TWO/);
    const spawning = performance.now();
    const pending = await runtime.exec({ cwd, cmd: shell("Start-Sleep -Seconds 20", "sleep 20"), yield_time_ms: 0 });
    assert.ok(pending.session_id);
    assert.ok(performance.now() - spawning < 500, "explicit zero exec must not wait for command completion");
    await runtime.close(pending.session_id);
    t.diagnostic(`TTY prompt ${startup.toFixed(0)} ms; input response ${input.toFixed(0)} ms`);
  } finally { await runtime.dispose(); }
});

test("a zero display budget still settles on a real TTY prompt and consumes the bytes", { timeout: 15_000 }, async t => {
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  const cmd = node(`
    const input = process.stdin;
    input.setRawMode(true);
    process.stdout.write("\\x1b[2J\\x1b[H");
    setTimeout(() => process.stdout.write("step one> "), 250);
    input.once("data", () => {
      setTimeout(() => process.stdout.write("step two> "), 90);
      input.once("data", () => { console.log("completed"); input.pause(); });
    });
  `);
  const job = await runtime.exec({ cmd, cwd, tty: true, max_output_tokens: 0 });
  const session_id = job.session_id;
  assert.ok(session_id);
  assert.ok(job.wall_time_seconds < 4, "a discarded prompt must not wait for the ten-second deadline");
  assert.equal(job.output, "");
  assert.equal(job.truncated, true);
  assert.ok(job.full_output_path);
  assert.match(await readFile(job.full_output_path, "utf8"), /step one>/);
  const first = await runtime.write({ session_id, chars: "a", yield_time_ms: 0 });
  assert.equal(first.input_sent, true);
  const poll = await runtime.write({ session_id, max_output_tokens: 0 });
  assert.equal(poll.output, "");
  assert.equal(poll.truncated, true);
  assert.ok(poll.wall_time_seconds < 0.9);
  const end = await runtime.write({ session_id, chars: "b", yield_time_ms: 2500 });
  assert.match(end.output, /completed/);
  assert.doesNotMatch(end.output, /step (one|two)/);
  assert.equal(end.exit_code, 0);
});

test("input yields pure polls; Ctrl+C also preempts responses; cancelled tickets do not stick", async t => {
  const runtime = new TerminalRuntime();
  try {
    const terminal = await start(runtime, shell("[Console]::WriteLine('READY'); $line=[Console]::ReadLine(); [Console]::WriteLine(\"OUT=$line\")", "printf 'READY\\n'; IFS= read -r line; printf 'OUT=%s\\n' \"$line\""), true);
    const poll = runtime.write({ session_id: terminal.session_id, yield_time_ms: 5000 });
    await delay(50);
    const typing = performance.now();
    const [waiting, response] = await Promise.all([poll, runtime.write({ session_id: terminal.session_id, chars: "first\n", yield_time_ms: 1000 })]);
    const inputLatency = performance.now() - typing;
    assert.ok(inputLatency < 1500, "input must not wait behind an older 5-second poll");
    assert.equal(waiting.session_id, terminal.session_id);
    assert.equal(waiting.preempted, true);
    assert.equal(waiting.input_sent, undefined);
    assert.equal(waiting.cancelled, undefined);
    assert.equal(response.preempted, undefined);
    assert.ok(response.output.includes("OUT=first"));
    assert.equal(response.exit_code, 0);
    const initial = await start(runtime, node("console.log('READY');setTimeout(()=>{},20000)"), false);
    const first = runtime.write({ session_id: initial.session_id, yield_time_ms: 5000 });
    const second = runtime.write({ session_id: initial.session_id, yield_time_ms: 5000 });
    await delay(50);
    const controller = new AbortController();
    const cancelled = runtime.write({ session_id: initial.session_id, chars: "\u0003", signal: controller.signal });
    const rejected = assert.rejects(cancelled, /abort/i);
    controller.abort();
    await rejected;
    assert.equal(runtime.sessions.get(initial.session_id)?.pendingInputs, 0);
    assert.equal(runtime.sessions.get(initial.session_id)?.pendingInterrupts, 0);
    const interrupting = performance.now();
    const [a, b, killed] = await Promise.all([first, second, runtime.write({ session_id: initial.session_id, interrupt: true, yield_time_ms: 1000 })]);
    const interruptLatency = performance.now() - interrupting;
    assert.ok(interruptLatency < 1500, "Ctrl+C must not wait behind either 5-second poll");
    assert.equal(a.session_id, initial.session_id);
    assert.equal(b.session_id, initial.session_id);
    assert.ok(killed.exit_code !== undefined && killed.exit_code !== 0);
    assert.equal(killed.termination_reason, "ctrl_c");
    assert.equal(killed.interrupt_sent, true);
    assert.equal(killed.cancelled, undefined);
    const finished = await runtime.write({ session_id: initial.session_id });
    assert.equal(finished.termination_reason, "ctrl_c");
    assert.equal(finished.exit_code, killed.exit_code);
    assert.equal(finished.interrupt_sent, undefined);
    t.diagnostic(`Input during long poll ${inputLatency.toFixed(0)} ms; Ctrl+C ${interruptLatency.toFixed(0)} ms`);
  } finally { await runtime.dispose(); }
});

test("explicit interrupt=false vetoes ETX before touching a pipe or TTY, omitted still supports Ctrl+C", async t => {
  const run = terminalTools(t);
  for (const tty of [false, true]) {
    const cmd = node("console.log('alive');setTimeout(()=>console.log('normal exit'),850)");
    const job = (await run("exec_command", { cmd, tty, yield_time_ms: 0 })).structuredContent as TerminalOutput;
    const session_id = job.session_id;
    for (const chars of ["\x03", "abc\x03\n"]) {
      await assert.rejects(run("terminal_io", { session_id, chars, interrupt: false }), /interrupt=false.*No input was sent/);
    }
    for (const chars of ["\x03\n", "run\x03", "\x03\x03"]) {
      await assert.rejects(run("terminal_io", { session_id, chars }), /Ctrl\+C separately.*No input was sent/);
    }
    const end = (await run("terminal_io", { session_id, yield_time_ms: 4000 })).structuredContent as TerminalOutput;
    assert.equal(end.exit_code, 0);
    assert.match(end.output, /normal exit/);
    assert.equal(end.termination_reason, undefined);
  }
  const cmd = node("setTimeout(()=>console.log('late'),5000)");
  const job = (await run("exec_command", { cmd, yield_time_ms: 0 })).structuredContent as TerminalOutput;
  const stopped = (await run("terminal_io", { session_id: job.session_id, chars: "\x03", yield_time_ms: 2500 })).structuredContent as TerminalOutput;
  assert.equal(stopped.interrupt_sent, true);
  assert.equal(stopped.termination_reason, "ctrl_c");
});

test("closed stdin treats escaped Ctrl+C as text and points to the interrupt flag", async () => {
  const runtime = new TerminalRuntime();
  try {
    const terminal = await start(runtime, node('console.log("READY"); setInterval(() => {}, 1000)'), false);
    for (const chars of ["\\u0003", "\\x03", "ordinary text\n"]) {
      await assert.rejects(runtime.write({ session_id: terminal.session_id, chars }), /stdin is closed.*interrupt=true.*tty=true/);
      const stillRunning = await runtime.write({ session_id: terminal.session_id, yield_time_ms: 0 });
      assert.equal(stillRunning.session_id, terminal.session_id);
      assert.equal(stillRunning.interrupt_sent, undefined);
      assert.equal(stillRunning.termination_reason, undefined);
    }
    const stopped = await runtime.write({ session_id: terminal.session_id, interrupt: true, yield_time_ms: 2000 });
    assert.equal(stopped.session_id, undefined);
    assert.equal(stopped.interrupt_sent, true);
    assert.equal(stopped.termination_reason, "ctrl_c");
    const late = await runtime.write({ session_id: terminal.session_id, chars: "\\u0003" });
    assert.equal(late.exit_code, stopped.exit_code);
    assert.equal(late.input_sent, false);
    assert.equal(late.interrupt_sent, undefined);
  } finally { await runtime.dispose(); }
});

test("escaped Ctrl+C spellings remain ordinary TTY input", async () => {
  const runtime = new TerminalRuntime();
  try {
    const terminal = await start(runtime, shell("[Console]::WriteLine('READY'); $line=[Console]::ReadLine(); [Console]::WriteLine(\"OUT=$line\")", "printf 'READY\\n'; IFS= read -r line; printf 'OUT=%s\\n' \"$line\""), true);
    const done = await runtime.write({ session_id: terminal.session_id, chars: "\\u0003\\x03\n", yield_time_ms: 2000 });
    assert.equal(done.exit_code, 0);
    assert.equal(done.interrupt_sent, undefined);
    assert.ok(done.output.includes("OUT=\\u0003\\x03"), done.output);
  } finally { await runtime.dispose(); }
});

// Hold the command until its session ID is known. Even a zero wait can return a fast exit.
function deferredExit() {
  const gate = join(cwd, randomUUID());
  const cmd = node(`
    const timer = setInterval(() => {
      if (!require("node:fs").existsSync(${JSON.stringify(gate)})) return;
      clearInterval(timer);
      console.log("DONE");
      process.exitCode = 7;
    }, 10);
  `) + (windows ? "; exit $LASTEXITCODE" : "");
  return { cmd, release: () => writeFile(gate, "") };
}

test("terminal_sessions lists exited sessions without draining output and close releases it", async t => {
  const run = terminalTools(t);
  const list = async () => {
    const result = await run("terminal_sessions", {});
    return (result.structuredContent as { sessions: ReturnType<TerminalRuntime["list"]> }).sessions;
  };
  for (const closeFirst of [false, true]) {
    const { cmd, release } = deferredExit();
    const started = await run("exec_command", { cmd, yield_time_ms: 0 });
    const { session_id } = started.structuredContent as TerminalOutput;
    assert.ok(session_id);
    await assert.rejects(run("terminal_sessions", { session_id }), /action=list without an ID/);
    await release();
    const deadline = performance.now() + 5000;
    while ((await list())[0]?.status === "running" && performance.now() < deadline) await delay(10);
    const [exited] = await list();
    assert.equal(exited?.session_id, session_id);
    assert.equal(exited.status, "exited");
    assert.equal(exited.exit_code, 7);
    if (closeFirst) {
      const closed = await run("terminal_sessions", { action: "close", session_id });
      assert.deepEqual(closed.structuredContent, { closed_session_id: session_id, close_status: "root_exited", sessions: [] });
    }
    const result = (await run("terminal_io", { session_id })).structuredContent as TerminalOutput;
    assert.equal(result.exit_code, 7);
    assert.equal(result.output.trim(), closeFirst ? "" : "DONE");
    assert.deepEqual(await list(), []);
  }
});

test("Ctrl+C after exit collects unread output without claiming an interrupt", async () => {
  const runtime = new TerminalRuntime();
  try {
    for (const tty of [false, true]) {
      const { cmd, release } = deferredExit();
      const initial = await runtime.exec({ cwd, tty, cmd, yield_time_ms: 0 });
      const session_id = initial.session_id;
      assert.ok(session_id);
      await release();
      const deadline = performance.now() + 5000;
      while (runtime.sessions.get(session_id)?.exitCode === null && performance.now() < deadline) await delay(10);
      assert.equal(runtime.sessions.get(session_id)?.exitCode, 7);
      const output = await runtime.write({ session_id, chars: "\u0003" });
      assert.equal(output.exit_code, 7);
      assert.equal(output.output.trim(), "DONE");
      assert.equal(output.session_id, undefined);
      assert.equal(output.interrupt_sent, undefined);
      assert.equal(output.termination_reason, undefined);
      const repeated = await runtime.write({ session_id, chars: "\u0003" });
      assert.equal(repeated.exit_code, 7);
      assert.equal(repeated.output, "");
      assert.equal(repeated.interrupt_sent, undefined);
    }
  } finally { await runtime.dispose(); }
});

test("late input collects the unconsumed diagnostic and explicitly reports no submission", async t => {
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  for (const tty of [false, true]) {
    const { session_id } = await runtime.exec({ cwd, tty, yield_time_ms: 0,
      cmd: shell("Start-Sleep -Milliseconds 150; 'FINAL_DIAG'; exit 28", "sleep .15; echo FINAL_DIAG; exit 28") });
    assert.ok(session_id);
    const deadline = performance.now() + 5000;
    while (runtime.sessions.get(session_id)?.exitCode === null && performance.now() < deadline) await delay(10);
    const result = await runtime.write({ session_id, chars: "followup\n" });
    assert.equal(result.exit_code, 28);
    assert.equal(result.input_sent, false);
    assert.equal(result.output.trim(), "FINAL_DIAG");
    const repeat = await runtime.write({ session_id, chars: "followup\n" });
    assert.equal(repeat.input_sent, false);
    assert.equal(repeat.exit_code, 28);
    assert.equal(repeat.output, "");
    assert.equal((await runtime.write({ session_id })).output, "");
  }
});

test("a standalone Enter submits the empty answer after a CR-terminated answer", { skip: !windows }, async t => {
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  const cmd = "[Console]::WriteLine('READY'); foreach($n in 1..2){ $v=[Console]::ReadLine(); [Console]::WriteLine(\"ACK$n=[$v]\") }";
  const { session_id } = await start(runtime, cmd, true);
  const first = await runtime.write({ session_id, chars: "first\r" });
  assert.match(first.output, /ACK1=\[first\]/);
  const second = await runtime.write({ session_id, chars: "\n", yield_time_ms: 2500 });
  assert.match(second.output, /ACK2=\[\]/);
  assert.equal(second.exit_code, 0);
});

test("pipe redraws count raw bytes and retain the raw log on truncation", async t => {
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  const raw = Buffer.from("\rworking".repeat(140_000) + "\rcomplete\r\nDONE\n");
  await writeFile(join(cwd, "progress.bin"), raw);
  const cmd = shell("$b=[IO.File]::ReadAllBytes('progress.bin'); [Console]::OpenStandardOutput().Write($b,0,$b.Length)", "cat progress.bin");
  const result = await runtime.exec({ cwd, cmd });
  assert.equal(result.exit_code, 0);
  assert.equal(result.output, "complete\nDONE\n");
  assert.equal(result.original_token_count, Math.ceil(raw.length / 4));
  assert.equal(result.truncated, undefined);
  assert.equal(result.full_output_path, undefined);

  const clipped = await runtime.exec({ cwd, cmd, max_output_tokens: 1 });
  assert.equal(clipped.truncated, true);
  assert.ok(clipped.full_output_path);
  t.after(() => rm(dirname(clipped.full_output_path!), { recursive: true, force: true }));
  assert.ok((await readFile(clipped.full_output_path)).equals(raw));
});

test("unread flood is bounded and referenced evidence survives shutdown", async () => {
  const runtime = new TerminalRuntime();
  let logPath: string | undefined;
  try {
    const initial = await start(runtime, node("console.log('READY');setTimeout(()=>{process.stdout.write('HEAD'+ '中文😀'.repeat(800000)+'TAIL')},400)"), false);
    await delay(1200);
    const output = await runtime.write({ session_id: initial.session_id, max_output_tokens: 128 });
    assert.equal(output.exit_code, 0);
    assert.equal(output.truncated, true);
    assert.ok(output.original_token_count > 1_000_000);
    assert.match(output.output, /^HEAD.*output truncated.*TAIL$/s);
    assert.ok(!output.output.includes("�"));
    assert.ok(Buffer.byteLength(output.output) < 600);
    logPath = output.full_output_path;
    assert.ok(logPath);
    const full = await readFile(logPath, "utf8");
    assert.ok(full.includes("HEAD" + "中文😀".repeat(800000) + "TAIL"));
    const finished = await runtime.write({ session_id: initial.session_id });
    assert.equal(finished.output, "");
    assert.equal(finished.full_output_path, logPath);
  } finally { await runtime.dispose(); }
  assert.ok(logPath);
  try { assert.match(await readFile(logPath, "utf8"), /^READY\r?\nHEAD/); }
  finally { await rm(dirname(logPath), { recursive: true, force: true }); }
});

test("close queued during natural exit reports the same root status as a later close", async t => {
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  const request = runtime["request"].bind(runtime);
  let queued: Promise<string> | undefined;
  let id = 0;
  runtime["request"] = operation => {
    if (operation.op === "close" && !queued) {
      id = operation.session_id;
      queued = runtime.close(id);
    }
    return request(operation);
  };
  const result = await runtime.exec({ cwd, cmd: node("process.exit(0)"), yield_time_ms: 10000 });
  assert.equal(result.exit_code, 0);
  assert.equal(await queued, "root_exited");
  assert.equal(await runtime.close(id), "root_exited");
});

test("terminal capacity never evicts a live command", async () => {
  const runtime = new TerminalRuntime();
  try {
    const running = await runtime.exec({ cwd, cmd: node("setTimeout(() => {}, 30000)"), yield_time_ms: 0 });
    assert.ok(running.session_id);
    const existing = runtime.sessions.get(running.session_id)!;
    // Use one real job and simulate the remaining occupied slots.
    for (let id = 1; id < 64; id++) runtime.sessions.set(id, { ...existing, id });
    try {
      await assert.rejects(runtime.exec({ cwd, cmd: node(""), yield_time_ms: 0 }), /terminal_sessions.*The command did not start/);
      assert.equal(runtime.list().length, 64);
      assert.equal(runtime.sessions.get(existing.id), existing);
    } finally { for (let id = 1; id < 64; id++) runtime.sessions.delete(id); }
    assert.equal(await runtime.close(existing.id), "termination_requested");
    assert.equal(await runtime.close(existing.id), "already_closed");
  } finally { await runtime.dispose(); }
});

test("cancelling a launch during eviction prevents spawn and leaves the slot usable", async t => {
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  const gate = join(cwd, randomUUID());
  const initial = await runtime.exec({ cwd, yield_time_ms: 0, cmd: node(`
    const timer = setInterval(() => {
      if (require("node:fs").existsSync(${JSON.stringify(gate)})) clearInterval(timer);
    }, 10);
  `) });
  assert.ok(initial.session_id);
  await writeFile(gate, "");
  const victim = runtime.sessions.get(initial.session_id)!;
  const deadline = performance.now() + 10_000;
  while (victim.exitCode === null && performance.now() < deadline) await delay(10);
  assert.equal(victim.exitCode, 0);
  for (let id = 1; id < 64; id++) {
    runtime.sessions.set(id, { ...victim, id, exitCode: null });
  }

  const controller = new AbortController();
  const reason = new Error("cancelled during eviction");
  const close = runtime.close.bind(runtime);
  const eviction = t.mock.method(runtime, "close", (id: number) => {
    assert.equal(id, victim.id);
    const closing = close(id);
    controller.abort(reason);
    return closing;
  });
  const updates: TerminalOutput[] = [];
  await assert.rejects(runtime.exec({
    cwd, cmd: node(""), yield_time_ms: 0, signal: controller.signal,
    update: output => updates.push(output),
  }), error => error === reason);
  assert.equal(eviction.mock.callCount(), 1);
  assert.deepEqual(updates, []);
  assert.equal(runtime.list().length, 63);

  const afterLaunch = new AbortController();
  const retry = await runtime.exec({
    cwd, cmd: node("setTimeout(() => {}, 30000)"), yield_time_ms: 0,
    signal: afterLaunch.signal, update: () => afterLaunch.abort(),
  });
  assert.equal(retry.cancelled, true);
  assert.ok(retry.session_id);
  assert.equal(runtime.list().length, 64);
});

test("quiet exec and terminal_io emit live heartbeats while zero-yield stays silent and PYTHONUNBUFFERED defaults to 1", async t => {
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());

  // Quiet exec emits initial + 500ms heartbeat updates without pinning a retained log.
  const execUpdates: TerminalOutput[] = [];
  const quiet = await runtime.exec({
    cwd,
    cmd: shell("Start-Sleep -Milliseconds 1250; 'HEARTBEAT_OK'", "sleep 1.25; printf 'HEARTBEAT_OK\\n'"),
    yield_time_ms: 5000,
    update: output => execUpdates.push(output),
  });
  assert.equal(quiet.exit_code, 0);
  assert.equal(quiet.output.trim(), "HEARTBEAT_OK");
  assert.equal(quiet.full_output_path, undefined, "short command heartbeats must not retain temporary logs");
  assert.ok(execUpdates.length >= 3, `expected initial + >=2 heartbeats, got ${execUpdates.length}: ${JSON.stringify(execUpdates.map(u => u.wall_time_seconds))}`);
  assert.ok(execUpdates.some(u => u.wall_time_seconds >= 0.4 && u.output === ""), JSON.stringify(execUpdates.map(u => ({ t: u.wall_time_seconds, out: u.output }))));

  // Quiet terminal_io emits initial + heartbeat updates; yield_time_ms=0 emits none.
  const bg = await runtime.exec({ cwd, cmd: shell("Start-Sleep -Seconds 20", "sleep 20"), yield_time_ms: 0 });
  assert.ok(bg.session_id);
  const zeroUpdates: TerminalOutput[] = [];
  const zeroPoll = await runtime.write({ session_id: bg.session_id, yield_time_ms: 0, update: u => zeroUpdates.push(u) });
  assert.equal(zeroPoll.session_id, bg.session_id);
  assert.equal(zeroUpdates.length, 0, "yield_time_ms=0 terminal_io must not emit live updates");

  const pollUpdates: TerminalOutput[] = [];
  const polled = await runtime.write({ session_id: bg.session_id, yield_time_ms: 1250, update: u => pollUpdates.push(u) });
  assert.equal(polled.session_id, bg.session_id);
  assert.ok(pollUpdates.length >= 3, `expected initial + >=2 terminal_io heartbeats, got ${pollUpdates.length}`);
  assert.ok(pollUpdates.some(u => u.wall_time_seconds >= 0.4), JSON.stringify(pollUpdates.map(u => u.wall_time_seconds)));
  await runtime.close(bg.session_id);

  // PYTHONUNBUFFERED defaults to "1" and respects an explicit empty override.
  // On Windows, POWERSHELL_TELEMETRY_OPTOUT also defaults to "1".
  const defaultEnv = await runtime.exec({
    cwd,
    cmd: shell("Write-Output \"PY=$($env:PYTHONUNBUFFERED) PS=$($env:POWERSHELL_TELEMETRY_OPTOUT)\"", "printf 'PY=%s\\n' \"$PYTHONUNBUFFERED\""),
  });
  assert.equal(defaultEnv.exit_code, 0);
  assert.equal(
    defaultEnv.output.trim(),
    windows
      ? `PY=${process.env.PYTHONUNBUFFERED ?? "1"} PS=${process.env.POWERSHELL_TELEMETRY_OPTOUT ?? "1"}`
      : `PY=${process.env.PYTHONUNBUFFERED ?? "1"}`,
  );

  const previous = process.env.PYTHONUNBUFFERED;
  process.env.PYTHONUNBUFFERED = "";
  const overriddenRuntime = new TerminalRuntime();
  try {
    const overridden = await overriddenRuntime.exec({
      cwd,
      cmd: shell("Write-Output \"PY=$($env:PYTHONUNBUFFERED)\"", "printf 'PY=%s\\n' \"$PYTHONUNBUFFERED\""),
    });
    assert.equal(overridden.exit_code, 0);
    assert.equal(overridden.output.trim(), "PY=");
  } finally {
    if (previous === undefined) delete process.env.PYTHONUNBUFFERED;
    else process.env.PYTHONUNBUFFERED = previous;
    await overriddenRuntime.dispose();
  }
});

test("terminal write lock waits respect monotonic yield_time_ms without stealing output or hanging", async () => {
  const runtime = new TerminalRuntime();
  try {
    // 1. Pure polls behind a long holder respect zero and bounded yield_time_ms and never steal output after timing out.
    const started = await start(runtime, node("console.log('READY');setTimeout(() => console.log('FINAL_DATA'), 600)"), false);
    const holder = runtime.write({ session_id: started.session_id, yield_time_ms: 2000 });
    await delay(40);
    const zeroAt = performance.now();
    const zeroPoll = await runtime.write({ session_id: started.session_id, yield_time_ms: 0 });
    assert.ok(performance.now() - zeroAt < 250, "zero-wait pure poll must not queue behind an active collector");
    assert.equal(zeroPoll.session_id, started.session_id);
    assert.equal(zeroPoll.output, "");
    assert.equal(zeroPoll.read_in_progress, true);

    const timedAt = performance.now();
    const timedPoll = await runtime.write({ session_id: started.session_id, yield_time_ms: 120 });
    const timedElapsed = performance.now() - timedAt;
    assert.ok(timedElapsed >= 90 && timedElapsed < 450, `bounded poll should yield near 120ms, got ${timedElapsed.toFixed(0)}ms`);
    assert.equal(timedPoll.session_id, started.session_id);
    assert.equal(timedPoll.output, "");
    assert.equal(timedPoll.read_in_progress, true);

    const finished = await holder;
    assert.equal(finished.exit_code, 0);
    assert.match(finished.output, /FINAL_DATA/, "timed-out lock waiters must not consume bytes after returning");

    // 2. Omitted and explicit input waits share the same deadline, including contention.
    const ttySession = await start(runtime, shell(
      "[Console]::WriteLine('READY'); for($i=0;$i -lt 2;$i++){ $line=[Console]::ReadLine(); if($line -eq 'HOLD'){ Start-Sleep -Milliseconds 900 }; [Console]::WriteLine(\"ECHO=$line\") }",
      "printf 'READY\\n'; for i in 0 1; do IFS= read -r line; if [[ $line == HOLD ]]; then sleep .9; fi; printf 'ECHO=%s\\n' \"$line\"; done",
    ), true);
    const firstWrite = runtime.write({ session_id: ttySession.session_id, chars: "HOLD\n", yield_time_ms: 1500 });
    await delay(50);
    const zeroWrite = performance.now();
    const busy = await runtime.write({ session_id: ttySession.session_id, chars: "DROPPED_ZERO\n", yield_time_ms: 0 });
    assert.equal(busy.input_sent, false);
    assert.equal(busy.read_in_progress, true);
    assert.ok(performance.now() - zeroWrite < 250);
    const secondAt = performance.now();
    const expired = await Promise.all([150, undefined, 250].map(yield_time_ms =>
      runtime.write({ session_id: ttySession.session_id, chars: "DROPPED_" + yield_time_ms + "\n", yield_time_ms })));
    assert.ok(performance.now() - secondAt < 650, "chars lock wait must respect the input deadline");
    for (const reply of expired) {
      assert.equal(reply.input_sent, false);
      assert.equal(reply.read_in_progress, true);
      assert.equal(reply.session_id, ttySession.session_id);
      assert.equal(reply.output, "");
    }
    const firstOut = await firstWrite;
    assert.equal(firstOut.input_sent, true);
    assert.match(firstOut.output, /ECHO=HOLD/);
    assert.doesNotMatch(firstOut.output, /DROPPED/);
    const followup = await runtime.write({ session_id: ttySession.session_id, chars: "SENT\n", yield_time_ms: 2000 });
    assert.equal(followup.input_sent, true);
    assert.equal(followup.exit_code, 0);
    assert.match(followup.output, /ECHO=SENT/);
    assert.doesNotMatch(followup.output, /DROPPED/, "timed-out chars write must never be sent later");

    // 3. waitReady aborts immediately when signal is aborted.
    await assert.rejects(runtime.waitReady(AbortSignal.abort(new Error("early-abort"))), /early-abort/);
  } finally {
    await runtime.dispose();
  }
});

test("exec acquires initial lock before update callback and write re-checks monotonic deadline after lock handoff", async t => {
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  await runtime.ready;

  // 1. R1-006 & R1-018: update() synchronously launching a long write() poll must not block zero-yield exec,
  //    and time spent in update() is deducted from exec's initial collect budget.
  {
    const session = { id: 901, cmd: "demo", cwd, tty: true, busy: false, pendingInputs: 0, pendingInterrupts: 0, lastUsed: performance.now(), exitCode: null, logPath: "", keepLog: false, decoder: new TextDecoder(), waiters: new Set<() => void>() };
    runtime.sessions.set(session.id, session as never);
    let releasePoll!: () => void;
    const pollGate = new Promise<void>(resolve => { releasePoll = resolve; });
    const collectOrder: number[] = [];
    let pollPromise!: Promise<TerminalOutput>;
    Object.assign(runtime, {
      async open() { return session; },
      async collect(_s: unknown, _started: number, yieldMs: number) {
        collectOrder.push(Math.round(yieldMs));
        if (yieldMs > 0) await pollGate;
        return { wall_time_seconds: 0, output: "", session_id: session.id, original_token_count: 0 };
      },
    });
    let zeroDone = false;
    const execPromise = runtime.exec({
      cmd: "demo", cwd, tty: true, yield_time_ms: 0,
      update: () => { pollPromise = runtime.write({ session_id: session.id, yield_time_ms: 1000 }); },
    }).then(() => { zeroDone = true; });
    await delay(50);
    assert.equal(zeroDone, true, "yield_time_ms=0 exec must settle without waiting behind a poll launched from update()");
    assert.equal(collectOrder[0], 0);
    releasePoll();
    await Promise.all([execPromise, pollPromise]);

    collectOrder.length = 0;
    await runtime.exec({
      cmd: "demo-budget", cwd, tty: true, yield_time_ms: 160,
      update: () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80); },
    });
    assert.ok(collectOrder[0]! <= 100, `update() wall time must be deducted from initial collect budget, got ${collectOrder[0]}ms`);
  }

  // 2. R1-007: lock handoff after an event-loop stall past lockDeadline must reject chars without writing and return expired pure polls without collecting.
  {
    const runtime2 = new TerminalRuntime();
    t.after(() => runtime2.dispose());
    await runtime2.ready;
    const session = { id: 902, cmd: "stalled", cwd, tty: true, busy: false, pendingInputs: 0, pendingInterrupts: 0, lastUsed: performance.now(), exitCode: null, logPath: "", keepLog: false, decoder: new TextDecoder(), waiters: new Set<() => void>() };
    let releaseLock!: () => void;
    const heldLock = new Promise<void>(resolve => { releaseLock = resolve; });
    const sentChars: string[] = [];
    let collectCount = 0;
    const locks = (runtime2 as unknown as { locks: Map<number, Promise<void>> }).locks;
    runtime2.sessions.set(session.id, session as never);
    locks.set(session.id, heldLock);
    Object.assign(runtime2, {
      async request(req: { op: string; chars?: string }) {
        if (req.op === "write" && req.chars) sentChars.push(req.chars);
        return true;
      },
      async collect() {
        collectCount++;
        return { wall_time_seconds: 0, output: "LEAKED", session_id: session.id, original_token_count: 1 };
      },
    });
    const pendingChars = runtime2.write({ session_id: session.id, chars: "x", yield_time_ms: 10 });
    const pendingPoll = runtime2.write({ session_id: session.id, yield_time_ms: 10 });
    // Stall past both 10ms deadlines and release the lock synchronously before setTimeout callbacks can run.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60);
    releaseLock();
    const expired = await pendingChars;
    assert.equal(expired.input_sent, false);
    assert.equal(expired.read_in_progress, true);
    const pollResult = await pendingPoll;
    assert.equal(pollResult.session_id, 902);
    assert.equal(pollResult.output, "");
    assert.equal(pollResult.read_in_progress, true);
    assert.deepEqual(sentChars, [], "expired chars write must not dispatch native write after lock handoff");
    assert.equal(collectCount, 0, "expired pure poll must not enter collect after lock handoff");
  }

  // 3. R2-007/R2-008/R2-022: write() deducts synchronous update() wall time from collectMs instead of passing stale pre-update budget.
  {
    const runtime3 = new TerminalRuntime();
    t.after(() => runtime3.dispose());
    await runtime3.ready;
    const session = { id: 903, cmd: "slow-update", cwd, tty: false, busy: false, pendingInputs: 0, pendingInterrupts: 0, lastUsed: performance.now(), exitCode: null, logPath: "", keepLog: false, decoder: new TextDecoder(), waiters: new Set<() => void>() };
    runtime3.sessions.set(session.id, session as never);
    let seenCollectMs = -1;
    Object.assign(runtime3, {
      async collect(_s: unknown, _started: number, yieldMs: number) {
        seenCollectMs = yieldMs;
        return { wall_time_seconds: 0, output: "", session_id: session.id, original_token_count: 0 };
      },
    });
    await runtime3.write({
      session_id: session.id,
      yield_time_ms: 40,
      update: () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 70); },
    });
    assert.equal(seenCollectMs, 0, `expected 0ms remaining after 70ms synchronous update on 40ms poll, got ${seenCollectMs}ms`);
  }

  // 4. R2-021: terminal_sessions close aborts without calling active.close() when signal aborts after waitReady resolves.
  {
    const tools = new Map<string, ToolDefinition>();
    const handlers = new Map<string, Function>();
    terminal({
      on: (name: string, fn: Function) => { handlers.set(name, fn); return () => {}; },
      registerTool: (d: ToolDefinition) => { tools.set(d.name, d); },
      registerCommand() {},
    } as unknown as ExtensionAPI);
    t.after(async () => { await handlers.get("session_shutdown")?.({ reason: "quit" }, { sessionManager: {} }); });
    const ctl = new AbortController();
    const reason = new Error("abort-after-ready");
    let closeCalls = 0;
    const waitMock = t.mock.method(TerminalRuntime.prototype, "waitReady", async () => {
      ctl.abort(reason);
    });
    const closeMock = t.mock.method(TerminalRuntime.prototype, "close", async () => {
      closeCalls++;
      return "termination_requested" as const;
    });
    try {
      await assert.rejects(
        tools.get("terminal_sessions")!.execute("r2-close", { action: "close", session_id: 42 }, ctl.signal, undefined, { cwd } as never),
        err => err === reason,
      );
      assert.equal(closeCalls, 0, "aborted terminal_sessions close must not invoke active.close()");
    } finally {
      waitMock.mock.restore();
      closeMock.mock.restore();
    }
  }
});

test("mid-poll native truncation restores pending OSC state on tail without hiding normal tail text", async t => {
  for (const [tailOsc, tailText, expected] of [
    ["\x1b]", "secret-title\x07TAIL", "TAIL"],
    ["\x1b]\x1b", "\\AFTER", "AFTER"],
    [null, "VISIBLE_TAIL", "VISIBLE_TAIL"],
  ] as const) {
    const runtime = new TerminalRuntime();
    t.after(() => runtime.dispose());
    await runtime.ready;
    let polled = false;
    Object.assign(runtime, {
      async request({ op }: { op: string }) {
        if (op === "spawn" || op === "close") return;
        assert.equal(op, "poll");
        if (polled) {
          return { head: "", tail: "", original_bytes: 0, omitted_bytes: 0, tail_osc: null, exit_code: 0, output_closed: true, log_available: false, failure: null };
        }
        polled = true;
        const head = Buffer.from(tailOsc ? "HEAD\x1b]0;hidden" : "HEAD\x1b]0;hidden\x07");
        const tail = Buffer.from(tailText);
        return {
          head: head.toString("base64"),
          tail: tail.toString("base64"),
          original_bytes: head.length + 1024 + tail.length,
          omitted_bytes: 1024,
          tail_osc: tailOsc,
          exit_code: 0,
          output_closed: true,
          log_available: false,
          failure: null,
        };
      },
    });
    const out = await runtime.exec({ cwd, cmd: "mock-osc-truncate" });
    assert.equal(out.exit_code, 0);
    assert.match(out.output, /^HEAD.*output truncated/s);
    assert.ok(out.output.endsWith(expected), `expected tail ${JSON.stringify(expected)}, got ${JSON.stringify(out.output)}`);
    assert.ok(!out.output.includes("secret-title"), out.output);
    assert.ok(!out.output.includes("hidden"), out.output);
  }
});

test("standalone BEL does not trip the default TTY quiet settle before a real prompt arrives", async t => {
  for (const max_output_tokens of [1024, 0]) {
    const runtime = new TerminalRuntime();
    t.after(() => runtime.dispose());
    const cmd = node(`
      process.stdin.setRawMode(true);
      process.stdout.write("\\x07");
      setTimeout(() => process.stdout.write("Ready> "), 260);
      process.stdin.once("data", () => { console.log("DONE"); process.stdin.pause(); });
    `);
    const started = performance.now();
    const job = await runtime.exec({ cmd, cwd, tty: true, max_output_tokens });
    const elapsed = performance.now() - started;
    assert.ok(job.session_id);
    assert.ok(elapsed >= 250, `BEL tripped quiet settle early at ${elapsed.toFixed(0)}ms`);
    assert.ok(elapsed < 4000, `prompt should still settle promptly, got ${elapsed.toFixed(0)}ms`);
    if (max_output_tokens > 0) assert.match(job.output, /Ready>/);
    else assert.equal(job.truncated, true);
    const done = await runtime.write({ session_id: job.session_id, chars: "x", yield_time_ms: 2500 });
    assert.equal(done.exit_code, 0);
    assert.match(done.output, /DONE/);
  }
});

test("dense TTY CR redraws after a large committed prefix do not starve cancellation", async t => {
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  await runtime.ready;
  const payload = Buffer.from("X".repeat(500_000) + "\n" + "\r50%".repeat(16_384));
  let polled = false;
  Object.assign(runtime, {
    async request({ op }: { op: string }) {
      if (op === "spawn" || op === "close") return;
      assert.equal(op, "poll");
      const first = !polled;
      polled = true;
      return {
        head: first ? payload.subarray(0, 524_288).toString("base64") : "",
        tail: first ? payload.subarray(524_288).toString("base64") : "",
        original_bytes: first ? payload.length : 0,
        omitted_bytes: 0,
        tail_osc: null,
        exit_code: null,
        output_closed: false,
        log_available: false,
        failure: null,
      };
    },
  });
  const ac = new AbortController();
  const started = performance.now();
  setTimeout(() => ac.abort(), 30);
  const res = await runtime.exec({ cwd, cmd: "dense-cr", tty: true, yield_time_ms: 2000, signal: ac.signal });
  const elapsed = performance.now() - started;
  assert.equal(res.cancelled, true);
  assert.ok(elapsed < 500, `dense CR redraws starved event-loop abort for ${elapsed.toFixed(0)}ms`);
});
