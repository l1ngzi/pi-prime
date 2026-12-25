import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { availableParallelism, homedir } from "node:os";
import { dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import betterTerminal from "../src/terminal/index.ts";
import { OutputBuffer, utf8FloorBoundary } from "../src/terminal/output.ts";
import { resolveBinaryPath, shellPath, TerminalRuntime, type TerminalOutput } from "../src/terminal/runtime.ts";
import { collectSuccessfulOutput, createTerminalWorkspace, delay, node, quote, shell, windows } from "./terminal-helpers.ts";

const { cwd, start, terminalTools } = await createTerminalWorkspace();

async function directShell(cmd: string, env = process.env) {
  const args = windows ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"] : ["--noprofile", "--norc", "-c"];
  const child = childProcess.spawn(shellPath(), [...args, cmd], { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const [[status], stdout, stderr] = await Promise.all([once(child, "close"), text(child.stdout), text(child.stderr)]);
  return { status, stdout, stderr };
}

async function runCases<T>(cases: readonly T[], check: (item: T) => Promise<void>) {
  // A case can run a pipe and a TTY at once, alongside the other test files.
  const batchSize = Math.max(1, Math.floor(availableParallelism() / 2));
  for (let i = 0; i < cases.length; i += batchSize) {
    await Promise.all(cases.slice(i, i + batchSize).map(check));
  }
}

test("a failed bridge rejects its current call and the next call starts a fresh bridge", async t => {
  const run = terminalTools(t);
  const spawns = t.mock.method(childProcess, "spawn");
  syncBuiltinESMExports();
  t.after(() => { spawns.mock.restore(); syncBuiltinESMExports(); });
  const schedule = globalThis.setTimeout;
  let expire!: () => void;
  const timer = t.mock.method(globalThis, "setTimeout", (fn: () => void, ms?: number) => {
    if (ms === 10_000) expire = fn;
    return schedule(fn, ms);
  });
  const list = () => run("terminal_sessions", {});
  const startup = list();
  expire();
  await assert.rejects(startup, /startup timed out/);
  timer.mock.restore();
  await list();
  const bridge = spawns.mock.calls.at(-1)!.result!;
  const gone = new Promise<void>(resolve => bridge.once("close", () => resolve()));
  const command = run("exec_command", { cmd: "exit 0" }, () => bridge.kill());
  await assert.rejects(command, /native process exited|EPIPE|ENOTCONN|stream|pipe/i);
  await gone;
  assert.deepEqual((await list()).structuredContent, { sessions: [] });
  assert.equal(spawns.mock.callCount(), 3);
});

test("exec_command and terminal_io reject lone surrogates while the live TTY keeps accepting input", async t => {
  const run = terminalTools(t);
  const cmd = shell("'READY'; $line = [Console]::ReadLine(); Write-Output ('ACK=' + $line)",
    "echo READY; IFS= read -r line; printf 'ACK=%s\\n' \"$line\"");
  const started = (await run("exec_command", { cmd, tty: true })).structuredContent as TerminalOutput;
  assert.match(started.output, /READY/);
  const session_id = started.session_id;
  assert.ok(session_id);
  await assert.rejects(run("exec_command", { cmd: "\uD800" }), /cmd.*unpaired UTF-16 surrogate/);
  await assert.rejects(run("exec_command", { cmd: "exit 0", workdir: "\uD800" }), /cwd.*unpaired UTF-16 surrogate/);
  await assert.rejects(run("terminal_io", { session_id, chars: "\uD800" }), /chars.*unpaired UTF-16 surrogate/);
  const response = (await run("terminal_io", { session_id, chars: "ok😀\0\n", yield_time_ms: 5000 })).structuredContent as TerminalOutput;
  assert.match(response.output, /ACK=ok😀/);
  assert.equal(response.exit_code, 0);
});

test("the native bridge reports malformed requests and keeps polling the same live session", () => {
  const input = [
    JSON.stringify({ id: 1, op: "spawn", session_id: 42, cmd: shell("Start-Sleep 30", "sleep 30"), cwd, tty: false }),
    '{"id":2,"op":"write","session_id":42,"chars":"\\ud800"}',
    "not JSON",
    '{"id":3,"op":"poll","session_id":42}',
    JSON.stringify({ id: 4, op: "中😀".repeat(20_000) }),
  ].join("\n");
  const bridge = spawnSync(resolveBinaryPath(), [shellPath(), cwd], { input, encoding: "utf8", timeout: 10000 });
  assert.equal(bridge.status, 0, bridge.stderr);
  const replies = bridge.stdout.trimEnd().split("\n").map(line => JSON.parse(line)).filter(reply => "id" in reply);
  assert.deepEqual(replies.map(reply => reply.id), [1, 2, 3, 4]);
  assert.equal(replies[0].result, null);
  assert.match(replies[1].error, /escape|surrogate/i);
  assert.equal(replies[2].result.exit_code, null);
  assert.ok(Array.from(replies[3].error).length <= 2048);
  assert.match(replies[3].error, /unknown variant.*\.\.\..*expected/s);
  assert.match(bridge.stderr, /Invalid terminal request/);
});

test("large exec_command scripts match direct shell exit codes on pipes and TTYs", async t => {
  const run = terminalTools(t);
  const missing = shell("Get-Item -LiteralPath './absent-script-fixture'", "false");
  const nativeFailure = shell("cmd.exe /d /c exit 7", "bash -c 'exit 7'");
  const cases: [string, number, string?][] = [
    ["exit 0", 0], ["exit 42", 42], [`${missing}; exit 0`, 0],
    [nativeFailure, windows ? 1 : 7], [nativeFailure + shell("; exit $LASTEXITCODE", "; exit $?"), 7],
    ["if (", windows ? 1 : 2], [shell("throw 'failure'", "exit 1"), 1],
    [missing, 1], [missing + shell("; 'recovered'", "; echo recovered"), 0, "recovered"],
    [`${nativeFailure} # trailing comment`, windows ? 1 : 7],
    [shell("@'\n中文 😀\n'@", "cat <<'TEXT'\n中文 😀\nTEXT"), 0, "中文 😀"],
  ];
  const padding = "#" + '"'.repeat(140 * 1024) + "\n";
  await runCases(cases, async ([cmd, expected, marker]) => {
    const direct = await directShell(cmd);
    assert.equal(direct.status, expected, cmd);
    await Promise.all([false, true].map(async tty => {
      const result = (await run("exec_command", { cmd: padding + cmd, tty, yield_time_ms: 10_000 })).structuredContent as TerminalOutput;
      assert.equal(result.exit_code, direct.status, `tty=${tty}, ${cmd}: ${result.output}`);
      if (marker) assert.ok(result.output.includes(marker), `tty=${tty}, ${cmd}: ${result.output}`);
    }));
  });
});

test("failed native spawns return a bounded error and leave the bridge usable", async t => {
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  await assert.rejects(runtime.exec({ cmd: "exit 0", cwd: join(cwd, "中😀".repeat(8000) + "TAIL"), tty: true }), (err: Error) => {
    assert.ok(Array.from(err.message).length <= 2048);
    assert.match(err.message, /^workdir is not a directory: .*\.\.\..*TAIL$/s);
    return true;
  });
  assert.equal((await runtime.exec({ cwd, cmd: "exit 0" })).exit_code, 0);
});

test("session scripts are removed on unpolled exit, close, and bridge cleanup while retained logs survive", async t => {
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  const gate = join(cwd, "let-script-exit");
  const prefix = "#" + "x".repeat(65_000) + "\n";
  const cmd = prefix + node(`const timer=setInterval(()=>{if(require("fs").existsSync(${JSON.stringify(gate)})) clearInterval(timer)},20);console.log("READY")`);
  const first = await start(runtime, cmd, false);
  assert.ok(first.full_output_path);
  const directory = dirname(first.full_output_path);
  const path = (id: number) => join(directory, `${id}.${windows ? "ps1" : "sh"}`);
  assert.equal(await readFile(path(first.session_id), "utf8"), cmd);
  await writeFile(gate, "");
  for (let i = 0; i < 100 && existsSync(path(first.session_id)); i++) await delay(25);
  assert.equal(existsSync(path(first.session_id)), false);
  const second = await start(runtime, prefix + node('console.log("READY"); setInterval(()=>{},1000)'), true);
  assert.ok(existsSync(path(second.session_id)));
  await runtime.close(second.session_id);
  assert.equal(existsSync(path(second.session_id)), false);
  for (const ext of ["ps1", "sh"]) await writeFile(join(directory, `42.${ext}`), "orphaned");
  await writeFile(join(directory, "spill-01234567-89ab-cdef-0123-456789abcdef.log"), "orphaned-spill");
  await writeFile(join(directory, "spill-keep.ps1"), "unrelated");
  await runtime.dispose();
  for (const ext of ["ps1", "sh"]) assert.equal(existsSync(join(directory, `42.${ext}`)), false);
  assert.equal(existsSync(join(directory, "spill-01234567-89ab-cdef-0123-456789abcdef.log")), false);
  assert.equal(existsSync(join(directory, "spill-keep.ps1")), true);
  assert.match(await readFile(first.full_output_path, "utf8"), /READY/);
  await rm(directory, { recursive: true });
});

test("exec_command resolves file-tool workdir spellings in the launched shell", async t => {
  const run = terminalTools(t);
  await mkdir(join(cwd, "@scope"));
  await mkdir(join(cwd, "scope"));
  const paths = [[".", cwd], ["@scope", join(cwd, "@scope")], ["~/.", homedir()]];
  if (windows && /^[a-z]:/i.test(cwd)) {
    const drivePath = "/" + cwd[0] + cwd.slice(2).replaceAll("\\", "/");
    paths.push([drivePath, cwd], ["/mnt" + drivePath, cwd]);
  }
  for (const [workdir, expected] of paths) {
    const result = (await run("exec_command", { cmd: shell("(Get-Location).Path", "pwd -P"), workdir })).structuredContent as TerminalOutput;
    assert.equal(result.exit_code, 0);
    assert.equal(realpathSync.native(result.output.trim()), realpathSync.native(expected));
  }
});

for (const missing of ["helper", "shell", "helper and shell"]) {
  test(`missing ${missing} preserves the built-in shell tools and warns once`, async t => {
    const { PI_PRIME_TERMINAL_BIN: binary, PATH: searchPath } = process.env;
    t.after(() => {
      if (binary === undefined) delete process.env.PI_PRIME_TERMINAL_BIN;
      else process.env.PI_PRIME_TERMINAL_BIN = binary;
      if (searchPath === undefined) delete process.env.PATH;
      else process.env.PATH = searchPath;
    });
    process.env.PI_PRIME_TERMINAL_BIN = missing.includes("helper") ? join(cwd, "absent") : process.execPath;
    if (missing.includes("shell")) process.env.PATH = "";
    let start!: Function;
    betterTerminal({
      registerTool: assert.fail, registerCommand: assert.fail,
      on(name: string, handler: Function) { assert.equal(name, "session_start"); start = handler; },
    } as unknown as ExtensionAPI);
    const warnings: string[] = [];
    const ctx = { hasUI: true, ui: { notify(message: string, level: string) { assert.equal(level, "warning"); warnings.push(message); } } };
    await start({}, ctx);
    await start({}, ctx);
    assert.equal(warnings.length, 1);
    if (missing.includes("helper")) assert.match(warnings[0], /PI_PRIME_TERMINAL_BIN/);
    if (missing.includes("shell")) assert.match(warnings[0], windows ? /PowerShell 7/ : /bash on PATH/);
    assert.ok(warnings[0].includes(fileURLToPath(new URL("../scripts/install-native.mjs", import.meta.url))));
  });
}

test("head/tail budgets keep UTF-8 and line boundaries and support zero output", () => {
  const output = new OutputBuffer(101);
  output.append(Buffer.from("HEAD 中文😀" + "数据😀".repeat(100) + " 中文😀TAIL"));
  // Both ends stop before a split code point. The marker counts too.
  assert.equal(output.retainedBytes, 96);
  assert.equal(Buffer.byteLength(output.text), output.retainedBytes);
  assert.equal(output.truncated, true);
  assert.match(output.text, /^HEAD.*output truncated.*TAIL$/s);
  assert.ok(!output.text.includes("�"));
  const silent = new OutputBuffer(0);
  silent.append(Buffer.from("discard"));
  assert.equal(silent.text, "");
  assert.equal(silent.retainedBytes, 0);
  const titled = new OutputBuffer(1000);
  titled.append(Buffer.from("\x1b]0;TITLE\x07VISIBLE\x1b]0;TITLE\x1b\\TEXT"));
  assert.equal(titled.text, "VISIBLETEXT");
  const spacing = new OutputBuffer(1000);
  spacing.append(Buffer.from("\x1b[2J\x1b[m\x1b[2;1H\r\n  indented\r\n\x1b[2;1Hnext\x1b[H"));
  assert.equal(spacing.text, "\n\n  indented\nnext");
  const lines = new OutputBuffer(160);
  lines.append(Buffer.from(Array.from({ length: 20 }, (_, i) => `line-${String(i).padStart(3, "0")} 中文\n`).join("")));
  assert.match(lines.text, /^line-000 中文\n/);
  assert.match(lines.text, /line-019 中文\n$/);
  for (const line of lines.text.trimEnd().split("\n")) assert.match(line, /^(line-\d{3} 中文|\.\.\. output truncated \.\.\.)$/);
  const multi = Buffer.from("🚀中a\n");
  assert.equal(utf8FloorBoundary(multi, 1), 0);
  assert.equal(utf8FloorBoundary(multi, 3), 0);
  assert.equal(utf8FloorBoundary(multi, 4), 4);
  assert.equal(utf8FloorBoundary(multi, 6), 4);
  assert.equal(utf8FloorBoundary(multi, 7), 7);
});

test("truncation keeps the visible ends of long lines next to blank lines", () => {
  const output = new OutputBuffer(64);
  output.append(Buffer.from(" \nHEAD" + "a".repeat(80) + "\nnormal\n" + "b".repeat(80) + "TAIL\n"));
  assert.match(output.text, /^ \nHEADa+\n\.\.\. output truncated \.\.\.\nb+TAIL\n$/);
});

test("CSI erase, positioning and repeat controls leave no final bytes in plain output", () => {
  for (const prefix of ["\x1b[", "\x9b"]) {
    for (const sequence of ["12X", "44X", "12d", "5@", "3b", "?25l", "2 q"]) {
      const output = new OutputBuffer(64);
      output.append(Buffer.from("before" + prefix + sequence + "Xafter"));
      assert.equal(output.text, "beforeXafter", sequence);
    }
  }
});

test("line redraws keep the latest update and preserve real newlines", () => {
  const output = new OutputBuffer(1000);
  output.append(Buffer.from("before\r\n\x1b[32mprogress 10%\x1b[0m\r"));
  assert.equal(output.text, "before\nprogress 10%");
  output.append(Buffer.from("\x1b[32mprogress 100%\x1b[0m\r"));
  assert.equal(output.text, "before\nprogress 100%");
  output.append(Buffer.from("done\r"));
  assert.equal(output.text, "before\ndone");
  output.append(Buffer.from("\n\n  after\r\n"));
  assert.equal(output.text, "before\ndone\n\n  after\n");
  const positioned = new OutputBuffer(1000);
  positioned.append(Buffer.from("\x1b[Hbefore\r\nprogress 10%\x1b[2;1Hprogress 100%\x1b[3;1Hnext\x1b[1Gdone\x1b[H"));
  assert.equal(positioned.text, "before\nprogress 100%\ndone");
});

test("CSI moves to column one overwrite the current line", () => {
  for (const move of ["\x1b[G", "\x1b[1G", "\x1b[01G", "\x1b[0G"]) {
    const output = new OutputBuffer(512);
    output.append(Buffer.from("before\nold" + move + "new"));
    assert.equal(output.text, "before\nnew", JSON.stringify(move));
  }
});

test("ConPTY horizontal cursor moves separate fields and preserve indented rows", () => {
  const output = new OutputBuffer(512);
  output.append(Buffer.from("\x1b[2J\x1b[1;9H12\x1b[6"));
  output.append(Buffer.from("C34\x1b[3;9H界\x1b[6C23\r\n"));
  assert.equal(output.text, "        12      34\n\n        界      23\n");
  output.append(Buffer.from("a\x1b[9999999999Cb"));
  assert.ok(output.text.length < 512);
});

test("ConPTY joins only verified right-edge replays at scroll, including wide cells", () => {
  for (const [cell, column] of [["D", 120], ["界", 119], ["😀", 119]] as const) {
    const prefix = "a".repeat(column - 1);
    const output = new OutputBuffer(2048, true);
    output.append(Buffer.from(prefix + cell + "\x1b[m\r\n\x1b[31m\x1b[29;"));
    output.append(Buffer.from(column + "H" + cell + cell + "rest\x1b[m\r\n"));
    assert.equal(output.text, prefix + cell + cell + "rest\n");
  }
  const output = new OutputBuffer(2048, true);
  output.append(Buffer.from("a".repeat(120) + "\x1b[30;120H\r\na\r\n"));
  assert.equal(output.text, "a".repeat(120) + "\na\n");
  const cleared = new OutputBuffer(2048, true);
  cleared.append(Buffer.from("a".repeat(118) + "  \x1b[30;119H\x1b[?25h\r\n"));
  assert.equal(cleared.text, "a".repeat(118) + "\n");
});

test("ConPTY removes end-of-line clearing and joins a soft wrap across separate polls", () => {
  const first = new OutputBuffer(2048, true);
  first.append(Buffer.from("a".repeat(114) + "      \x1b[30;115H\x1b[?25h"));
  assert.equal(first.text, "a".repeat(114));
  const second = new OutputBuffer(2048, true, first.text.slice(-2));
  second.append(Buffer.from("12345X"));
  const third = new OutputBuffer(2048, true, second.text.slice(-2));
  third.append(Buffer.from("\r\n\x1b[29;120HXYZ\r\n"));
  assert.equal(first.text + second.text + third.text, "a".repeat(114) + "12345XYZ\n");
  const realSpaces = new OutputBuffer(2048, true);
  realSpaces.append(Buffer.from("a".repeat(116) + "    \x1b[30;119Hmore"));
  assert.equal(realSpaces.text, "a".repeat(116) + "  more");
});

test("progress redraws fit the output budget before head/tail truncation", () => {
  const raw = Buffer.from(Array.from({ length: 2000 }, (_, i) =>
    `\rDownloading ${i + 1}/2000 [${Math.floor((i + 1) / 20)}%]`).join("") + "\nDONE\n");
  const expected = "Downloading 2000/2000 [100%]\nDONE\n";
  assert.ok(raw.length > 32_000);
  for (const budget of [32_000, Buffer.byteLength(expected)]) {
    const output = new OutputBuffer(budget);
    for (let i = 0; i < raw.length; i += 97) output.append(raw.subarray(i, i + 97));
    assert.equal(output.text, expected);
    assert.equal(output.truncated, false);
    assert.equal(output.retainedBytes, Buffer.byteLength(expected));
  }
});

test("a split CRLF preserves the line and a redraw respects VT row moves", () => {
  const output = new OutputBuffer(128);
  output.append(Buffer.from("first\r"));
  assert.equal(output.text, "first");
  output.append(Buffer.from("\nsecond\r"));
  assert.equal(output.text, "first\nsecond");
  output.append(Buffer.from("\x1b[2;"));
  output.append(Buffer.from("1Hthird\rupdated"));
  assert.equal(output.text, "first\nsecond\nupdated");
  output.append(Buffer.from("\rworking".repeat(2000) + "\rlatest"));
  assert.equal(output.text, "first\nsecond\nlatest");
  assert.equal(output.truncated, false);
});

test("UTF-8 redraws preserve a split C1 title sequence", () => {
  const output = new OutputBuffer(32);
  const raw = Buffer.from("\t20 °C\r".repeat(40) + "\t21 °C\r\u009dtitle\u009c");
  for (const byte of raw) output.append(Buffer.of(byte));
  assert.equal(output.text, "\t21 °C");
  assert.equal(output.truncated, false);
});

test("pipe and TTY commands use noninteractive pagers", async t => {
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  for (const tty of [false, true]) {
    const result = await runtime.exec({ cwd, tty, yield_time_ms: 10_000, cmd: node("console.log(process.env.PAGER, process.env.GIT_PAGER)") });
    assert.equal(result.exit_code, 0);
    assert.equal(result.output.trim(), "cat cat");
  }
});

test("Windows defaults PYTHONUTF8 to 1 and honors an explicit 0", { skip: !windows }, async t => {
  const previous = process.env.PYTHONUTF8;
  t.after(() => {
    if (previous === undefined) delete process.env.PYTHONUTF8;
    else process.env.PYTHONUTF8 = previous;
  });
  for (const value of [undefined, "0"]) {
    if (value === undefined) delete process.env.PYTHONUTF8;
    else process.env.PYTHONUTF8 = value;
    const runtime = new TerminalRuntime();
    t.after(() => runtime.dispose());
    const result = await runtime.exec({ cwd, cmd: "$env:PYTHONUTF8" });
    assert.equal(result.exit_code, 0);
    assert.equal(result.output.trim(), value ?? "1");
  }
});

test("PowerShell 7, Unicode/quoted cwd, stderr and exit codes", { skip: !windows }, async () => {
  const runtime = new TerminalRuntime();
  try {
    const output = await runtime.exec({ cwd, cmd: "$PSVersionTable.PSVersion.Major; $PWD.ProviderPath; '中文 😀'; [Console]::Error.WriteLine('STDERR'); exit 7" });
    assert.equal(output.exit_code, 7);
    assert.equal(output.session_id, undefined);
    assert.match(output.output, /7\n/);
    assert.ok(output.output.includes(cwd), output.output);
    assert.ok(output.output.includes("中文 😀"));
    assert.ok(output.output.includes("STDERR"));
    const failed = await runtime.exec({ cwd, cmd: "'first'\n'second'\nthrow 'source marker'" });
    assert.match(failed.output, /\n\s*3 \|\s*throw 'source marker'/);
    assert.doesNotMatch(failed.output, /\n\s*4 \|/);
  } finally { await runtime.dispose(); }
});

test("PowerShell source positions and UTF-8 defaults survive pipe and TTY execution", { skip: !windows }, async t => {
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  for (const tty of [false, true]) {
    const encoding = await runtime.exec({ cwd, tty, yield_time_ms: 10_000, cmd: '[Console]::OutputEncoding.CodePage; $OutputEncoding.CodePage; $PSStyle.OutputRendering; "中文 😀"; [Console]::Error.WriteLine("错误 😀")' });
    assert.match(encoding.output, /65001\n65001\nPlainText/);
    assert.match(encoding.output, /中文 😀/);
    assert.match(encoding.output, /错误 😀/);
    // Fix this fixture's diagnostic language without adding a line to its source.
    const result = await runtime.exec({ cwd, tty, yield_time_ms: 10_000, cmd: "[Threading.Thread]::CurrentThread.CurrentUICulture='en-US'; function f {\nthrow 'marker'\n}\ntry { f } catch { \"ROW=$($_.InvocationInfo.ScriptLineNumber)\"; $_.ScriptStackTrace }\n$ErrorView='NormalView'; throw 'normal marker'" });
    assert.equal(result.exit_code, 1, JSON.stringify(result));
    assert.match(result.output, /ROW=2/);
    assert.match(result.output, /at f, <No file>: line 2/);
    assert.match(result.output, /at <ScriptBlock>, <No file>: line 4/);
    assert.match(result.output, /At line:5 char:/);
  }
  // Streaming updates on an ordinary short command must not pin full_output_path or leak its log directory.
  const updates: TerminalOutput[] = [];
  const short = await runtime.exec({
    cwd,
    cmd: "'STREAM_CHUNK_ONE'; Start-Sleep -Milliseconds 150; 'STREAM_CHUNK_TWO'",
    update: output => updates.push(output),
  });
  assert.ok(updates.length >= 1);
  assert.equal(short.exit_code, 0);
  assert.equal(short.full_output_path, undefined);
});

test("a later failed poll preserves earlier output in the log without replaying it", { skip: !windows }, async t => {
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  const marker = "EARLIER_OUTPUT";
  const first = await start(runtime, `'${marker}'; Start-Sleep -Milliseconds 400; exit 1`, false, marker);
  const done = await runtime.write({ session_id: first.session_id });
  assert.equal(done.exit_code, 1);
  assert.equal(done.output.trim(), "");
  assert.match(await readFile(done.full_output_path!, "utf8"), /EARLIER_OUTPUT/);
  const hidden = await runtime.exec({ cwd, cmd: "'visible in the log'; exit 1", max_output_tokens: 0 });
  assert.equal(hidden.exit_code, 1);
  assert.equal(hidden.output, "");
  assert.match(await readFile(hidden.full_output_path!, "utf8"), /visible in the log/);
});

test("Windows pipe and TTY sessions stay UTF-8 even when the parent host console uses CP936", { skip: !windows }, async () => {
  const probeJs = `
    import { existsSync } from "node:fs";
    import { TerminalRuntime } from ${JSON.stringify(new URL("../src/terminal/runtime.ts", import.meta.url).href)};
    const rt = new TerminalRuntime();
    const dir = rt["outputDirectory"];
    const out = [];
    try {
      for (const tty of [false, true]) {
        const res = await rt.exec({ cwd: ${JSON.stringify(cwd)}, tty, yield_time_ms: 30_000, cmd: '[Console]::OutputEncoding.CodePage; "中文 😀"', update: () => {} });
        out.push({ tty, text: res.output.trim(), log: res.full_output_path, exit: res.exit_code });
      }
    } finally {
      await rt.dispose();
    }
    console.log(JSON.stringify({ out, dirRemoved: !existsSync(dir) }));
  `;
  const b64 = Buffer.from(probeJs, "utf8").toString("base64");
  const ps = `
    Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public static class WinCon { [DllImport("kernel32.dll")] public static extern bool AllocConsole(); [DllImport("kernel32.dll")] public static extern bool SetConsoleCP(uint cp); [DllImport("kernel32.dll")] public static extern bool SetConsoleOutputCP(uint cp); }'
    [WinCon]::AllocConsole() | Out-Null
    [WinCon]::SetConsoleCP(936) | Out-Null
    [WinCon]::SetConsoleOutputCP(936) | Out-Null
    & ${quote(process.execPath)} --import tsx -e "import('data:text/javascript;base64,${b64}')"
  `;
  const encoded = Buffer.from(ps, "utf16le").toString("base64");
  const child = spawnSync("pwsh.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
    cwd: dirname(fileURLToPath(import.meta.url)), windowsHide: true, encoding: "utf8", timeout: 90_000,
  });
  assert.equal(child.status, 0, child.stderr);
  const parsed = JSON.parse(child.stdout.trim()) as { out: { tty: boolean; text: string; log?: string; exit?: number }[]; dirRemoved: boolean };
  assert.equal(parsed.dirRemoved, true, "unretained terminal artifact directory must be removed on dispose");
  for (const item of parsed.out) {
    assert.equal(item.exit, 0);
    assert.equal(item.log, undefined);
    assert.match(item.text, /^65001\n中文 😀$/);
  }
  // Even when a console starts at OEMCP 936 or 437 (standard Chinese/English Windows), the native
  // UTF-8 shim switches both pipe and ConPTY consoles to 65001 so UTF-8 streams never mojibake.
  const runtime = new TerminalRuntime();
  try {
    const exe = resolveBinaryPath();
    for (const tty of [false, true]) {
      const recovered = await runtime.exec({
        cwd,
        tty,
        yield_time_ms: 30_000,
        cmd: `chcp.com 437 > $null; & ${quote(exe)} --conpty-utf8-exec pwsh.exe -NoLogo -NoProfile -Command '[Console]::InputEncoding.CodePage; [Console]::OutputEncoding.CodePage; "中文 😀"; node -e "fs.writeSync(1, Buffer.from(String.fromCodePoint(0x4e2d,0x6587,0x20,0x1f600,10)))"'`,
      });
      assert.equal(recovered.exit_code, 0);
      assert.match(recovered.output, /65001\n65001\n中文 😀\n中文 😀/);
    }
  } finally {
    await runtime.dispose();
  }
});

test("Windows Python TTY accepts non-BMP input with the terminal's default basic REPL", {
  skip: !windows || spawnSync("python", ["--version"]).status !== 0, timeout: 30_000,
}, async t => {
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  const begin = await runtime.exec({ cwd, cmd: "python -q", tty: true });
  assert.ok(begin.session_id);
  const initial = await runtime.write({
    session_id: begin.session_id, yield_time_ms: 0,
    chars: 's="a😀b𠀀c"; print("COUNT",len(s),[hex(ord(c)) for c in s]); exit()\n',
  });
  const output = await collectSuccessfulOutput(runtime, initial);
  assert.match(output, /COUNT 5/);
  assert.match(output, /0x1f600.*0x20000/);
});

test("PowerShell failures report the shell's output and exit status without re-execution", { skip: !windows }, async () => {
  const runtime = new TerminalRuntime();
  try {
    await Promise.all([false, true].map(async tty => {
      const invalidScriptMarker = join(cwd, `invalid-script-ran-${tty}.txt`);
      for (const cmd of [`[IO.File]::WriteAllText(${quote(invalidScriptMarker)}, 'ran');\nif (`, "Write-Output '未闭合"]) {
        // Some pwsh versions return only exit 1 for incomplete input. Forward whatever this shell emits.
        const [native, output] = await Promise.all([
          directShell(cmd, { ...process.env, NO_COLOR: "1", TERM: "dumb" }),
          runtime.exec({ cwd, cmd, tty, yield_time_ms: 10_000 }),
        ]);
        assert.equal(native.status, 1);
        assert.equal(output.exit_code, native.status);
        if (!(native.stderr + native.stdout).trim()) assert.equal(output.output.trim(), "");
        assert.equal(existsSync(invalidScriptMarker), false);
      }
      const cmd = "1 + * 2";
      const error = await runtime.exec({ cwd, cmd, tty, max_output_tokens: 1, yield_time_ms: 10_000 });
      assert.equal(error.exit_code, 1);
      assert.ok(error.truncated && error.full_output_path);
      const log = stripVTControlCharacters(await readFile(error.full_output_path, "utf8"));
      assert.match(log, /ParserError/);
      assert.ok(log.includes(cmd));
    }));
    const marker = join(cwd, "silent-failure.txt");
    const silent = await runtime.exec({ cwd, cmd: `[IO.File]::AppendAllText(${quote(marker)}, 'once'); exit 1` });
    assert.equal(silent.exit_code, 1);
    assert.equal(silent.output, "");
    assert.equal(await readFile(marker, "utf8"), "once");
    await runCases([
      ["Write-Error 'expected error'; 'continued'", 0],
      ["Write-Error 'expected error'; return", 1],
      ["$ErrorActionPreference='Stop'; Write-Error 'expected error'; 'MUST_NOT_RUN'", 1],
      ["cmd.exe /c exit 7", 1],
      ["cmd.exe /c exit 7; exit $LASTEXITCODE", 7],
      ["cmd.exe /c exit 7; $status = $LASTEXITCODE; cmd.exe /c exit 0; exit $status", 7],
      ["$ErrorActionPreference='Stop'; cmd.exe /c exit 7; 'continued'", 0],
      ["cmd.exe /c exit 7; 'continued'", 0],
      ["cmd.exe /c exit 7; Write-Error 'later PowerShell failure'", 1],
    ] as const, async ([cmd, exitCode]) => {
      const output = await runtime.exec({ cwd, cmd });
      assert.equal(output.exit_code, exitCode, cmd);
      assert.ok(!output.output.includes("MUST_NOT_RUN"), output.output);
    });
  } finally { await runtime.dispose(); }
});

test("Bash handles shell syntax, Unicode/quoted cwd, stderr and exit codes", { skip: windows }, async () => {
  const runtime = new TerminalRuntime();
  try {
    for (const tty of [false, true]) {
      const output = await runtime.exec({ cwd, tty, yield_time_ms: 10_000, cmd: "[[ -n $BASH_VERSION ]] || exit 99; printf '%s\\n' \"$PWD\" '中文 😀'; printf 'STDERR\\n' >&2; exit 7" });
      assert.equal(output.exit_code, 7);
      assert.equal(output.session_id, undefined);
      assert.ok(output.output.includes(cwd), output.output);
      assert.ok(output.output.includes("中文 😀"));
      assert.ok(output.output.includes("STDERR"));
      const invalid = await runtime.exec({ cwd, tty, yield_time_ms: 10_000, cmd: "if (" });
      assert.equal(invalid.exit_code, 2);
      assert.match(invalid.output, /syntax error/);
    }
    const marker = join(cwd, "bash-silent-failure.txt");
    const silent = await runtime.exec({ cwd, cmd: `printf once >> ${quote(marker)}; exit 1` });
    assert.equal(silent.exit_code, 1);
    assert.equal(silent.output, "");
    assert.equal(await readFile(marker, "utf8"), "once");
    for (const [cmd, exitCode, expected] of [
      ["false; printf continued", 0, "continued"],
      ["false && printf MUST_NOT_RUN", 1, ""],
      ["set -e; false; printf MUST_NOT_RUN", 1, ""],
      ["set -o pipefail; false | true", 1, ""],
      ["(exit 7) | (exit 2) | true", 0, ""],
      ["set -o pipefail; (exit 7) | (exit 2) | true", 2, ""],
      ["read -r value; printf 'STDIN=%s' \"$?\"", 0, "STDIN=1"],
    ] as const) {
      const output = await runtime.exec({ cwd, cmd });
      assert.equal(output.exit_code, exitCode, cmd);
      assert.equal(output.output, expected, cmd);
    }
  } finally { await runtime.dispose(); }
});

test("WSL ps gets a valid height while long command lines remain intact", { skip: !windows }, async t => {
  if (spawnSync("wsl.exe", ["--exec", "true"], { windowsHide: true, timeout: 5000 }).status !== 0) {
    t.skip("WSL distro unavailable");
    return;
  }
  const runtime = new TerminalRuntime();
  try {
    const output = await runtime.exec({ cwd, cmd: `wsl.exe --exec sh -c 'printf "ROWS=%s\\n" "$LINES"; ps -p $$ -o args=; :' ('x' * 200 + 'WSL_WIDTH_END')` });
    assert.equal(output.exit_code, 0, output.output);
    assert.match(output.output, /ROWS=30/);
    assert.doesNotMatch(output.output, /screen size is bogus/);
    assert.ok(output.output.includes("x".repeat(200) + "WSL_WIDTH_END"), output.output);
  } finally { await runtime.dispose(); }
});

test("Windows exec_command supports workdir paths longer than MAX_PATH (260 chars)", { skip: !windows }, async t => {
  let deep = join(cwd, "long-workdir");
  for (let i = 0; i < 8; i++) deep = join(deep, `seg_${i}_quote's_padding_0123456789`);
  assert.ok(deep.length > 270, `expected >270 chars, got ${deep.length}`);
  await mkdir(deep, { recursive: true });
  t.after(() => rm(join(cwd, "long-workdir"), { recursive: true, force: true }));
  const runtime = new TerminalRuntime();
  try {
    const cmd = [
      "using namespace System.IO",
      "$PWD.Path",
      "[Environment]::CurrentDirectory",
      "[File]::WriteAllText('probe.txt', 'ok')",
      "Test-Path -LiteralPath (Join-Path $PWD.Path 'probe.txt')",
    ].join("\n");
    const output = await runtime.exec({ cwd: deep, cmd, yield_time_ms: 10_000 });
    assert.equal(output.exit_code, 0, output.output);
    const lines = output.output.trim().split(/\r?\n/);
    assert.equal(lines[0]?.toLowerCase(), deep.toLowerCase());
    assert.equal(lines[1]?.toLowerCase(), deep.toLowerCase());
    assert.equal(lines[2], "True");
    assert.equal(await readFile(join(deep, "probe.txt"), "utf8"), "ok");
  } finally {
    await runtime.dispose();
  }
});

test("PowerShell read-only fast-path and fail-closed error fallbacks match direct shell", { skip: !windows }, async t => {
  const dir = join(cwd, "ps-syntax-parity");
  await mkdir(join(dir, "sub"), { recursive: true });
  await writeFile(join(dir, "a.ts"), "alpha");
  await writeFile(join(dir, "sub", "b.ts"), "beta");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  for (const cmd of [
    "Get-ChildItem -Recurse:$false -Name",
    "Get-ChildItem -File | Select-Object Parent, Name, LastWriteTime -First 5 | Format-Table -AutoSize",
    "Get-ChildItem -Attributes File",
    "Get-ChildItem -File | Measure-Object Length -Avg",
  ]) {
    const direct = await directShell(`Set-Location -LiteralPath ${quote(dir)}; ${cmd}`, {
      ...process.env,
      NO_COLOR: "1",
      TERM: "dumb",
    });
    const actual = await runtime.exec({ cwd: dir, cmd, yield_time_ms: 10_000 });
    assert.equal(actual.exit_code, direct.status, cmd);
    if (direct.status === 0) {
      assert.equal(actual.output, direct.stdout.replaceAll("\r\n", "\n"), cmd);
    }
  }
});
