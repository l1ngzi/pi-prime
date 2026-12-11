import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname } from "node:path";
import { test } from "node:test";
import ssh2 from "ssh2";
import { TerminalRuntime } from "../src/terminal/runtime.ts";
import { alive, createTerminalWorkspace, delay, node, quote, windows } from "./terminal-helpers.ts";

const { Server } = ssh2;
const { cwd, start } = await createTerminalWorkspace();

test("Windows normal exit preserves descendants; explicit close owns the full tree (pipe and TTY)", { skip: !windows }, async () => {
  for (const tty of [false, true]) for (const terminate of [false, true]) {
    const runtime = new TerminalRuntime();
    const nonce = `bt-test-${randomUUID()}`;
    let pid: number | undefined;
    try {
      const childCode = `/*${nonce}*/setTimeout(()=>{},20000)`;
      const cmd = node(`const{spawn}=require('node:child_process');const c=spawn(process.execPath,['-e',${JSON.stringify(childCode)}],{detached:true,stdio:'ignore',windowsHide:true});c.unref();console.log('CHILD='+c.pid+' READY');${terminate ? "setTimeout(()=>{},20000)" : ""}`);
      const output = terminate ? await start(runtime, cmd, tty) : await runtime.exec({ cmd, cwd, tty, yield_time_ms: 10_000 });
      pid = Number(output.output.match(/CHILD=(\d+)/)?.[1]);
      assert.ok(pid, output.output);
      assert.ok(alive(pid));
      if (terminate) {
        assert.ok(output.session_id);
        if (tty) await runtime.close(output.session_id);
        else {
          await assert.rejects(runtime.write({ session_id: output.session_id, chars: "unexpected\n" }), /stdin is closed/);
          const killed = await runtime.write({ session_id: output.session_id, chars: "\u0003", yield_time_ms: 2000 });
          assert.notEqual(killed.exit_code, 0);
        }
        for (let i = 0; i < 20 && alive(pid); i++) await delay(50);
        assert.equal(alive(pid), false);
      } else {
        assert.equal(output.exit_code, 0);
        assert.ok(alive(pid), "normal root exit must preserve detached descendants");
      }
    } finally {
      const disposing = performance.now();
      await runtime.dispose();
      assert.ok(performance.now() - disposing < 2000, "background descendants must not hold the bridge open");
      if (!terminate && pid) assert.ok(alive(pid), "helper shutdown must also preserve normally backgrounded descendants");
      // Pin the process handle and verify this test's unique command line before
      // cleanup; never kill an unrelated process after PID reuse.
      if (pid && alive(pid)) {
        const script = `$p=Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if($p){ $null=$p.Handle; $c=Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if($c.CommandLine.Contains(${quote(nonce)})){ $p.Kill(); $p.WaitForExit(2000) } }`;
        const cleaned = spawnSync("pwsh.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true });
        assert.equal(cleaned.status, 0, cleaned.stderr.toString());
      }
    }
  }
});

test("Windows non-TTY job denies CREATE_BREAKAWAY_FROM_JOB while live", { skip: !windows }, async () => {
  const runtime = new TerminalRuntime();
  try {
    const cmd = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class BreakawayProbe {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFO { public int cb; public string r1, r2, r3; public int x, y, xs, ys, xc, yc, fa, fl; public short sw, r4; public IntPtr r5, si, so, se; }
  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION { public IntPtr hP, hT; public int pid, tid; }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CreateProcessW(string app, string cmd, IntPtr pa, IntPtr ta, bool inh, uint flags, IntPtr env, string dir, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll")] public static extern bool TerminateProcess(IntPtr h, uint code);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
  public static int TryBreakaway() {
    var si = new STARTUPINFO { cb = Marshal.SizeOf<STARTUPINFO>() };
    PROCESS_INFORMATION pi;
    bool ok = CreateProcessW(null, "cmd.exe /c exit 0", IntPtr.Zero, IntPtr.Zero, false, 0x01000000u, IntPtr.Zero, null, ref si, out pi);
    if (!ok) return Marshal.GetLastWin32Error();
    TerminateProcess(pi.hP, 1); CloseHandle(pi.hP); CloseHandle(pi.hT);
    return 0;
  }
}
"@
[BreakawayProbe]::TryBreakaway()
`;
    const output = await runtime.exec({ cwd, cmd, tty: false, yield_time_ms: 15_000 });
    assert.equal(output.exit_code, 0, output.output);
    // ERROR_ACCESS_DENIED (5): kernel refuses CREATE_BREAKAWAY_FROM_JOB because JOB_OBJECT_LIMIT_BREAKAWAY_OK is not set while live.
    assert.equal(output.output.trim(), "5", `expected ERROR_ACCESS_DENIED (5), got: ${output.output}`);
  } finally {
    await runtime.dispose();
  }
});

test("Linux Ctrl+C, close and shutdown stop the live process group (pipe and TTY)", { skip: process.platform !== "linux" }, async () => {
  for (const tty of [false, true]) for (const action of ["interrupt", "close", "dispose"] as const) {
    const runtime = new TerminalRuntime();
    const nonce = `bt-test-${randomUUID()}`;
    const pids: number[] = [];
    try {
      const leaf = `/*${nonce}*/setTimeout(()=>{},20000)`;
      const child = `const{spawn}=require('node:child_process');const c=spawn(process.execPath,['-e',${JSON.stringify(leaf)}],{stdio:'ignore'});console.log('GRANDCHILD='+c.pid);console.log('CHILD='+process.pid+' READY');setTimeout(()=>{},20000)`;
      const cmd = node(`const{spawn}=require('node:child_process');spawn(process.execPath,['-e',${JSON.stringify(child)}],{stdio:'inherit'});console.log('ROOT='+process.pid);setTimeout(()=>{},20000)`);
      const output = await start(runtime, cmd, tty);
      for (const name of ["ROOT", "CHILD", "GRANDCHILD"]) {
        const pid = Number(output.output.match(new RegExp(`(?:^|\\n)${name}=(\\d+)`))?.[1]);
        assert.ok(pid && alive(pid), `${tty}/${action}: ${output.output}`);
        pids.push(pid);
      }
      if (action === "interrupt") {
        const killed = await runtime.write({ session_id: output.session_id, chars: "\u0003", yield_time_ms: 2000 });
        assert.ok(killed.exit_code !== undefined && killed.exit_code !== 0, JSON.stringify(killed));
        assert.equal(killed.interrupt_sent, true);
        assert.equal(killed.termination_reason, tty ? undefined : "ctrl_c");
      } else if (action === "close") await runtime.close(output.session_id);
      else await runtime.dispose();
      for (let i = 0; i < 40 && pids.some(alive); i++) await delay(50);
      assert.ok(pids.every(pid => !alive(pid)), `${tty}/${action}: surviving PIDs ${pids.filter(alive)}`);
    } finally {
      await runtime.dispose();
      for (const pid of pids) {
        if (alive(pid) && readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(nonce)) process.kill(pid, "SIGKILL");
      }
    }
  }
});

test("Linux close and shutdown stop an interactive bash foreground job in its own process group", { skip: process.platform !== "linux" }, async () => {
  for (const action of ["close", "dispose"] as const) {
    const runtime = new TerminalRuntime();
    const nonce = `bt-test-${randomUUID()}`;
    let root = 0;
    let foreground = 0;
    try {
      const initial = await start(runtime, "export PS1='INTERACTIVE_READY> '; exec bash --noprofile --norc -i", true, "INTERACTIVE_READY>");
      // Ignore the hangup from losing the shell: explicit cleanup must reach the
      // foreground process group, rather than merely closing the parent shell.
      const job = node(`/*${nonce}*/process.on('SIGHUP',()=>{});console.log('FOREGROUND='+process.pid+' READY');setTimeout(()=>{},20000)`);
      const controller = new AbortController();
      const output = await runtime.write({
        session_id: initial.session_id,
        chars: `printf 'ROOT=%s\\n' $$; ${job}\n`,
        yield_time_ms: 5000,
        signal: controller.signal,
        update: output => { if (/(?:^|\n)FOREGROUND=\d+ READY/.test(output.output)) controller.abort(); },
      });
      root = Number(output.output.match(/(?:^|\n)ROOT=(\d+)/)?.[1]);
      foreground = Number(output.output.match(/(?:^|\n)FOREGROUND=(\d+) READY/)?.[1]);
      assert.ok(root && foreground && alive(root) && alive(foreground), output.output);
      const group = (pid: number) => Number(readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^\d+ \(.*\) /s, "").split(" ")[2]);
      assert.notEqual(group(root), group(foreground), "interactive bash must put the foreground job in a separate process group");
      if (action === "close") await runtime.close(initial.session_id);
      else await runtime.dispose();
      for (let i = 0; i < 40 && (alive(root) || alive(foreground)); i++) await delay(50);
      assert.equal(alive(root), false, `${action}: interactive bash survived`);
      assert.equal(alive(foreground), false, `${action}: foreground job survived`);
    } finally {
      await runtime.dispose();
      if (foreground && alive(foreground) && readFileSync(`/proc/${foreground}/cmdline`, "utf8").includes(nonce)) process.kill(foreground, "SIGKILL");
    }
  }
});

test("Linux bridge releases its readers while a detached descendant still holds stdout", { skip: process.platform !== "linux" }, async () => {
  for (const tty of [false, true]) {
    const runtime = new TerminalRuntime();
    const nonce = `bt-test-${randomUUID()}`;
    let pid = 0;
    try {
      const child = `/*${nonce}*/setTimeout(()=>{},20000)`;
      const cmd = node(`const{spawn}=require('node:child_process');const c=spawn(process.execPath,['-e',${JSON.stringify(child)}],{detached:true,stdio:['ignore','inherit','ignore']});c.unref();console.log('CHILD='+c.pid)`);
      const output = await runtime.exec({ cmd, cwd, tty, yield_time_ms: 10_000 });
      assert.equal(output.exit_code, 0);
      pid = Number(output.output.match(/CHILD=(\d+)/)?.[1]);
      assert.ok(pid && alive(pid), output.output);
      const disposing = performance.now();
      await runtime.dispose();
      assert.ok(performance.now() - disposing < 2000, "background descendants must not hold the bridge open");
      assert.ok(alive(pid), "helper shutdown preserves intentionally detached work");
    } finally {
      await runtime.dispose();
      if (pid && alive(pid) && readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(nonce)) process.kill(pid, "SIGKILL");
    }
  }
});

test("real Windows SSH client: password, persistent PTY, Ctrl+C and incremental output", { skip: !windows }, async () => {
  const hostKey = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "pkcs1", format: "pem" } }).privateKey;
  const connections = new Set<import("ssh2").Connection>();
  const server = new Server({ hostKeys: [hostKey] }, client => {
    connections.add(client);
    client.on("error", () => {});
    client.on("close", () => connections.delete(client));
    client.on("authentication", ctx => {
      if (ctx.method === "password" && ctx.username === "bt" && ctx.password === "bt-test-password") ctx.accept();
      else ctx.reject(["password"]);
    });
    client.on("ready", () => client.on("session", accept => {
      const session = accept();
      session.on("pty", accept => accept?.());
      session.on("shell", accept => {
        const stream = accept();
        let line = "";
        stream.write("\r\nREMOTE_READY> ");
        stream.on("data", (bytes: Buffer) => {
          for (const char of bytes.toString("utf8")) {
            if (char === "\u0003") {
              line = "";
              stream.write("\r\nINTERRUPTED> ");
            } else if (char === "\r" || char === "\n") {
              if (!line) continue;
              if (line === "exit") {
                stream.exit(0);
                stream.end();
              } else {
                stream.write(`\r\nREMOTE_OUT=${line}\r\nREMOTE> `);
              }
              line = "";
            } else {
              line += char;
            }
          }
        });
      });
    }));
  });
  const runtime = new TerminalRuntime();
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const cmd = `ssh.exe -F NUL -o UserKnownHostsFile=NUL -o StrictHostKeyChecking=no -o PubkeyAuthentication=no -o PreferredAuthentications=password -o NumberOfPasswordPrompts=1 -o ConnectTimeout=4 -tt -p ${address.port} bt@127.0.0.1`;
    const initial = await start(runtime, cmd, true, "password:");
    const login = await runtime.write({ session_id: initial.session_id, chars: "bt-test-password\n", yield_time_ms: 2000 });
    assert.ok(login.output.includes("REMOTE_READY"), login.output);
    assert.ok(!login.output.includes("bt-test-password"));
    let firstVisible!: () => void;
    const visible = new Promise<void>(resolve => { firstVisible = resolve; });
    const collecting = runtime.write({ session_id: initial.session_id, chars: "first\n", yield_time_ms: 5000,
      update: output => { if (output.output.includes("REMOTE_OUT=first")) firstVisible(); },
    });
    await Promise.race([visible, collecting.then(() => { throw new Error("SSH response was not streamed"); })]);
    const interrupting = performance.now();
    const [first, interrupt] = await Promise.all([collecting, runtime.write({ session_id: initial.session_id, chars: "\u0003", yield_time_ms: 500 })]);
    assert.ok(performance.now() - interrupting < 1500, "TTY Ctrl+C must yield a command-response collector, not just pure polls");
    assert.ok(first.output.includes("REMOTE_OUT=first"), first.output);
    assert.ok(!first.output.includes("REMOTE_READY") && !first.output.includes("INTERRUPTED"));
    assert.ok(interrupt.output.includes("INTERRUPTED"), interrupt.output);
    assert.equal(interrupt.session_id, initial.session_id);
    assert.equal(interrupt.interrupt_sent, true);
    const second = await runtime.write({ session_id: initial.session_id, chars: "second\n", yield_time_ms: 500 });
    assert.ok(second.output.includes("REMOTE_OUT=second"));
    assert.ok(!second.output.includes("REMOTE_OUT=first"));
    const done = await runtime.write({ session_id: initial.session_id, chars: "exit\n", yield_time_ms: 2000 });
    assert.equal(done.exit_code, 0, done.output);
    assert.equal(interrupt.termination_reason, undefined);
    assert.equal(done.termination_reason, undefined);
    assert.equal(done.interrupt_sent, undefined);
  } finally {
    await runtime.dispose();
    for (const connection of connections) connection.end();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("default terminal output budget retains 24KB cleanly and truncates 40KB with a log", async () => {
  const runtime = new TerminalRuntime();
  let logPath: string | undefined;
  try {
    const withinBudget = await runtime.exec({ cwd, cmd: node("process.stdout.write('START_' + 'a'.repeat(24000) + '_END')") });
    assert.equal(withinBudget.exit_code, 0);
    assert.equal(withinBudget.truncated, undefined);
    assert.match(withinBudget.output, /^START_a+_END$/);

    const overBudget = await runtime.exec({ cwd, cmd: node("process.stdout.write('HEAD_' + 'b'.repeat(40000) + '_TAIL')") });
    assert.equal(overBudget.exit_code, 0);
    assert.equal(overBudget.truncated, true);
    assert.match(overBudget.output, /^HEAD_.*output truncated.*_TAIL$/s);
    logPath = overBudget.full_output_path;
    assert.ok(logPath);
  } finally {
    await runtime.dispose();
    if (logPath) await rm(dirname(logPath), { recursive: true, force: true });
  }
});
