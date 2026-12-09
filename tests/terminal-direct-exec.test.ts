import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmod, copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { planDirectExec } from "../src/terminal/direct-exec.ts";
import { resolveBinaryPath, shellPath, TerminalRuntime } from "../src/terminal/runtime.ts";
import { createTerminalWorkspace, delay, node, quote, shell, windows } from "./terminal-helpers.ts";

const { cwd, start } = await createTerminalWorkspace();

async function directShell(cmd: string, workdir = cwd, env = process.env) {
  const args = windows
    ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]
    : ["--noprofile", "--norc", "-c"];
  const childEnv: NodeJS.ProcessEnv = { ...env, TERM: "dumb", NO_COLOR: "1", PAGER: "cat", GIT_PAGER: "cat" };
  if (!windows) delete childEnv.BASH_ENV;
  const child = spawn(shellPath(), [...args, cmd], {
    cwd: workdir,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const [[status], stdout, stderr] = await Promise.all([
    once(child, "close"),
    text(child.stdout),
    text(child.stderr),
  ]);
  return { status, stdout, stderr };
}

function parentProbeScript(): string {
  if (windows) {
    return `const { execFileSync } = require("node:child_process"); const out = execFileSync("tasklist.exe", ["/FI", "PID eq " + process.ppid, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true }); console.log(JSON.stringify({ parent: out.trim().toLowerCase(), shlvl: process.env.SHLVL ?? null }));`;
  }
  // On Linux, /proc/<ppid>/exe avoids ps -o comm= 15-char truncation; on macOS, ps -o args= keeps the full path.
  // When SHLVL is unset in the bridge env, bash ALWAYS defines SHLVL ("0" on exec-optimized -c, "1" otherwise),
  // whereas direct-exec leaves SHLVL unset (null).
  return `const fs = require("node:fs"); const { execFileSync } = require("node:child_process"); let parent = ""; try { parent = fs.readlinkSync("/proc/" + process.ppid + "/exe"); } catch { parent = execFileSync("ps", ["-p", String(process.ppid), "-o", "args="], { encoding: "utf8" }).trim(); } console.log(JSON.stringify({ parent: parent.toLowerCase(), shlvl: process.env.SHLVL ?? null }));`;
}

test("planDirectExec Windows: accepts valid external commands and transparent wrappers", () => {
  const base = "Q:\\repo";

  assert.deepEqual(planDirectExec("git status -sb", base, "win32", {}), {
    program: "git",
    args: ["status", "-sb"],
    cwd: base,
    locations: [],
    normalize_exit_code: true,
  });

  assert.deepEqual(
    planDirectExec("cd src; Set-Location -LiteralPath 'a b' && cargo test --locked -- --nocapture; exit $LASTEXITCODE", base, "win32", {}),
    {
      program: "cargo",
      args: ["test", "--locked", "--", "--nocapture"],
      cwd: "Q:\\repo\\src\\a b",
      locations: ["Q:\\repo\\src", "Q:\\repo\\src\\a b"],
    },
  );

  // Leading `..` cd targets remain supported without collapsing mid-path segments.
  assert.deepEqual(planDirectExec("cd ../sibling; git status", "Q:\\repo\\sub", "win32", {}), {
    program: "git",
    args: ["status"],
    cwd: "Q:\\repo\\sibling",
    locations: ["Q:\\repo\\sibling"],
    normalize_exit_code: true,
  });

  const envPlan = planDirectExec("$env:foo='1'; $env:FOO = \"2\"; $env:BAR=42; $env:ZERO=0; $env:DEL = $null; $env:__proto__='proto_val'; node -e 'console.log(\"$ok\")' 2> $null", base, "win32", {});
  assert.ok(envPlan);
  assert.equal(envPlan.program, "node");
  assert.deepEqual(envPlan.args, ["-e", 'console.log("$ok")']);
  assert.equal(envPlan.discard_stderr, true);
  assert.equal(envPlan.normalize_exit_code, true);
  assert.equal(Object.getPrototypeOf(envPlan.env), null);
  assert.equal(envPlan.env?.FOO, "2");
  assert.equal(envPlan.env?.BAR, "42");
  assert.equal(envPlan.env?.ZERO, "0");
  assert.equal(envPlan.env?.DEL, null);
  assert.equal(envPlan.env?.__proto__, "proto_val");
  assert.ok(JSON.stringify(envPlan.env).includes('"__proto__":"proto_val"'));

  assert.deepEqual(
    planDirectExec(`& 'C:\\Program Files\\Git\\cmd\\git.exe' log -n 5 --format="%h %s" -m'a''b' a="x""y" HEAD~1 a@b foo,bar a[0] *.ts`, base, "win32", {}),
    {
      program: "C:\\Program Files\\Git\\cmd\\git.exe",
      args: ["log", "-n", "5", "--format=%h %s", "-ma'b", 'a=x"y', "HEAD~1", "a@b", "foo,bar", "a[0]", "*.ts"],
      cwd: base,
      locations: [],
      normalize_exit_code: true,
    },
  );

  // Hyphenated external tools whose prefix is not an approved PowerShell verb still fast-path.
  for (const prog of ["ssh-keygen", "cargo-clippy", "git-lfs", "docker-compose", "clang-format", "rust-analyzer"]) {
    assert.equal(planDirectExec(`${prog} --version`, base, "win32", {})?.program, prog, prog);
  }
});

test("planDirectExec Windows: strictly fails closed on PowerShell syntax, builtins, quoting splits, and legacy exes", () => {
  const base = "Q:\\repo";
  const rejected = [
    "",
    "   ",
    "\"git\" status",                     // quoted command without & is a string expression
    "'git' status",
    "git status | select -First 1",       // pipeline
    "git status && git diff",             // chained commands
    "git status; git diff",
    "git status > out.txt",               // redirection
    "git status 2>&1",                    // merged redirect alters PowerShell CRLF formatting
    "git status 2>err.txt",
    "git status 1>$null",
    "git status < in.txt",
    "2>$null git status",                 // redirection before program is invalid in PowerShell
    "& 2>$null git status",               // & followed by 2>$null treats 2> as command name
    "git status 2>$null 2>$null",         // PowerShell rejects duplicate error stream redirection
    "git status # comment",               // comment
    "git status &",                       // background job
    "git status && exit $LASTEXITCODE",   // && skips exit on failure
    "git\u00A0status",                    // unquoted Unicode NBSP separates args in PowerShell
    "git status\u3000-sb",
    "git status\uFEFF",                   // trailing U+FEFF must not be silently trimmed
    "\uFEFFgit status",                   // leading U+FEFF must not be silently trimmed
    "node -e \"console.log($env:X)\"",    // variable inside double quotes
    "node -e \"a`nb\"",                   // backtick inside double quotes
    "node -e foo`bar",                    // backtick in bareword
    "node -e \"a\"b",                     // leading quote split in PowerShell
    "node -e 'a'\"b\"",
    "node -e ''a",
    "node -e --% a b",                    // stop-parsing token
    "node -e ,foo",                       // unary array
    "node -e @params",                    // splatting
    "node -e ~",                          // tilde expansion
    "node -e ~/file",
    "node -e ~\\file",
    "node -e $x",
    "node -e a$b",
    "node -e (1+2)",
    "node -e {1}",
    "node -e “hello”",                    // Unicode curly quotes
    "node —version",                      // Unicode dash
    "Get-ChildItem",                      // cmdlet
    "Write-Output hi",
    "Test-Path .",
    "ls",                                 // aliases & builtins
    "dir",
    "cat file.txt",
    "echo hi",
    "sort file.txt",
    "where git",
    "diff a b",
    "mkdir foo",
    "help",
    "exit 0",
    "C:",                                 // drive jump
    "cmd /d /c exit 7",                   // PowerShell legacy-quoting executables
    "cmd.exe /c echo hi",
    "C:\\Windows\\System32\\cmd.exe /c dir",
    "find.exe /i x",
    "cscript.exe a.vbs",
    "wscript.exe a.vbs",
    "sqlcmd.exe -Q 1",
    "msiexec.exe /?",
    "cd /d src; git status",              // invalid in PowerShell
    "cd -; git status",
    "cd ~; git status",
    "cd C:rel; git status",
    "cd HKLM:\\Software; git status",
    "cd s*; git status",
    "cd file/.. && git status",           // mid-path `..` cannot be lexically collapsed
    "cd a/b/../c; git status",
    "$env:FOO='bar' && git status",       // PowerShell parses && inside RHS of assignment
    "cd src && $env:FOO='bar'; git status", // ParserError: && cannot precede assignment
    "$env:FOO=007; git status",           // leading zero stripped by PowerShell numeric eval
    "$env:FOO=99999999999; git status",   // large integer formatting risk
    "$env:FOO=bareword; git status",      // syntax error in PowerShell
    "$env:PATH='C:\\bin'; git status",    // blocked env
    "$env:PATHEXT='.EXE'; git status",
    "$env:PI_PRIME_FAST_PATH='0'; git status",
    "$env:FOO='1'",                       // no command after wrapper
    "git. status",                        // trailing dot
    ".\\tool.exe\\ status",               // trailing path separator
    "./tool.exe/ status",
    "git status\0",                       // NUL
    "git " + "a".repeat(8200),            // exceeds SCRIPT_THRESHOLD
  ];
  for (const cmd of rejected) {
    assert.equal(planDirectExec(cmd, base, "win32", {}), null, `expected null for: ${JSON.stringify(cmd)}`);
  }
});

test("planDirectExec Unix: accepts valid external commands and strictly fails closed on bash syntax/builtins", () => {
  const base = "/repo";

  assert.deepEqual(planDirectExec("git status -sb", base, "linux", {}), {
    program: "git",
    args: ["status", "-sb"],
    cwd: base,
    locations: [],
  });

  // Trailing U+00A0 is preserved verbatim on Unix (Bash does not treat NBSP as IFS whitespace).
  assert.deepEqual(planDirectExec("git status\u00A0", base, "linux", {}), {
    program: "git",
    args: ["status\u00A0"],
    cwd: base,
    locations: [],
  });

  const unixPlan = planDirectExec(`cd sub && export FOO=bar __proto__=p; RUST_BACKTRACE=1 NODE_ENV="a\\"b" cargo test --locked 2>/dev/null; exit $?`, base, "linux", {});
  assert.ok(unixPlan);
  assert.equal(unixPlan.program, "cargo");
  assert.deepEqual(unixPlan.args, ["test", "--locked"]);
  assert.equal(unixPlan.cwd, "/repo/sub");
  assert.equal(unixPlan.oldpwd, "/repo");
  assert.deepEqual(unixPlan.locations, ["/repo/sub"]);
  assert.equal(unixPlan.discard_stderr, true);
  assert.equal(Object.getPrototypeOf(unixPlan.env), null);
  assert.equal(unixPlan.env?.FOO, "bar");
  assert.equal(unixPlan.env?.__proto__, "p");
  assert.equal(unixPlan.env?.RUST_BACKTRACE, "1");
  assert.equal(unixPlan.env?.NODE_ENV, 'a"b');

  assert.deepEqual(
    planDirectExec("cd a && cd b && git status", base, "linux", {}),
    {
      program: "git",
      args: ["status"],
      cwd: "/repo/a/b",
      oldpwd: "/repo/a",
      locations: ["/repo/a", "/repo/a/b"],
    },
  );

  const rejected = [
    "",
    "echo hi",
    "printf hi",
    "true",
    "false",
    "pwd",
    "exit 0",
    "! git status",
    "git status | head",
    "git status && git diff",
    "git status *.ts",
    "git status file?.ts",
    "git status [a].ts",
    "git status {a,b}",
    "git status ~",
    "git status ~/foo",
    "git status --dir=~/foo",
    "git status $HOME",
    "git status \"$HOME\"",
    "git status `uname`",
    "git status 2>&1",
    "git status > out",
    "git status &",
    "PATH=/bin git status",
    "LD_PRELOAD=/x.so git status",
    "DYLD_INSERT_LIBRARIES=/x.dylib git status",
    "PI_PRIME_FAST_PATH=0 git status",
    "export UID=0 && git status",         // Bash read-only / special variables
    "export EUID=0 && git status",
    "export PPID=1 && git status",
    "export GROUPS=999 && git status",
    "export OPTIND=08 && git status",
    "export RANDOM=123 && git status",
    "export SECONDS=0 && git status",
    "export LINENO=1 && git status",
    "export DIRSTACK=x && git status",
    "export FUNCNAME=x && git status",
    "export PIPESTATUS=0 && git status",
    "export _=foo && git status",
    "export COMP_LINE=x && git status",
    "export READLINE_LINE=x && git status",
    "UID=0 git status",
    "GROUPS=999 git status",
    "OPTIND=08 git status",
    "RANDOM=123 git status",
    "export EXECIGNORE='*.sh' && git status",
    "export BASH_XTRACEFD=2 && git status",
    "export OLDPWD=/tmp && git status",
    "cd - && git status",
    "cd file/.. && git status",           // mid-path `..` cannot be lexically collapsed
    "cd ./missing/.. && git status",
    "git " + "a".repeat(65_000),
  ];
  for (const cmd of rejected) {
    assert.equal(planDirectExec(cmd, base, "linux", {}), null, `expected null for: ${JSON.stringify(cmd)}`);
  }
  assert.equal(planDirectExec("cd sub && git status", base, "linux", { CDPATH: "/tmp" }), null);
  assert.equal(planDirectExec("git status", base, "linux", { "BASH_FUNC_git%%": "() { :; }" }), null);
  assert.equal(planDirectExec("git status", base, "linux", { EXECIGNORE: "*.sh" }), null);
});

test("live runtime bypasses the shell for simple external commands and honors PI_PRIME_FAST_PATH=0 / tty=true", async t => {
  const prevShlvl = process.env.SHLVL;
  if (!windows) delete process.env.SHLVL;
  t.after(() => {
    if (!windows) {
      if (prevShlvl === undefined) delete process.env.SHLVL;
      else process.env.SHLVL = prevShlvl;
    }
  });

  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());

  const probeCmd = node(parentProbeScript());

  // 1. Default non-TTY simple external command must bypass pwsh/bash.
  const directRes = await runtime.exec({ cwd, cmd: probeCmd, yield_time_ms: 10_000 });
  assert.equal(directRes.exit_code, 0, directRes.output);
  const directInfo = JSON.parse(directRes.output.trim()) as { parent: string; shlvl: string | null };
  assert.match(directInfo.parent, /pi-prime-terminal/, `expected pi-prime-terminal parent, got: ${JSON.stringify(directInfo)}`);
  if (!windows) assert.equal(directInfo.shlvl, null, "direct-exec must leave unset SHLVL undefined");

  // 2. tty=true must still launch through the real shell.
  const ttyRes = await runtime.exec({ cwd, cmd: probeCmd, tty: true, yield_time_ms: 10_000 });
  assert.equal(ttyRes.exit_code, 0, ttyRes.output);
  const ttyInfo = JSON.parse(ttyRes.output.trim()) as { parent: string; shlvl: string | null };
  if (windows) {
    assert.match(ttyInfo.parent, /pwsh/, `expected pwsh parent for tty=true, got: ${JSON.stringify(ttyInfo)}`);
  } else {
    assert.ok(ttyInfo.shlvl !== null, `expected bash to define SHLVL for tty=true, got: ${JSON.stringify(ttyInfo)}`);
  }

  // 3. PI_PRIME_FAST_PATH=0 must disable direct-exec and route through the real shell.
  const prev = process.env.PI_PRIME_FAST_PATH;
  process.env.PI_PRIME_FAST_PATH = "0";
  try {
    const disabledRes = await runtime.exec({ cwd, cmd: probeCmd, yield_time_ms: 10_000 });
    assert.equal(disabledRes.exit_code, 0, disabledRes.output);
    const disabledInfo = JSON.parse(disabledRes.output.trim()) as { parent: string; shlvl: string | null };
    if (windows) {
      assert.match(disabledInfo.parent, /pwsh/, `expected pwsh parent when PI_PRIME_FAST_PATH=0, got: ${JSON.stringify(disabledInfo)}`);
    } else {
      assert.ok(disabledInfo.shlvl !== null, `expected bash to define SHLVL when PI_PRIME_FAST_PATH=0, got: ${JSON.stringify(disabledInfo)}`);
    }
  } finally {
    if (prev === undefined) delete process.env.PI_PRIME_FAST_PATH;
    else process.env.PI_PRIME_FAST_PATH = prev;
  }
});

