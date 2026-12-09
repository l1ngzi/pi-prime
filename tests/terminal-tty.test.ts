import assert from "node:assert/strict";
import crypto, { randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import terminal from "../src/terminal/index.ts";
import { TerminalRuntime, type TerminalOutput } from "../src/terminal/runtime.ts";
import { createTerminalWorkspace, delay, node, shell, windows } from "./terminal-helpers.ts";

const { cwd, start, terminalTools } = await createTerminalWorkspace();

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
    await assert.rejects(runtime.write({ session_id: initial.session_id, chars: "more\n" }), /exited with code 0/);
    const spacing = await runtime.exec({ cwd, tty: true, yield_time_ms: 10_000, cmd: shell('[Console]::Write("`n`n  indented`n")', "printf '\\n\\n  indented\\n'") });
    assert.equal(spacing.output, "\n\n  indented\n");
  } finally { await runtime.dispose(); }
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
  const write = await run("write_stdin", { session_id, chars, yield_time_ms: 0 });
  let pending = (write.structuredContent as TerminalOutput).stdin_pending_bytes;
  assert.ok(pending && pending <= size);
  assert.ok(write.content.some(part => part.type === "text" && part.text.includes(`${pending} stdin bytes pending`)));
  assert.equal(((await run("exec_command", { cmd: "exit 42" })).structuredContent as TerminalOutput).exit_code, 42);
  await writeFile(gate, "");
  let output = "";
  const deadline = performance.now() + 20_000;
  while (pending || !output.includes("READ=")) {
    assert.ok(performance.now() < deadline, "the reader did not receive the queued input");
    const poll = (await run("write_stdin", { session_id, yield_time_ms: 200 })).structuredContent as TerminalOutput;
    assert.equal(poll.session_id, session_id);
    assert.ok((poll.stdin_pending_bytes ?? 0) <= (pending ?? 0));
    pending = poll.stdin_pending_bytes;
    output += poll.output;
  }
  assert.ok(output.includes(`READ=${size} ${digest}`), output);
  const end = (await run("write_stdin", { session_id, chars: "!", yield_time_ms: 5000 })).structuredContent as TerminalOutput;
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
    const spawning = performance.now();
    const pending = await runtime.exec({ cwd, cmd: shell("Start-Sleep -Seconds 20", "sleep 20"), yield_time_ms: 0 });
    assert.ok(pending.session_id);
    assert.ok(performance.now() - spawning < 500, "explicit zero exec must not wait for command completion");
    await runtime.close(pending.session_id);
    t.diagnostic(`TTY prompt ${startup.toFixed(0)} ms; input response ${input.toFixed(0)} ms`);
  } finally { await runtime.dispose(); }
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
    await assert.rejects(runtime.write({ session_id: terminal.session_id, chars: "\\u0003" }), /exited/);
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

