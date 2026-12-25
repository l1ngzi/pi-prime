import assert from "node:assert/strict";
import cp, { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import test from "node:test";
import { planFastPath, tryExecuteFastPath } from "../src/terminal/fast-path.ts";
import { FsBridgeError, FsRuntime } from "../src/terminal/fs-runtime.ts";
import { addDotNetMonths, findExpression } from "../src/terminal/shell-predicates.ts";
import { TerminalRuntime } from "../src/terminal/runtime.ts";
import { win, fixture, toggle, hasBinary } from "./terminal-fast-path-helpers.ts";

const plan = (s: string, p: NodeJS.Platform = "win32") =>
  planFastPath(s, p === "win32" ? "Q:\\fixture" : "/fixture", p);

test("all command families, transparent wrappers, quoting and ordered pipeline stages", () => {
  const cases: [string, string, string[]][] = [
    [
      "cd /d 'a b' && gci -r -File -ea 0 2> $null | where Length -gt 10MB | sort Length -desc | select -First 3 -ExpandProperty FullName; exit $LASTEXITCODE",
      "gci",
      ["where", "sort", "select"],
    ],
    [
      "$ErrorActionPreference = 'Ignore'; Set-Location -LiteralPath src; @(gci -Depth 0 -Force).Count",
      "gci",
      [],
    ],
    ["sl src; (gci -Recurse | Measure-Object Length -Sum).Sum", "gci", ["measure"]],
    [
      "Push-Location src; gci -r | ? { ($_.Name -like '*.ts' -or $PSItem.Name -like '*.js') -and !$_.PSIsContainer } | select Name,Length",
      "gci",
      ["where", "select"],
    ],
    [
      "gci | ? { $_.LastWriteTime -gt (Get-Date).AddDays(-7) } | select @{N='SizeMB';E={[math]::Round($_.Length/1MB,2)}} | ft -AutoSize",
      "gci",
      ["where", "select", "format"],
    ],
    [
      "gci | group Extension -NoElement | sort Count -Descending | select -First 4 | Out-String",
      "gci",
      ["group", "sort", "select", "out"],
    ],
    [
      "gci -Directory -Force | % { $n=(gci $_.FullName -Recurse -File -Force -ea 0 | measure Length -Sum).Sum; [PSCustomObject]@{Name=$_.Name; MB=[math]::Round($n/1MB,2)} } | sort MB -desc",
      "gci",
      ["rollup", "sort"],
    ],
    [
      "gci -Recurse -File -Include '*.ts','*.js' | sls -Pattern 'a>b' -SimpleMatch -List | select -ExpandProperty Path",
      "gci",
      ["sls", "select"],
    ],
    [
      "sls -Path '*.ts' -Pattern x -NotMatch -CaseSensitive -Context 1,2 -Exclude '*.test.ts' | group Path | measure",
      "sls",
      ["group", "measure"],
    ],
    [
      "find . \\( -name node_modules -o -name .git \\) -prune -o -type f -name '*.ts' -print 2>/dev/null | sort | head -n 5",
      "find",
      ["sort", "select"],
    ],
    ["du -sh ./* --exclude=node_modules --exclude=.git | sort -hr | head", "du", ["sort", "select"]],
    ["grep -rn 'x' . --exclude-dir=.git --include='*.ts' | wc -l", "grep", ["wc"]],
    ["cmd /c dir /s /b /a-d /on 'a b\\*.ts'", "dir", []],
    ["where /r . '*.ts'", "where", []],
    ["fd -H -t f -E node_modules -e ts . src | tail -2", "fd", ["select"]],
    ["rg --files --hidden -g '!node_modules/**' | head -n 2", "rg-files", ["select"]],
    ["rg -S -w -n -m 3 -C 1 -g '*.ts' --color=never needle src | Measure-Object", "rg", ["measure"]],
  ];
  for (const [cmd, style, ops] of cases) {
    const p = plan(cmd, style === "find" ? "linux" : "win32");
    assert.ok(p, cmd);
    assert.equal(p.source.style, style, cmd);
    assert.deepEqual(
      p.stages.map((s) => s.op),
      ops,
      cmd,
    );
  }
  const depth = plan("gci -Depth 0")!.source;
  assert.ok(depth.op === "tree");
  assert.equal(depth.options.max_depth, 1);
  const q = plan("find . \\( -name .git -o -name tmp \\) -prune -o -type f -print", "linux")!.source;
  assert.ok(q.op === "tree");
  assert.deepEqual(
    q.options.exclude_dir_globs?.map((g) => g.pattern),
    [".git", "tmp"],
  );
  assert.equal(plan("cd 'a b' &&\nrg --files 2>/dev/null", "linux")?.cwd, "/fixture/a b");
  const spacedRollup = plan(
    "gci -Directory | % { $s = (gci $_.FullName -Recurse -File -ea 0 | measure Length -Sum).Sum; [PSCustomObject]@{ Name = $_.Name; GB = [math]::Round($s/1GB, 2); 'Size MB' = [math]::Round($s/1MB, 2) } } | Sort-Object GB -Descending | Select-Object -First 15",
  );
  assert.ok(spacedRollup);
  assert.equal(spacedRollup.stages[0]?.op, "rollup");
  if (spacedRollup.stages[0]?.op === "rollup") {
    assert.deepEqual(
      spacedRollup.stages[0].spec.columns.map((c) => c.name),
      ["Name", "GB", "Size MB"],
    );
  }
  assert.deepEqual(spacedRollup.stages[1], { op: "sort", key: "GB", desc: true });
  assert.equal(
    plan(
      "gci -Directory | % { $s = (gci $_.FullName -r -File | measure Length -Sum).Sum; [PSCustomObject]@{ 'GB\" = $s } }",
    ),
    null,
  );
});

test("the source cannot inherit another command's stderr redirect or skip a failing cd", () => {
  assert.equal(plan("rg --files 2>/dev/null | head -1", "linux")?.silent, true);
  assert.equal(plan("gci 2> $null | measure")?.silent, true);
  assert.equal(plan("$ErrorActionPreference = 'Ignore'; gci 2>$null")?.silent, true);
  assert.equal(plan("Set-Location src && rg --files", "linux"), null);
  assert.equal(plan("cd ../.. && rg --files", "linux")?.cwd, "/");
  assert.equal(plan("cd file/.. && rg --files", "linux"), null);
  assert.equal(plan("cd file/.. && gci")?.cwd, "Q:\\fixture");
  assert.equal(plan("cd src 2>/dev/null && rg --files", "linux"), null);
  assert.equal(plan("rg --files | head -1 2>/dev/null", "linux"), null);
  assert.equal(plan("rg --files 2>$null", "linux"), null);
  assert.equal(plan("gci 2>/dev/null"), null);
  assert.equal(plan("gci | measure 2>$null"), null);
  assert.equal(plan("gci 2>$null 2>$null"), null);
});

test("unknown syntax, side effects and file redirects always go to the real shell", () => {
  for (const cmd of [
    "gci > out",
    "gci >> out",
    "gci 1>out",
    "gci 2>file",
    "gci 2>$null.log",
    "gci < input",
    "find . &>file",
    "find . |& head",
    "find . -exec touch x \\;",
    "find . -execdir tool {} +",
    "find . -delete",
    "find . -ok rm {} +",
    "find . -printf x",
    "find . -newer file",
    "find . -mtime -2",
    "find -L .",
    "rm x",
    "mv x y",
    "gci && rm x",
    "gci; echo x",
    "gci\nrm x",
    "gci &",
    "gci || echo fail",
    "du $(whoami)",
    "find <(cat file)",
    "rg x \u0060whoami\u0060",
    "gci $foo",
    "gci \u0022$env:TEMP\u0022",
    "gci \u0022$(touch x)\u0022",
    "gci \u0022\${foo}\u0022",
    "gci %TEMP%",
    "ls -Unknown",
    "gci | % { Remove-Item $_.FullName }",
    "gci | % { $n=(gci $_.FullName -r | measure Length -Sum).Sum; Remove-Item x }",
    "gci | ? { $_.Length -gt 3; rm x }",
    "gci | select @{N='x';E={Remove-Item x}}",
    "rg -z q",
    "fd --exec foo",
    "du --inodes .",
    "grep needle .",
    "grep -rn --mystery x",
    "dir /s /b /q",
    "where /r . x y",
    "gci | head -z",
    "gci | sort -Unknown",
    "gci | Remove-Item",
    "cmd /c del x",
    "gci 2>/dev/null-extra",
  ])
    assert.equal(plan(cmd), null, cmd);
  assert.ok(plan("grep -rF '$literal > literal' .", "linux"));
});

test("runtime compares native output and exit codes to a clean real shell on the same files", async (t) => {
  const cwd = await fixture(t);
  toggle(t, "PI_PRIME_FAST_PATH", undefined);
  let unix = !win;
  if (win) {
    const git = execFileSync("where.exe", ["git"], { encoding: "utf8" }).trim().split(/\r?\n/)[0];
    const utils = resolve(dirname(git), "../usr/bin");
    if (existsSync(join(utils, "grep.exe"))) {
      toggle(t, "PATH", utils + delimiter + process.env.PATH);
      toggle(t, "MSYS", "noglob");
      unix = true;
    }
    execFileSync("attrib", ["+H", join(cwd, "beta.txt")]);
  }
  const r = new TerminalRuntime();
  t.after(() => r.dispose());
  const cmds = win
    ? [
        "gci -Name",
        "gci -r -File -Force | sort FullName | select -ExpandProperty FullName",
        "gci -Depth 0 -Name",
        "gci -File -Force | ? { $_.Extension -in @('.ts','.txt') } | sort Name | select -ExpandProperty Name",
        "gci -Force -r | ? { -not $_.PSIsContainer -and $_.FullName -notmatch 'node_modules' } | select -ExpandProperty Name",
        "gci -File -Force | sort Length -Descending | select -Skip 1 -First 2 -ExpandProperty Length",
        "gci -r -File | group Extension -NoElement | sort Count -desc | select -First 1 -ExpandProperty Name",
        "gci -File | select @{Name='MB';Expression={$_.Length/1MB}},Name | Format-Table -AutoSize",
        "gci -File | Select-Object -First 1 | Format-List Name,Length | Out-String",
        "sls -Path '*.ts' -Pattern needle -Context 1,1",
        "(gci -Recurse -Force -File).Count",
        "(gci -Recurse -File -Force | measure Length -Sum).Sum",
        "gci -File | ? Length -gt 5 | sort Length -desc | select -First 1 -ExpandProperty Name",
        "gci -Force -File | select -First 2 Name,Length",
        "gci -File | measure Length -Sum -Maximum",
        "gci -Force -File | group Extension -NoElement | sort Count -desc | select -First 2 Count,Name",
        "gci -Directory | % { $n=(gci $_.FullName -r -File -Force | measure Length -Sum).Sum; [pscustomobject]@{Name=$_.Name;Size=$n} } | sort Size -desc | select -ExpandProperty Name",
        "gci -Directory | % { $s = (gci $_.FullName -r -File -Force -ea 0 | measure Length -Sum).Sum; [PSCustomObject]@{ Name = $_.Name; GB = [math]::Round($s/1GB, 2); Bytes = $s } } | Sort-Object Bytes -Descending",
        "gci -File -r -Filter '*.ts' | sls -Pattern needle | select -ExpandProperty Line",
        "gci -r -File | sort Length -desc | select -First 4 | ? Extension -eq '.ts' | sls needle | select -ExpandProperty Line",
        "@(gci -r -File | measure Length -Sum).Count",
        "Select-String -Path '*.ts' -Pattern 'needle'",
        "sls -Path '*.ts' -Pattern missing | Measure-Object",
        "gci -File | select -First 1 Mode,LastWriteTime",
        "gci -File | group Extension | select Name,Group",
        "cmd /c dir /s /b /a-d *.ts | Sort-Object",
        "cmd /c where /r . absent.xyz",
      ]
    : [];
  if (unix)
    cmds.push(
      "find . -type f -name '*.ts' | sort",
      "find . -mindepth 1 -maxdepth 1 -type f | wc -l",
      (win
        ? "find . '(' -name node_modules -o -name .git ')'"
        : "find . \\( -name node_modules -o -name .git \\)") +
        " -prune -o -type f -name '*.ts' -print | sort | head -n 3",
      "grep -rn needle . --exclude-dir=node_modules | sort",
      "grep -rn absent .",
      win ? "grep -rn absent . | wc -l; exit $LASTEXITCODE" : "grep -rn absent . | wc -l",
      "grep -rn needle . | wc -l",
      ...(process.platform === "darwin" ? ["du -sk src"] : ["du -b alpha.ts", "du -sb src"]),
    );
  if (!win) cmds.push("du -sh * | sort -hr | head -3");
  if (process.platform === "linux")
    cmds.push(
      "du -ab --exclude=node_modules .",
      "du -d 1 .",
      "find . -type f -size +0c ! -name '*.txt' | sort | head -2",
      "grep -rn -B1 -A1 needle alpha.ts",
      "grep -r -l absent .",
      "find src -maxdepth 1 -ls",
    );
  if (hasBinary("rg"))
    cmds.push("rg --files -g '*.ts' | sort", "rg -n -F needle alpha.ts", "rg absent alpha.ts");
  if (hasBinary("fd")) cmds.push("fd -t f -e ts | sort");
  for (const cmd of cmds)
    await t.test(cmd, async () => {
      process.env.PI_PRIME_FAST_PATH = "0";
      const baseline = await r.exec({ cmd, cwd });
      delete process.env.PI_PRIME_FAST_PATH;
      let shellOpened = false;
      const actual = await r.exec({
        cmd,
        cwd,
        update: () => {
          shellOpened = true;
        },
      });
      assert.equal(shellOpened, false, "expected native execution");
      assert.deepEqual([actual.output, actual.exit_code], [baseline.output, baseline.exit_code]);
    });
});

test("find delegates prune actions that cannot be expressed as directory exclusions", () => {
  for (const cmd of [
    "find . -name node_modules -prune -o -type f",
    "find src -path 'src/gen' -prune -o -type f -print",
    "find . -path './build' -prune -o -type f -print",
    "find src -name src -prune -o -print",
  ]) assert.equal(plan(cmd, "linux"), null, cmd);
});

test("unsupported syntax and path errors fall back; TTY, opt-out, background and early abort preserve launch contracts", async (t) => {
  const cwd = await fixture(t);
  const r = new TerminalRuntime();
  t.after(() => r.dispose());
  toggle(t, "PI_PRIME_FAST_PATH", undefined);
  const cmd = win ? "gci -Name" : "find . -maxdepth 1";
  const ctl = new AbortController();
  ctl.abort(new Error("before launch"));
  await assert.rejects(r.exec({ cmd, cwd, signal: ctl.signal }), (e) => e === ctl.signal.reason);
  for (const options of [{ tty: true }, { yield_time_ms: 0 }, {}]) {
    if (!Object.keys(options).length) process.env.PI_PRIME_FAST_PATH = "0";
    let opened = false;
    const out = await r.exec({
      cmd,
      cwd,
      ...options,
      update: () => {
        opened = true;
      },
    });
    assert.equal(opened, true);
    if (out.session_id) await r.write({ session_id: out.session_id });
  }
  delete process.env.PI_PRIME_FAST_PATH;
  for (const command of [
    win ? "Write-Output hello" : "echo hello",
    win ? "gci missing-path" : "find missing-path",
  ]) {
    let opened = false;
    const out = await r.exec({
      cmd: command,
      cwd,
      update: () => {
        opened = true;
      },
    });
    assert.ok(opened);
    assert.equal(out.exit_code, command.includes("missing") ? 1 : 0);
  }
});

test("missing third-party binaries and custom ignore files leave the bridge lazy", async (t) => {
  const cwd = await fixture(t);
  let called = false;
  const ctx = {
    fs: (): FsRuntime => {
      called = true;
      throw new Error("unexpected bridge");
    },
    outputDirectory: cwd,
    allocLogId: () => 1,
    retainLog: () => {},
  };
  await mkdir(join(cwd, ".git"));
  await writeFile(join(cwd, ".ignore"), "*.ts\n");
  assert.equal(await tryExecuteFastPath("rg --files", join(cwd, "src"), ctx), null);
  assert.equal(called, false);
  toggle(t, "PATH", cwd);
  assert.equal(await tryExecuteFastPath("fd -t f", cwd, ctx), null);
  assert.equal(called, false);
});

test("native output uses terminal head/tail truncation and retains the full byte log", async (t) => {
  const cwd = await fixture(t);
  toggle(t, "PI_PRIME_FAST_PATH", undefined);
  const r = new TerminalRuntime();
  t.after(() => r.dispose());
  const cmd = win
    ? "gci -r -File -Force | sort FullName | select -ExpandProperty FullName"
    : "find . -type f | sort";
  const all = await r.exec({ cmd, cwd });
  let opened = false;
  const short = await r.exec({
    cmd,
    cwd,
    max_output_tokens: 5,
    update: () => {
      opened = true;
    },
  });
  assert.equal(opened, false);
  assert.equal(short.truncated, true);
  assert.ok(short.full_output_path);
  assert.equal((await readFile(short.full_output_path, "utf8")).replaceAll("\r\n", "\n"), all.output);
  assert.equal(short.original_token_count, all.original_token_count);
  assert.ok(Buffer.byteLength(short.output) <= 5 * 4);
  const [head, tail] = short.output.split("…");
  assert.ok(head && tail && all.output.startsWith(head) && all.output.endsWith(tail));
  assert.deepEqual(r.list(), []);
  await r.dispose();
  assert.ok(existsSync(short.full_output_path));
  t.after(() => rm(dirname(short.full_output_path!), { recursive: true, force: true }));
});

test("lazy bridge errors stay distinct and an unavailable helper silently yields to the shell", async (t) => {
  const cwd = await fixture(t);
  const missing = new FsRuntime(join(cwd, "missing-helper"));
  assert.equal(missing.failed, false);
  await assert.rejects(missing.treeQuery(cwd), FsBridgeError);
  assert.equal(missing.failed, true);
  await missing.dispose();
  const fs = new FsRuntime();
  t.after(() => fs.dispose());
  await assert.rejects(
    fs.treeQuery(join(cwd, "missing")),
    (e) => e instanceof Error && !(e instanceof FsBridgeError),
  );
  const ctx = { fs: () => missing, outputDirectory: cwd, allocLogId: () => 1, retainLog: () => {} };
  assert.equal(await tryExecuteFastPath("find . -type f", cwd, ctx), null);
});

test("PowerShell pipeline, fd, find, rg --files, du, and head/tail syntax enumeration & fail-closed boundaries", () => {
  // GCI colon-form parameters, explicit :$false disabling, aliases, -Attributes, -Recurse -Depth, comma paths.
  const disabled = plan(
    "gci -Recurse:$false -Force:$false -File:$false -Directory:$false -Hidden:$false -System:$false -Name:$false -ErrorAction:SilentlyContinue",
  );
  assert.ok(disabled && disabled.source.op === "tree");
  assert.equal(disabled.source.options.max_depth, 1);
  assert.equal(disabled.source.options.skip_win_hidden, true);
  assert.equal(disabled.source.options.entry_kind, "all");
  assert.equal(disabled.source.names, false);
  assert.equal(disabled.source.options.ignore_errors, true);
  assert.equal(disabled.source.attrFilter, undefined);

  const enabled = plan(
    "gci -Recurse:$true -Depth:2 -Force:$true -Filter:*.ts -Include:*.ts,*.tsx -Exclude:*.d.ts -ea:0 -Name:$true",
  );
  assert.ok(enabled && enabled.source.op === "tree");
  assert.equal(enabled.source.options.max_depth, 3);
  assert.equal(enabled.source.options.skip_win_hidden, false);
  assert.equal(enabled.source.names, true);

  const recDepth = plan("gci -Recurse -Depth 2");
  assert.ok(recDepth && recDepth.source.op === "tree");
  assert.equal(recDepth.source.options.max_depth, 3);

  const aliases = [
    ["gci -ad", "ps_dirs", undefined],
    ["gci -af", "ps_files", undefined],
    ["gci -ah", "all", [{ require: 2, forbid: 0 }]],
    ["gci -as", "all", [{ require: 4, forbid: 0 }]],
    ["gci -Attributes Directory", "ps_dirs", undefined],
    ["gci -Attributes !Directory", "ps_files", undefined],
    ["gci -Attributes Hidden+System", "all", [{ require: 6, forbid: 0 }]],
    [
      "gci -Attributes Hidden,System",
      "all",
      [
        { require: 2, forbid: 0 },
        { require: 4, forbid: 0 },
      ],
    ],
    ["gci -Attributes !Directory+ReadOnly+!Archive", "all", [{ require: 1, forbid: 48 }]],
  ] as const;
  for (const [cmd, kind, attrs] of aliases) {
    const p = plan(cmd);
    assert.ok(p && p.source.op === "tree", cmd);
    assert.equal(p.source.options.entry_kind, kind, cmd);
    assert.deepEqual(p.source.attrFilter, attrs, cmd);
  }
  // Reject non-enum FileAttributes values and duplicate switches cleanly so pwsh emits its real error.
  for (const bad of [
    "gci -Attributes File",
    "gci -Attributes Normal",
    "gci -Attributes ''",
    "gci -File -File:$false",
    "gci -Recurse:maybe",
    "gci A,",
    "gci A,,B",
    "gci A, -File",
  ]) {
    assert.equal(plan(bad), null, bad);
  }

  // Positional comma-separated paths with spaces, quoted commas, and $HOME/~ expansion rules.
  const spaced = plan("gci A, B, C");
  assert.deepEqual(
    spaced?.targets.map((t) => t.display),
    ["A", "B", "C"],
  );
  const quotedComma = plan("gci 'A, B'");
  assert.deepEqual(
    quotedComma?.targets.map((t) => t.display),
    ["A, B"],
  );
  const mixedPaths = plan("gci $HOME, '$HOME', \"~\", '~', 'A, B'");
  assert.deepEqual(
    mixedPaths?.targets.map((t) => t.display),
    [homedir(), "$HOME", homedir(), homedir(), "A, B"],
  );
  // External tools on Windows receive literal "~" when quoted (only PowerShell FileSystem provider expands quoted ~).
  const fdQuotedTilde = plan('fd . "~"', "win32");
  assert.deepEqual(
    fdQuotedTilde?.targets.map((t) => t.display),
    ["~"],
  );
  const fdUnquotedTilde = plan("fd . ~", "win32");
  assert.deepEqual(
    fdUnquotedTilde?.targets.map((t) => t.display),
    [homedir()],
  );

  // Where-Object new fields, PSIsContainer forms, -in/-notin/-cin/-cnotin, AddMinutes/Seconds/Months/Years.
  for (const cmd of [
    "gci | ? { $_.BaseName -like 'a*' -and $_.Extension -eq '.ts' }",
    "gci | ? { $_.Parent -like '*src*' -or $_.Directory -like '*src*' }",
    "gci | ? { $_.PSIsContainer -eq $false }",
    "gci | ? { $_.PSIsContainer -eq $true }",
    "gci | Where-Object PSIsContainer",
    "gci | Where-Object -Not PSIsContainer",
    "gci | ? { $_.Extension -cin '.ts', '.tsx' }",
    "gci | ? { $_.Extension -cnotin @('.log', '.tmp') }",
    "gci | ? { $_.LastWriteTime -gt (Get-Date).AddMinutes(-15) }",
    "gci | ? { $_.LastWriteTime -gt (Get-Date).AddSeconds(-90) }",
    "gci | ? { $_.LastWriteTime -gt (Get-Date).AddMonths(-2) }",
    "gci | ? { $_.LastWriteTime -lt (Get-Date).AddYears(-1) }",
  ]) {
    assert.ok(plan(cmd), cmd);
  }
  assert.equal(plan("gci | Where-Object -Not PSIsContainer -eq $false"), null);
  assert.equal(plan("gci | ? { $_.LastWriteTime -gt (Get-Date).AddMonths(-1.5) }"), null);
  // Curly quotes (anywhere including inside ASCII quotes), explicit Mode filters,
  // head/tail on PowerShell objects, Int32 overflow, -not binary precedence, -Line:$false, grep --color, and BSD-unsupported GNU flags fail closed.
  assert.equal(plan("gci | ? { $_.Name -in \u201ca,b\u201d }"), null);
  assert.equal(plan("gci 'hello\u201cworld'"), null);
  assert.equal(plan("gci | ? { $_.Mode -like 'l*' }"), null);
  assert.equal(plan("gci | ? { -not $_.Name -eq 'a' }"), null);
  assert.equal(plan("gci | select -SkipLast 3000000000"), null);
  assert.equal(plan("gci | measure -Line:$false"), null);
  assert.equal(plan("gci | head -n 1"), null);
  assert.equal(plan("find . | Out-String | head -n 1", "linux"), null);
  assert.equal(plan("rg --files --type-add 'mine:*.ts' -tmine", "linux"), null);
  assert.equal(plan("rg -t all needle", "linux"), null);
  assert.equal(plan("rg --files --type-not=", "linux"), null);
  assert.equal(plan("grep -rt ts needle", "linux"), null);
  assert.equal(plan("grep -rn --color needle .", "linux"), null);
  assert.equal(plan("du --apparent-size -B1 .", "darwin"), null);
  assert.equal(plan("du -b .", "darwin"), null);
  assert.equal(plan("find . | head --lines=2", "darwin"), null);
  assert.equal(plan("find . | tail --lines 2", "darwin"), null);
  // Quoted fd flags are decoded before option parsing.
  const fdQuotedOpt = plan('fd "--type" "f"', "linux");
  assert.ok(fdQuotedOpt && fdQuotedOpt.source.op === "tree");
  assert.equal(fdQuotedOpt.source.options.entry_kind, "files");
  // Select-String -LiteralPath preserves literal flag (no glob expansion) and rejects mixing with -Path.
  const slsLit = plan("sls -LiteralPath:'a*.txt' needle");
  assert.equal(slsLit?.targets[0]?.literal, true);
  assert.equal(slsLit?.targets[0]?.wildcard, undefined);
  assert.equal(plan("sls -Path '*.ts' -LiteralPath 'a.ts' needle"), null);
  // PowerShell -or and -and share equal left-to-right precedence: A -or B -and C === (A -or B) -and C.
  const lr = plan("gci | ? { $_.Name -eq 'a' -or $_.Name -eq 'b' -and $_.Extension -eq '.ts' }");
  assert.ok(lr && lr.stages[0]?.op === "where");
  assert.equal(lr.stages[0].predicate.op, "all");
  assert.equal(lr.stages[0].predicate.terms[0].op, "any");

  // Exact .NET month-end clamping for AddMonths / AddYears.
  const ymd = (ms: number) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  assert.equal(ymd(addDotNetMonths(new Date(2024, 0, 31, 12).getTime(), 1)), "2024-02-29");
  assert.equal(ymd(addDotNetMonths(new Date(2023, 0, 31, 12).getTime(), 1)), "2023-02-28");
  assert.equal(ymd(addDotNetMonths(new Date(2024, 2, 31, 12).getTime(), -1)), "2024-02-29");
  assert.equal(ymd(addDotNetMonths(new Date(2024, 1, 29, 12).getTime(), 12)), "2025-02-28");

  // Select-Object, Sort-Object, Format-Table/List, Measure-Object colon forms and parameter-set guards.
  for (const cmd of [
    "gci | select -First:20 -Property:Name,LastWriteTime | ft -AutoSize:$true -Wrap:$true -Force:$true",
    "gci | select -Skip:2 -SkipLast:3 -Unique -ExpandProperty:Name",
    "gci | select -Last:5 -Unique Name, Extension",
    "gci | sort Extension, Name -Descending:$true -Top:10 -Unique -CaseSensitive",
    "gci | sort -Property:Length -Descending:$false -Bottom:5",
    "gci | ft -Property:Name,Length -HideTableHeaders:$true -Wrap",
    "gci | fl -Force -Property:Name,Parent",
    "gci -File | measure -Property:Length -Max -Min -Ave -Sum:$true",
  ]) {
    assert.ok(plan(cmd), cmd);
  }
  for (const bad of [
    "gci | select -First 2 -SkipLast 1",
    "gci | select -Last 2 -SkipLast 1",
    "gci | sort Length -Top 2 -Bottom 2",
    "gci | sort Length -Top 0",
    "gci | sort Length -Bottom 0",
    "gci | fl -AutoSize",
    "gci | fl -Wrap",
    "gci | fl -HideTableHeaders",
    "gci -File | measure Length -Avg",
  ]) {
    assert.equal(plan(bad), null, bad);
  }

  // fd size SI vs IEC, overflow rejection, multiple -t union vs empty intersection, attached flags, time, depth, search-path, strip-cwd-prefix, color.
  const fdSizeSi = plan("fd -S +2k -S -10m", "linux");
  assert.ok(fdSizeSi && fdSizeSi.source.op === "tree");
  assert.equal(fdSizeSi.source.options.min_size, 2000);
  assert.equal(fdSizeSi.source.options.max_size, 10_000_000);
  assert.equal(fdSizeSi.source.options.entry_kind, "files");

  const fdSizeIec = plan("fd --size=+2ki --size=-4mi", "linux");
  assert.ok(fdSizeIec && fdSizeIec.source.op === "tree");
  assert.equal(fdSizeIec.source.options.min_size, 2048);
  assert.equal(fdSizeIec.source.options.max_size, 4 * 1024 * 1024);

  const fdImpossible = plan("fd -td --size=+0b", "linux");
  assert.ok(fdImpossible && fdImpossible.source.op === "tree");
  assert.equal(fdImpossible.source.impossible, true);

  const fdTypes = plan("fd -tf -tl -te", "linux");
  assert.ok(fdTypes && fdTypes.source.op === "tree");
  assert.equal(fdTypes.source.options.empty_only, true);
  assert.deepEqual(fdTypes.source.options.predicate, {
    op: "any",
    terms: [
      { op: "kind", value: "files" },
      { op: "kind", value: "symlinks" },
    ],
  });

  const fdAttached = plan("fd -HI1 -d2 -ejson -F 'a.b'", "linux");
  assert.ok(fdAttached && fdAttached.source.op === "tree");
  assert.equal(fdAttached.source.maxResults, 1);
  assert.equal(fdAttached.source.options.max_depth, 2);
  assert.deepEqual(fdAttached.source.options.extensions, ["json"]);
  assert.equal(fdAttached.source.options.name_regex?.pattern, "a\\.b");

  const fdSearch = plan("fd --search-path=src --search-path tests --min-depth=2 --max-results=5 --color=never", "linux");
  assert.ok(fdSearch && fdSearch.source.op === "tree");
  assert.deepEqual(
    fdSearch.targets.map((t) => t.display),
    ["src", "tests"],
  );
  assert.equal(fdSearch.source.options.min_depth, 2);
  assert.equal(fdSearch.source.maxResults, 5);

  const fdStripNever = plan("fd --strip-cwd-prefix=never", "linux");
  assert.equal(fdStripNever?.targets[0]?.implicit, false);
  const fdStripAlways = plan("fd --strip-cwd-prefix", "linux");
  assert.equal(fdStripAlways?.targets[0]?.implicit, true);

  for (const okFd of [
    "fd --changed-within=2d --changed-before=1h",
    "fd --newer 30min --older 2weeks",
    "fd --changed-after '2025-01-15 10:00:00' --change-older-than @1900000000",
    "fd --change-newer-than 2025-01-15 --color auto",
    "fd --exact-depth=2 -t dir",
  ]) {
    assert.ok(plan(okFd, "linux"), okFd);
  }
  for (const badFd of [
    "fd --size +9999999999999999t",
    "fd --size +10",
    "fd --size +1.5k",
    "fd --color always",
    "fd --color=always",
    "fd -F -g a.ts",
    "fd --exact-depth 1 --max-depth 2",
    "fd --search-path a pat b",
    "fd --strip-cwd-prefix --search-path a",
    "fd --changed-within 10M",
    "fd --changed-within 2025-02-30",
  ]) {
    assert.equal(plan(badFd, "linux"), null, badFd);
  }
  // POSIX double-quoted line continuation (\\\n) fails closed rather than leaking literal backslash+newline.
  assert.equal(plan('find . -name "a\\\nb"', "linux"), null);

  // fd --search-path=~/sub keeps literal ~/sub (Bash/PowerShell do not tilde-expand after =), while space-separated ~/sub expands.
  const fdEqTilde = plan("fd --search-path=~/sub", "linux");
  assert.ok(fdEqTilde && fdEqTilde.source.op === "tree");
  assert.equal(fdEqTilde.targets[0]?.display, "~/sub");
  const fdSpaceTilde = plan("fd --search-path ~/sub", "linux");
  assert.ok(fdSpaceTilde && fdSpaceTilde.source.op === "tree");
  assert.notEqual(fdSpaceTilde.targets[0]?.display, "~/sub");

  // PowerShell treats unquoted leading @word as splatting; fail closed on win32 while accepting quoted or =@ forms.
  assert.equal(plan("fd --changed-within @1700000000", "win32"), null);
  assert.ok(plan("fd --changed-within '@1700000000'", "win32"));
  assert.ok(plan("fd --changed-within=@1700000000", "win32"));
  assert.ok(plan("fd --changed-within @1700000000", "linux"));

  // find -mmin, -ipath, -maxdepth/-mindepth at any position, -empty, -not/!, -o/-or precedence.
  const now = 1_700_000_000_000;
  const f1 = findExpression(["-type", "f", "-mmin", "-5", "-maxdepth", "2"], "linux", now);
  assert.equal(f1.max, 2);
  assert.deepEqual(f1.predicate, {
    op: "all",
    terms: [
      { op: "kind", value: "files" },
      { op: "range", field: "mtime", min: now - 5 * 60_000 + 1 },
      { op: "all", terms: [] },
    ],
  });
  const f2 = findExpression(["-mmin", "+10", "-o", "-ipath", "*test*", "-empty"], "linux", now);
  assert.equal(f2.predicate?.op, "any");
  assert.equal(plan("find . -name '*.ts' -o -name '*.txt' -print", "linux"), null);

  // rg --files flags.
  const rgPlan = plan("rg --files -uuu --no-ignore-vcs --max-depth 3 --iglob '*.ts' --sort path", "linux");
  assert.ok(rgPlan && rgPlan.source.op === "tree");
  assert.equal(rgPlan.source.sortPath, true);
  assert.equal(rgPlan.source.options.respect_gitignore, false);
  assert.equal(rgPlan.source.options.skip_dotfiles, false);
  assert.equal(rgPlan.source.options.max_depth, 3);

  // du -B1 / --block-size=1 uses allocated bytes (apparent_size stays undefined).
  const duAlloc = plan("du -B1 -d2 .", "linux");
  assert.ok(duAlloc && duAlloc.source.op === "du");
  assert.equal(duAlloc.source.unit, 1);
  assert.equal(duAlloc.source.options.apparent_size, undefined);
  assert.equal(duAlloc.source.options.max_depth, 2);
  const duBlockSize = plan("du --block-size=1 --apparent-size --max-depth=1 .", "linux");
  assert.ok(duBlockSize && duBlockSize.source.op === "du");
  assert.equal(duBlockSize.source.unit, 1);
  assert.equal(duBlockSize.source.options.apparent_size, true);

  // head / tail attached and long forms, rejecting +N / -N offsets.
  for (const [cmd, expected] of [
    ["find . | head -n20", { op: "select", first: 20, binary: "head" }],
    ["find . | head --lines=15", { op: "select", first: 15, binary: "head" }],
    ["find . | head --lines 12", { op: "select", first: 12, binary: "head" }],
    ["find . | tail -n7", { op: "select", last: 7, binary: "tail" }],
    ["find . | tail --lines=9", { op: "select", last: 9, binary: "tail" }],
    ["find . | tail --lines 4", { op: "select", last: 4, binary: "tail" }],
  ] as const) {
    assert.deepEqual(plan(cmd, "linux")?.stages[0], expected, cmd);
  }
  for (const bad of [
    "find . | tail -n +2",
    "find . | tail -n+2",
    "find . | tail --lines=+2",
    "find . | head -n -2",
    "find . | head -n-2",
    "find . | head --lines=-2",
  ]) {
    assert.equal(plan(bad, "linux"), null, bad);
  }
});

test("filterProcess terminates child process when an output pipe emits an error", async (t) => {
  const { ChildProcess } = await import("node:child_process");
  const { filterProcess } = await import("../src/terminal/shell-pwsh-render.ts");
  let spawnedChild: InstanceType<typeof ChildProcess> | undefined;
  const proto = ChildProcess.prototype as unknown as { spawn(this: InstanceType<typeof ChildProcess>, ...args: unknown[]): unknown };
  const origSpawn = proto.spawn;
  t.mock.method(proto, "spawn", function (this: InstanceType<typeof ChildProcess>, ...args: unknown[]) {
    const ret = origSpawn.apply(this, args);
    spawnedChild = this;
    setImmediate(() => {
      this.stderr?.destroy(Object.assign(new Error("pipe EIO"), { code: "EIO" }));
    });
    return ret;
  });
  await assert.rejects(
    filterProcess(process.execPath, ["-e", "setInterval(() => {}, 1000)"], process.cwd(), ""),
    /pipe EIO/,
  );
  assert.ok(spawnedChild);
  assert.equal(spawnedChild.killed, true);
  for (let i = 0; i < 40 && spawnedChild.exitCode === null && spawnedChild.signalCode === null; i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(spawnedChild.exitCode !== null || spawnedChild.signalCode !== null, "child process must exit after pipe error");
});

test("unordered head early_stop and omit_metadata pushdown semantics", async (t) => {
  const cwd = await fixture(t);
  await mkdir(join(cwd, ".git"), { recursive: true });
  await mkdir(join(cwd, "dirA"), { recursive: true });
  await mkdir(join(cwd, "dirB"), { recursive: true });
  for (let i = 0; i < 4; i++) {
    await writeFile(join(cwd, "dirA", `a${i}.ts`), `a${i}`);
    await writeFile(join(cwd, "dirB", `b${i}.ts`), `b${i}`);
  }
  const fs = new FsRuntime();
  t.after(() => fs.dispose());
  const calls: { path: string; options: Record<string, unknown> }[] = [];
  const ctx = {
    fs: () => ({
      treeQuery: (path: string, options: Record<string, unknown>, signal?: AbortSignal) => {
        calls.push({ path, options: { ...options } });
        return fs.treeQuery(path, options, signal);
      },
      du: fs.du.bind(fs),
      shellGrep: fs.shellGrep.bind(fs),
    }),
    outputDirectory: cwd,
    allocLogId: () => 1,
    retainLog: () => {},
  };

  const take = (n: number) => (win ? `Select-Object -First ${n}` : `head -n ${n}`);

  if (hasBinary("rg")) {
    calls.length = 0;
    const rgHead = await tryExecuteFastPath(`rg --files | ${take(3)}`, cwd, ctx);
    assert.ok(rgHead);
    assert.equal(rgHead.exit_code, 0);
    assert.equal(rgHead.output.trim().split(/\r?\n/).length, 3);
    assert.equal(calls.at(-1)?.options.early_stop, true);
    assert.equal(calls.at(-1)?.options.omit_metadata, true);

    calls.length = 0;
    const rgSorted = await tryExecuteFastPath(`rg --files --sort path | ${take(3)}`, cwd, ctx);
    assert.ok(rgSorted);
    assert.equal(calls.at(-1)?.options.early_stop, undefined);
    assert.equal(calls.at(-1)?.options.omit_metadata, true);

    // Multi-target early stop: dirA alone has 4 files, so dirB is never queried for first 2.
    calls.length = 0;
    const rgMulti = await tryExecuteFastPath(`rg --files dirA dirB | ${take(2)}`, cwd, ctx);
    assert.ok(rgMulti);
    assert.equal(rgMulti.exit_code, 0);
    assert.equal(rgMulti.output.trim().split(/\r?\n/).length, 2);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.early_stop, true);
  }

  if (hasBinary("fd")) {
    calls.length = 0;
    const fdHead = await tryExecuteFastPath(`fd -t f | ${take(3)}`, cwd, ctx);
    assert.ok(fdHead);
    assert.equal(fdHead.exit_code, 0);
    assert.equal(fdHead.output.trim().split(/\r?\n/).length, 3);
    assert.equal(calls.at(-1)?.options.early_stop, true);
    assert.equal(calls.at(-1)?.options.omit_metadata, true);

    calls.length = 0;
    const fdMax = await tryExecuteFastPath("fd -t f --max-results 2", cwd, ctx);
    assert.ok(fdMax);
    assert.equal(fdMax.exit_code, 0);
    assert.equal(fdMax.output.trim().split(/\r?\n/).length, 2);
    assert.equal(calls.at(-1)?.options.early_stop, true);
    assert.equal(calls.at(-1)?.options.omit_metadata, true);
  }

  if (!win || hasBinary("head")) {
    calls.length = 0;
    const findHead = await tryExecuteFastPath("find dirA -type f | head -n 2", cwd, ctx);
    assert.ok(findHead);
    assert.equal(findHead.exit_code, 0);
    assert.equal(findHead.output.trim().split(/\r?\n/).length, 2);
    assert.equal(calls.at(-1)?.options.early_stop, true);
    assert.equal(calls.at(-1)?.options.omit_metadata, true);
  }

  calls.length = 0;
  const gciNames = await tryExecuteFastPath("Get-ChildItem dirA -Recurse -File -Name", cwd, ctx);
  assert.ok(gciNames);
  assert.equal(calls.at(-1)?.options.omit_metadata, true);

  calls.length = 0;
  const gciMeta = await tryExecuteFastPath("Get-ChildItem dirA -Recurse -File | Select-Object Name, Length", cwd, ctx);
  assert.ok(gciMeta);
  assert.equal(calls.at(-1)?.options.omit_metadata, undefined);
});

test("concurrent Windows no-match diagnostics keep independent AbortSignals and cache resolved strings", { skip: !win }, async (t) => {
  const cwd = await fixture(t);
  const pending: Array<{ signal?: AbortSignal; cb: (err: NodeJS.ErrnoException | null, stdout: string, stderr: string) => void }> = [];
  let execCalls = 0;
  const mockExecFile = t.mock.method(cp, "execFile", ((_bin: string, _args: string[], opts: { signal?: AbortSignal; timeout?: number }, cb: (err: NodeJS.ErrnoException | null, stdout: string, stderr: string) => void) => {
    execCalls++;
    assert.equal(opts.timeout, 5_000);
    pending.push({ signal: opts.signal, cb });
    opts.signal?.addEventListener("abort", () => {
      cb(Object.assign(new Error("aborted"), { name: "AbortError" }), "", "");
    }, { once: true });
    return {} as ReturnType<typeof cp.execFile>;
  }) as unknown as typeof cp.execFile);
  syncBuiltinESMExports();
  t.after(() => { mockExecFile.mock.restore(); syncBuiltinESMExports(); });

  const mod = await import(`../src/terminal/fast-path.ts?no-match-test=${Date.now()}`) as { tryExecuteFastPath: typeof tryExecuteFastPath };
  const fakeFs = () => ({
    treeQuery: async () => ({ entries: [], groups: [], total_matched: 0, truncated: false, error_count: 0 }),
    shellGrep: async () => ({ matches: [], truncated: false, error_count: 0 }),
    du: async () => ({ entries: [], truncated: false, error_count: 0 }),
    shellCulture: async () => ({}),
  }) as unknown as FsRuntime;
  const makeCtx = (signal?: AbortSignal) => ({
    fs: fakeFs,
    signal,
    outputDirectory: cwd,
    allocLogId: () => 1,
    retainLog: () => {},
  });

  const ctl1 = new AbortController();
  const ctl2 = new AbortController();
  const first = mod.tryExecuteFastPath("cmd /c where /r . absent-r1.xyz", cwd, makeCtx(ctl1.signal));
  const second = mod.tryExecuteFastPath("cmd /c where /r . absent-r1.xyz", cwd, makeCtx(ctl2.signal));
  const waitStart = performance.now();
  while (pending.length < 2 && performance.now() - waitStart < 2000) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(execCalls, 2, "concurrent callers must not share an in-flight diagnostic Promise");

  const abortReason = new Error("second-caller-cancelled");
  ctl2.abort(abortReason);
  const secondStart = performance.now();
  await assert.rejects(second, (err) => err === abortReason);
  assert.ok(performance.now() - secondStart < 200, "second caller must abort immediately without waiting for first");

  // Resolve the first caller (matched by its AbortSignal since concurrent async fs steps can finish in either order)
  // and confirm subsequent callers hit the cached string without spawning execFile again.
  const firstEntry = pending.find(entry => entry.signal === ctl1.signal);
  assert.ok(firstEntry, "expected first caller's diagnostic execFile entry");
  firstEntry.cb(Object.assign(new Error("exit 1"), { code: 1 }) as unknown as NodeJS.ErrnoException, "", "INFO: Could not find files.\r\n");
  const firstOut = await first;
  assert.ok(firstOut);
  assert.equal(firstOut.exit_code, 1);
  assert.match(firstOut.output, /INFO: Could not find files/);

  const thirdOut = await mod.tryExecuteFastPath("cmd /c where /r . absent-r1.xyz", cwd, makeCtx());
  assert.ok(thirdOut);
  assert.equal(thirdOut.exit_code, 1);
  assert.match(thirdOut.output, /INFO: Could not find files/);
  assert.equal(execCalls, 2, "resolved diagnostic string must be cached for later callers");
});