test("live direct-exec matches real shell parity across quoting, env, cd, stderr discard, exit codes, and edge fallbacks", async t => {
  const sub = join(cwd, "direct sub");
  const nested = join(sub, "deep");
  const regularFile = join(cwd, "not-a-dir.txt");
  const dump = join(cwd, "dump.mjs");
  await mkdir(nested, { recursive: true });
  await writeFile(regularFile, "plain file");
  await writeFile(
    dump,
    `console.log(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), pwd: process.env.PWD ?? null, oldpwd: process.env.OLDPWD ?? null, foo: process.env.DIRECT_FOO ?? null, proto: Object.prototype.hasOwnProperty.call(process.env, "__proto__") ? process.env["__proto__"] : null, noColor: process.env.NO_COLOR ?? null, hasDel: "DIRECT_DEL" in process.env }));`,
  );
  t.after(() => rm(sub, { recursive: true, force: true }));
  t.after(() => rm(regularFile, { force: true }));
  t.after(() => rm(dump, { force: true }));

  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());

  const exe = quote(process.execPath);
  const dumpArg = quote(dump);
  const invoke = (extra: string) => `${windows ? "& " : ""}${exe} ${dumpArg} ${extra}`;

  const exactCases: string[] = windows
    ? [
        invoke(`"" '' -- "a""b" 'c''d' 'e\\f\\' --format="%H %s" -m'hello world' HEAD~1 a@b foo,bar a[0] *.ts "中文 😀"`),
        `cd ${quote("direct sub")}; Set-Location -LiteralPath deep && ${invoke("nested")}`,
        `$env:DIRECT_FOO='hello'; $env:DIRECT_DEL=$null; $env:NO_COLOR='0'; $env:__proto__='marker'; ${invoke("envcheck")}`,
        `$env:DIRECT_FOO=''; ${invoke("emptyenv")}`,
        `$env:DIRECT_FOO=123; ${invoke("intenv")}`,
        `$env:DIRECT_FOO=007; ${invoke("leading-zero-fallback")}`,
        `$env:DIRECT_FOO='new' && ${invoke("rhs-precedence-fallback")}`,
        invoke(`foo\u00A0bar`),
        invoke(`tail\uFEFF`),
        `${node("console.error('HIDDEN_ERR'); console.log('VISIBLE_OUT'); process.exit(7)")} 2>$null`,
        `${node("console.error('HIDDEN_ERR'); console.log('VISIBLE_OUT'); process.exit(7)")} 2>$null; exit $LASTEXITCODE`,
        node("process.exit(42)"),
        `${node("process.exit(42)")}; exit $LASTEXITCODE`,
      ]
    : [
        invoke(`"" '' -- "a\\"b\\\\c" 'd\\e' --format="%H %s" -m'hello world' HEAD~1 a@b foo,bar "中文 😀"`),
        `cd ${quote("direct sub")} && cd deep && ${invoke("nested")}`,
        `export DIRECT_FOO=hello __proto__=marker; NO_COLOR=0 ${invoke("envcheck")}`,
        invoke(`tail\u00A0`),
        `${node("console.error('HIDDEN_ERR'); console.log('VISIBLE_OUT'); process.exit(7)")} 2>/dev/null`,
        `${node("process.exit(42)")}; exit $?`,
      ];

  for (const cmd of exactCases) {
    const [expected, actual] = await Promise.all([
      directShell(cmd, cwd),
      runtime.exec({ cwd, cmd, yield_time_ms: 10_000 }),
    ]);
    assert.equal(actual.exit_code, expected.status, `exit mismatch for ${cmd}: actual=${actual.exit_code}, expected=${expected.status}, out=${actual.output}`);
    const expectedCombined = (expected.stdout + expected.stderr).replaceAll("\r\n", "\n");
    assert.equal(actual.output.replaceAll("\r\n", "\n"), expectedCombined, `output mismatch for ${cmd}`);
  }

  // 1. `cd nonexistent; invoke` must report the real shell cd error AND still run invoke.
  const semiMissing = `cd nonexistent-dir-xyz; ${invoke("after-semi")}`;
  const [semiExp, semiAct] = await Promise.all([
    directShell(semiMissing, cwd),
    runtime.exec({ cwd, cmd: semiMissing, yield_time_ms: 10_000 }),
  ]);
  assert.equal(semiAct.exit_code, semiExp.status);
  assert.ok(semiExp.stderr.length > 0, "real shell must emit cd diagnostic");
  assert.ok(semiAct.output.includes("nonexistent-dir-xyz"), `expected cd diagnostic in output: ${semiAct.output}`);
  assert.ok(semiAct.output.includes("after-semi"), `expected command after ';' to run: ${semiAct.output}`);

  // 2. `cd nonexistent && invoke` must short-circuit and NOT run invoke.
  {
    const badCd = `cd nonexistent-dir-xyz && ${invoke("MUST_NOT_RUN")}`;
    const [exp, act] = await Promise.all([
      directShell(badCd, cwd),
      runtime.exec({ cwd, cmd: badCd, yield_time_ms: 10_000 }),
    ]);
    assert.equal(act.exit_code, exp.status, badCd);
    assert.notEqual(act.exit_code, 0, badCd);
    assert.ok(!act.output.includes("MUST_NOT_RUN"), `short-circuited command ran for ${badCd}: ${act.output}`);
  }

  // 3. `cd not-a-dir.txt/.. && invoke` always fails closed to the real shell.
  {
    const midParent = `cd ${quote("not-a-dir.txt/..")} && ${invoke("MID_PARENT")}`;
    const [exp, act] = await Promise.all([
      directShell(midParent, cwd),
      runtime.exec({ cwd, cmd: midParent, yield_time_ms: 10_000 }),
    ]);
    assert.equal(act.exit_code, exp.status, midParent);
    if (!windows) {
      assert.notEqual(act.exit_code, 0, midParent);
      assert.ok(!act.output.includes("MID_PARENT"), act.output);
    }
  }

  if (windows) {
    // PowerShell parse-error / rejection cases must fail identically without executing the command.
    for (const badPs of [
      `${node("console.log('RAN_' + (1 + 1))")} 2>$null 2>$null`,
      `cd ${quote("direct sub")} && $env:DIRECT_FOO='1'; ${node("console.log('RAN_' + (1 + 1))")}`,
      `2>$null ${node("console.log('RAN_' + (1 + 1))")}`,
      `& 2>$null ${node("console.log('RAN_' + (1 + 1))")}`,
    ]) {
      const [exp, act] = await Promise.all([
        directShell(badPs, cwd),
        runtime.exec({ cwd, cmd: badPs, yield_time_ms: 10_000 }),
      ]);
      assert.equal(act.exit_code, exp.status, badPs);
      assert.notEqual(act.exit_code, 0, badPs);
      assert.ok(!act.output.includes("RAN_2"), `unexpectedly ran for ${badPs}: ${act.output}`);
    }
  } else {
    // Bash read-only / integer / array variable edge cases must match Bash.
    for (const badBash of [
      `export UID=0 && ${invoke("MUST_NOT_RUN")}`,
      `export OPTIND=08 && ${invoke("MUST_NOT_RUN")}`,
    ]) {
      const [exp, act] = await Promise.all([
        directShell(badBash, cwd),
        runtime.exec({ cwd, cmd: badBash, yield_time_ms: 10_000 }),
      ]);
      assert.equal(act.exit_code, exp.status, badBash);
      assert.notEqual(act.exit_code, 0, badBash);
      assert.ok(!act.output.includes("MUST_NOT_RUN"), act.output);
    }
    const groupsCmd = `export GROUPS=999 && ${node("console.log(String(process.env.GROUPS))")}`;
    const [gExp, gAct] = await Promise.all([
      directShell(groupsCmd, cwd),
      runtime.exec({ cwd, cmd: groupsCmd, yield_time_ms: 10_000 }),
    ]);
    assert.equal(gAct.exit_code, gExp.status);
    assert.equal(gAct.output.trim(), gExp.stdout.trim());
  }
});