test("Ctrl+C after exit collects unread output without claiming an interrupt", async () => {
  const runtime = new TerminalRuntime();
  try {
    for (const tty of [false, true]) {
      // Release the command after obtaining its ID; yield_time_ms=0 can still return a fast exit.
      const release = join(cwd, randomUUID());
      const cmd = node(`const fs=require('node:fs');setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})){console.log('DONE');process.exit(7)}},10)`)
        + (windows ? "; exit $LASTEXITCODE" : "");
      const initial = await runtime.exec({ cwd, tty, cmd, yield_time_ms: 0 });
      const session_id = initial.session_id;
      assert.ok(session_id);
      await writeFile(release, "");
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

test("quiet exec and write_stdin emit live heartbeats while zero-yield stays silent and PYTHONUNBUFFERED defaults to 1", async t => {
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

  // Quiet write_stdin emits initial + heartbeat updates; yield_time_ms=0 emits none.
  const bg = await runtime.exec({ cwd, cmd: shell("Start-Sleep -Seconds 20", "sleep 20"), yield_time_ms: 0 });
  assert.ok(bg.session_id);
  const zeroUpdates: TerminalOutput[] = [];
  const zeroPoll = await runtime.write({ session_id: bg.session_id, yield_time_ms: 0, update: u => zeroUpdates.push(u) });
  assert.equal(zeroPoll.session_id, bg.session_id);
  assert.equal(zeroUpdates.length, 0, "yield_time_ms=0 write_stdin must not emit live updates");

  const pollUpdates: TerminalOutput[] = [];
  const polled = await runtime.write({ session_id: bg.session_id, yield_time_ms: 1250, update: u => pollUpdates.push(u) });
  assert.equal(polled.session_id, bg.session_id);
  assert.ok(pollUpdates.length >= 3, `expected initial + >=2 write_stdin heartbeats, got ${pollUpdates.length}`);
  assert.ok(pollUpdates.some(u => u.wall_time_seconds >= 0.4), JSON.stringify(pollUpdates.map(u => u.wall_time_seconds)));
  await runtime.close(bg.session_id);

  // PYTHONUNBUFFERED defaults to "1" and respects an explicit empty override.
  const defaultEnv = await runtime.exec({
    cwd,
    cmd: shell("Write-Output \"PY=$($env:PYTHONUNBUFFERED)\"", "printf 'PY=%s\\n' \"$PYTHONUNBUFFERED\""),
  });
  assert.equal(defaultEnv.exit_code, 0);
  assert.equal(defaultEnv.output.trim(), `PY=${process.env.PYTHONUNBUFFERED ?? "1"}`);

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

    const timedAt = performance.now();
    const timedPoll = await runtime.write({ session_id: started.session_id, yield_time_ms: 120 });
    const timedElapsed = performance.now() - timedAt;
    assert.ok(timedElapsed >= 90 && timedElapsed < 450, `bounded poll should yield near 120ms, got ${timedElapsed.toFixed(0)}ms`);
    assert.equal(timedPoll.session_id, started.session_id);
    assert.equal(timedPoll.output, "");

    const finished = await holder;
    assert.equal(finished.exit_code, 0);
    assert.match(finished.output, /FINAL_DATA/, "timed-out lock waiters must not consume bytes after returning");

    // 2. A chars write with explicit yield_time_ms behind a long chars holder times out cleanly without sending input.
    const ttySession = await start(runtime, shell(
      "[Console]::WriteLine('READY'); for($i=0;$i -lt 2;$i++){ $line=[Console]::ReadLine(); if($line -eq 'HOLD'){ Start-Sleep -Milliseconds 900 }; [Console]::WriteLine(\"ECHO=$line\") }",
      "printf 'READY\\n'; for i in 0 1; do IFS= read -r line; if [[ $line == HOLD ]]; then sleep .9; fi; printf 'ECHO=%s\\n' \"$line\"; done",
    ), true);
    const firstWrite = runtime.write({ session_id: ttySession.session_id, chars: "HOLD\n", yield_time_ms: 1500 });
    await delay(50);
    const secondAt = performance.now();
    await assert.rejects(
      runtime.write({ session_id: ttySession.session_id, chars: "DROPPED\n", yield_time_ms: 150 }),
      /Timed out waiting for terminal session \d+; no input was sent\./,
    );
    assert.ok(performance.now() - secondAt < 500, "chars lock wait must respect explicit yield_time_ms");
    const firstOut = await firstWrite;
    assert.match(firstOut.output, /ECHO=HOLD/);
    assert.doesNotMatch(firstOut.output, /DROPPED/);
    const followup = await runtime.write({ session_id: ttySession.session_id, chars: "SENT\n", yield_time_ms: 2000 });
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
    await assert.rejects(pendingChars, /Timed out waiting for terminal session 902; no input was sent\./);
    const pollResult = await pendingPoll;
    assert.equal(pollResult.session_id, 902);
    assert.equal(pollResult.output, "");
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