test("Windows direct-exec respects .ps1 shadowing, corrupt PE fallback, --utf8-direct-exec shim, and never executes bare cwd binaries", { skip: !windows }, async t => {
  const box = join(cwd, "shadow-box");
  const binDir = join(box, "bin");
  await mkdir(binDir, { recursive: true });
  t.after(() => rm(box, { recursive: true, force: true }));

  // 1. Bare executable in cwd (not on PATH) must fail closed to pwsh (error, not run).
  await copyFile(process.execPath, join(box, "cwdonly.exe"));
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  const cwdOnly = await runtime.exec({ cwd: box, cmd: "cwdonly -v", yield_time_ms: 10_000 });
  assert.notEqual(cwdOnly.exit_code, 0, "bare executable in cwd must not run without ./ or .\\");

  // Explicit relative path `./cwdonly.exe` runs directly and bypasses pwsh.
  const relRun = await runtime.exec({ cwd: box, cmd: `./cwdonly.exe -e ${quote(parentProbeScript())}`, yield_time_ms: 10_000 });
  assert.equal(relRun.exit_code, 0, relRun.output);
  assert.match(relRun.output, /pi-prime-terminal/);

  // Trailing backslash on explicit path must fail closed to pwsh (CommandNotFoundException).
  const trailingSep = await runtime.exec({ cwd: box, cmd: ".\\cwdonly.exe\\ -v", yield_time_ms: 10_000 });
  assert.notEqual(trailingSep.exit_code, 0);

  // Corrupt / non-PE `.exe` must fail closed to pwsh cleanly and match its exit semantics.
  await writeFile(join(box, "badpe.exe"), "not a PE image");
  const badCmd = ".\\badpe.exe; exit $LASTEXITCODE";
  const [badExp, badAct] = await Promise.all([
    directShell(badCmd, box),
    runtime.exec({ cwd: box, cmd: badCmd, yield_time_ms: 10_000 }),
  ]);
  assert.equal(badAct.exit_code, badExp.status, `corrupt exe fallback mismatch: ${badAct.output}`);

  // Direct verification of `--utf8-direct-exec` in-shim execution and pre-launch fallback (used on non-UTF-8 Windows locales).
  const helperBin = resolveBinaryPath();
  const okMeta = JSON.stringify({
    shell: shellPath(),
    cmd: "Write-Output SHOULD_NOT_FALLBACK",
    orig_cwd: box,
    direct_cwd: box,
    resolved: process.execPath,
    env: { SHIM_TEST_VAR: "ok_val" },
    discard_stderr: true,
    normalize_exit_code: true,
  });
  const okShim = spawnSync(
    helperBin,
    ["--utf8-direct-exec", okMeta, "-e", "console.error('SUPPRESSED'); console.log(process.env.SHIM_TEST_VAR); process.exit(7)"],
    { cwd: box, encoding: "utf8", windowsHide: true },
  );
  assert.equal(okShim.status, 1, "normalize_exit_code must map exit 7 -> 1");
  assert.equal(okShim.stdout.trim(), "ok_val");
  assert.equal(okShim.stderr.trim(), "");

  const fbMeta = JSON.stringify({
    shell: shellPath(),
    cmd: "Write-Output 'FELL_BACK_TO_PWSH'; exit 0",
    orig_cwd: box,
    direct_cwd: box,
    resolved: join(box, "vanished-binary.exe"),
    env: { SHIM_TEST_VAR: "must_not_leak" },
    discard_stderr: true,
    normalize_exit_code: false,
  });
  const fbShim = spawnSync(
    helperBin,
    ["--utf8-direct-exec", fbMeta, "-v"],
    { cwd: box, encoding: "utf8", windowsHide: true },
  );
  assert.equal(fbShim.status, 0, fbShim.stderr);
  assert.equal(fbShim.stdout.trim(), "FELL_BACK_TO_PWSH");

  // 2. `.ps1` in the same PATH directory shadows `.exe` in PowerShell -> must defer to pwsh!
  await copyFile(process.execPath, join(binDir, "psshadow.exe"));
  await writeFile(join(binDir, "psshadow.ps1"), "Write-Output 'FROM_PS1_SHADOW'\n");
  const prevPath = process.env.PATH;
  process.env.PATH = `${binDir};${prevPath ?? ""}`;
  const shadowRt = new TerminalRuntime();
  try {
    const res = await shadowRt.exec({ cwd: box, cmd: "psshadow -v", yield_time_ms: 10_000 });
    assert.equal(res.exit_code, 0, res.output);
    assert.equal(res.output.trim(), "FROM_PS1_SHADOW");
  } finally {
    await shadowRt.dispose();
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
  }
});

test("Unix direct-exec strips inherited BASH_ENV, checks cd X_OK permission, and falls back for shebang-less scripts", { skip: windows }, async t => {
  const box = join(cwd, "unix-box");
  const noEnter = join(box, "no-enter");
  await mkdir(noEnter, { recursive: true });
  await chmod(noEnter, 0o644);
  t.after(async () => {
    await chmod(noEnter, 0o755).catch(() => {});
    await rm(box, { recursive: true, force: true });
  });

  const script = join(box, "noshebang");
  await writeFile(script, "echo FROM_NOSHEBANG\n");
  await chmod(script, 0o755);

  const bashEnvFile = join(box, "env-init.sh");
  await writeFile(bashEnvFile, "echo LEAKED_BASH_ENV\n");
  const bashScript = join(box, "runbash.sh");
  await writeFile(bashScript, "#!/usr/bin/env bash\necho CLEAN_RUN\n");
  await chmod(bashScript, 0o755);

  const prevBashEnv = process.env.BASH_ENV;
  process.env.BASH_ENV = bashEnvFile;
  const runtime = new TerminalRuntime();
  try {
    const res = await runtime.exec({ cwd: box, cmd: "./noshebang", yield_time_ms: 10_000 });
    assert.equal(res.exit_code, 0, res.output);
    assert.equal(res.output.trim(), "FROM_NOSHEBANG");

    const clean = await runtime.exec({ cwd: box, cmd: "./runbash.sh", yield_time_ms: 10_000 });
    assert.equal(clean.exit_code, 0, clean.output);
    assert.equal(clean.output.trim(), "CLEAN_RUN");
    assert.ok(!clean.output.includes("LEAKED_BASH_ENV"), clean.output);

    // Non-root users cannot cd into a 0644 directory; && must short-circuit rather than reaching `cd /tmp`.
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const noEnterCmd = `cd ${quote(noEnter)} && cd /tmp && ${node("console.log('SHOULD_NOT_RUN')")}`;
      const denied = await runtime.exec({ cwd: box, cmd: noEnterCmd, yield_time_ms: 10_000 });
      assert.notEqual(denied.exit_code, 0, denied.output);
      assert.ok(!denied.output.includes("SHOULD_NOT_RUN"), denied.output);
    }
  } finally {
    await runtime.dispose();
    if (prevBashEnv === undefined) delete process.env.BASH_ENV;
    else process.env.BASH_ENV = prevBashEnv;
  }
});

test("direct-exec preserves background session management, Ctrl+C termination, and long-output logs", async t => {
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());

  const bg = await start(runtime, node("console.log('READY'); setInterval(() => {}, 1000)"), false, "READY");
  assert.ok(runtime.list().some((s) => s.session_id === bg.session_id && s.status === "running"));
  const stopped = await runtime.write({ session_id: bg.session_id, interrupt: true, yield_time_ms: 3000 });
  assert.ok(stopped.exit_code !== undefined && stopped.exit_code !== 0);
  assert.equal(stopped.termination_reason, "ctrl_c");
  assert.equal(stopped.interrupt_sent, true);

  // Confirm 2>$null / 2>/dev/null finishes cleanly without waiting for an unclosed stderr reader.
  const t0 = performance.now();
  const quiet = await runtime.exec({
    cwd,
    cmd: `${node("console.log('OK')")} ${shell("2>$null", "2>/dev/null")}`,
    yield_time_ms: 10_000,
  });
  const elapsed = performance.now() - t0;
  assert.equal(quiet.exit_code, 0);
  assert.equal(quiet.output.trim(), "OK");
  assert.ok(elapsed < 5000, `unexpectedly slow stderr-discarded command: ${elapsed}ms`);

  await delay(1);
  assert.equal(resolve(cwd), cwd);
});
