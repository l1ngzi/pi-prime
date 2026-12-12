import assert from "node:assert/strict";
import cp, { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { channel } from "node:diagnostics_channel";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { EOL, homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { planFastPath, tryExecuteFastPath } from "../src/terminal/fast-path.ts";
import { FsBridgeError, FsRuntime, powerShellUiLocale } from "../src/terminal/fs-runtime.ts";
import {
  compareSemver,
  ensureMftService,
  isInteractiveTui,
  isServiceActive,
  probeServiceStatus,
  readTerminalConfig,
  terminalConfigPath,
  type ServiceStatus,
} from "../src/terminal/mft-service.ts";
import { addDotNetMonths, findExpression } from "../src/terminal/shell-predicates.ts";
import {
  field,
  formatDateTimePattern,
  project,
  renderFastObjects,
  type Row,
} from "../src/terminal/shell-render.ts";
import { shellPath, TerminalRuntime } from "../src/terminal/runtime.ts";
import betterTerminal from "../src/terminal/index.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const win = process.platform === "win32";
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
    const p = plan(cmd);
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
async function fixture(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "pi-shell-中文-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, content] of [
    ["alpha.ts", "needle first\nnext\nneedle last\n"],
    ["beta.txt", "quiet\n"],
    ["src/nested.ts", "needle inside\n"],
    ["node_modules/pkg.ts", "ignore me\n"],
    [".dot", "dot\n"],
    [".gitignore", "node_modules/\n"],
    ["empty", ""],
  ]) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), content);
  }
  return dir;
}
function toggle(t: test.TestContext, key: string, value: string | undefined) {
  const original = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  });
}
function hasBinary(name: string) {
  try {
    execFileSync(name, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
test("Windows listings match the real tools for SYSTEM-only files", { skip: !win }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-system-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  for (const [name, flags] of [
    ["system.txt", ["+S", "-A"]],
    ["system-archive.txt", ["+S", "+A"]],
    ["hidden.txt", ["+S", "+H"]],
    ["visible.txt", []],
  ] as const) {
    await writeFile(join(cwd, name), name);
    if (flags.length) execFileSync("attrib.exe", [...flags, join(cwd, name)]);
  }
  await mkdir(join(cwd, "system-dir"));
  execFileSync("attrib.exe", ["+S", join(cwd, "system-dir")]);
  const fs = new FsRuntime();
  t.after(() => fs.dispose());
  const ctx = { fs: () => fs, outputDirectory: cwd, allocLogId: () => 1, retainLog: () => {} };
  const lines = (s: string) => s.trimEnd().split(/\r?\n/).sort();
  for (const [cmd, system, hidden, directory, binary] of [
    ["gci -r -File | select -ExpandProperty FullName", true, false, false],
    ["rg --files", true, false, false, "rg"],
    ["fd -t f", true, false, false, "fd"],
    ["cmd /c dir /s /b", false, false, false],
    ["cmd /c dir /s /b /a-d", true, true, false],
    ["cmd /c dir /s /b /ad", false, false, true],
  ] as const) {
    await t.test(cmd, { skip: binary && !hasBinary(binary) }, async () => {
      const expected = execFileSync(shellPath(), ["-NoProfile", "-NonInteractive", "-Command", cmd], {
        cwd, encoding: "utf8",
      });
      const actual = await tryExecuteFastPath(cmd, cwd, ctx);
      assert.equal(actual?.exit_code, 0);
      assert.deepEqual(lines(actual.output), lines(expected));
      const names = lines(actual.output).map((path) => basename(path));
      assert.equal(names.includes("system.txt"), system);
      assert.equal(names.includes("system-archive.txt"), system);
      assert.equal(names.includes("hidden.txt"), hidden);
      assert.equal(names.includes("system-dir"), directory);
    });
  }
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
  if (hasBinary("fd")) cmds.push("fd -t f -e ts | sort", "fd -a -t d");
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
test("rg matches the installed binary for CRLF and explicit gitignored roots", async t => {
  if (!hasBinary("rg")) return t.skip("rg not installed");
  const cwd = await fixture(t);
  await mkdir(join(cwd, ".git"));
  await writeFile(join(cwd, "mixed.txt"), "needle\r\nother\r\nneedle\n");
  await mkdir(join(cwd, "node_modules", "lib"));
  await writeFile(join(cwd, "node_modules", "lib", "sample.js"), "unique_marker\n");
  toggle(t, "RIPGREP_CONFIG_PATH", undefined);
  toggle(t, "PI_PRIME_FAST_PATH", undefined);
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  for (const cmd of [
    "rg -n unique_marker node_modules",
    "rg -n unique_marker node_modules/lib",
    "rg --files node_modules/lib",
    "rg -n unique_marker .",
    "rg -n --no-ignore unique_marker node_modules",
    "rg -n 'needle$' mixed.txt",
    "rg -n '\\r$' mixed.txt",
    "rg -n -x needle mixed.txt",
    "rg -n -F needle mixed.txt",
    "rg -c 'needle$' mixed.txt",
    // Repeat one file to exercise the context separator without relying on file order.
    "rg -n -C1 needle mixed.txt mixed.txt",
  ]) {
    await t.test(cmd, async () => {
      process.env.PI_PRIME_FAST_PATH = "0";
      const expected = await runtime.exec({ cmd, cwd });
      delete process.env.PI_PRIME_FAST_PATH;
      const actual = await runtime.exec({ cmd, cwd });
      assert.equal(expected.session_id, undefined);
      assert.deepEqual([actual.exit_code, actual.output], [expected.exit_code, expected.output]);
    });
  }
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
test("PowerShell table, list and Math.Round retain distinct double rounding rules", () => {
  const culture = {
    uiLocale: "en-US",
    decimalDigits: 2,
    decimalSeparator: ".",
    shortDate: "M/d/yyyy",
    shortTime: "h:mm tt",
    am: "AM",
    pm: "PM",
  };
  const rows = [2.675, 1.125, 1.375, -1.125, 57 / 1048576].map(
    (length) =>
      project({ kind: "object", props: { Length: length } }, [
        { name: "Raw", field: "Length", divisor: 1 },
        { name: "Rounded", field: "Length", divisor: 1, digits: 2 },
      ])!,
  );
  assert.equal(
    renderFastObjects(rows, [], ".", culture),
    [
      "",
      "  Raw Rounded",
      "  --- -------",
      " 2.67    2.68",
      " 1.12    1.12",
      " 1.38    1.38",
      "-1.12   -1.12",
      " 0.00    0.00",
      "",
      "",
    ].join(EOL),
  );
  assert.equal(
    renderFastObjects(
      rows.slice(-1),
      [
        { op: "format", list: true, hide: false, auto: false, columns: [] },
        { op: "out", string: true },
      ],
      ".",
      culture,
    ),
    ["", "Raw     : 5.43594360351562E-05", "Rounded : 0", "", "", ""].join(EOL),
  );
});
test("PowerShell directory headings follow the selected installation's language resources", async t => {
  const home = await fixture(t);
  const shell = join(home, "pwsh.exe");
  await writeFile(shell, "");
  await mkdir(join(home, "zh-Hans"));
  assert.equal(powerShellUiLocale("zh-CN", shell), "en-US");
  for (const language of ["zh-Hans", "fr", "pt-BR"]) {
    await mkdir(join(home, language), { recursive: true });
    await writeFile(join(home, language, "System.Management.Automation.resources.dll"), "");
  }
  assert.equal(powerShellUiLocale("zh-CN", shell), "zh-Hans");
  assert.equal(powerShellUiLocale("zh-TW", shell), "en-US");
  assert.equal(powerShellUiLocale("fr-CA", shell), "fr");
  assert.equal(powerShellUiLocale("pt-BR", shell), "pt-BR");
});

test(
  "hot PowerShell object pipelines match the real stdout bytes without spawning a formatter",
  { skip: !win },
  async (t) => {
    const cwd = await fixture(t);
    await writeFile(join(cwd, "中文.ts"), "before\nneedle one\nneedle two\nafter\n");
    // GCI displays these siblings in culture order but descends in filesystem order.
    for (const name of ["sub_a", "sub.a"]) {
      await mkdir(join(cwd, "src", name));
      await writeFile(join(cwd, "src", name, "child.txt"), name);
    }
    await writeFile(join(cwd, "src", "长".repeat(61) + ".ts"), "needle " + "中文 ".repeat(48) + "\n");
    await writeFile(join(cwd, "nine.bin"), "x".repeat(9));
    await writeFile(join(cwd, "eleven.bin"), "x".repeat(11));
    await writeFile(join(cwd, "fifty-seven.bin"), "x".repeat(57));
    await mkdir(join(cwd, "empty-dir"));
    await symlink(join(cwd, "node_modules"), join(cwd, "src", "pkg-link"), "junction");
    execFileSync("attrib", ["+H", "+R", join(cwd, "beta.txt")]);
    const logs = await mkdtemp(join(tmpdir(), "pi-render-logs-"));
    t.after(() => rm(logs, { recursive: true, force: true }));
    const fs = new FsRuntime();
    t.after(() => fs.dispose());
    await fs.treeQuery(cwd, { mode: "count", max_depth: 0 });
    let logId = 0;
    const ctx = {
      fs: () => fs,
      maxTokens: 1,
      outputDirectory: logs,
      allocLogId: () => ++logId,
      retainLog: () => {},
    };
    const commands = [
      "gci -r -File | select -ExpandProperty FullName",
      "gci -r -File | select -Skip 2 -First 150000 -ExpandProperty FullName",
      "gci -LiteralPath alpha.ts | select -ExpandProperty FullName",
      "gci -LiteralPath alpha.ts,src | select -ExpandProperty FullName",
      "gci -Recurse -File | select FullName,Length",
      "gci -File | select FullName,Length",
      "gci -Force -File | select -Skip 1 -First 2 -Last 1 Name,Length",
      "gci -File | select Name,@{N='MB';E={$_.Length/1MB}} | sort MB -desc | select -Last 2 MB,Name | ft -HideTableHeaders",
      "gci -File -Filter '*.bin' | select @{N='SizeMB';E={[math]::Round($_.Length/8,2)}},Name | ft -AutoSize",
      "gci -File -Filter '*.bin' | select @{N='MB';E={$_.Length/1MB}},Name | fl | Out-String",
      "gci -File -Filter '*.bin' | select @{N='Ratio';E={$_.Length/1MB}} | select -ExpandProperty Ratio | Sort-Object",
      "gci -File -Filter '*.bin' | select @{N='Ratio';E={$_.Length/8}},Name | sort Ratio | measure Ratio -Sum -Average",
      "gci -File | select -First 1 | fl Name,Length | Out-String",
      "gci | fl Name,Length",
      "gci -File | select Name,Length,FullName,DirectoryName,Extension",
      "gci -File | measure Length -Sum -Average -Minimum -Maximum",
      "gci -File | select Name,Length | sort Length | select -First 3 | measure Length -Average -Sum | ft",
      "gci -Name | measure -Line",
      "gci -File -Force | group Extension -NoElement",
      "gci -Force -File | group Extension -NoElement | sort Count -desc | select -First 2 Count,Name",
      "gci -Directory | % { $n=(gci $_.FullName -r -File | measure Length -Sum).Sum; [pscustomobject]@{Name=$_.Name;Size=$n;MB=[math]::Round($n/1MB,2)} } | sort Size -desc",
      "sls -Path '*.ts' -Pattern needle",
      "sls -Path '*.ts' -Pattern needle -Context 1,1",
      "sls -Path '*.ts' -Pattern needle -Context 1,1 | measure -Line",
      "Set-Location src; sls -LiteralPath '../alpha.ts' -Pattern needle",
      "sls -Path 'src/*.ts' -Pattern needle",
      "sls -Path '*.ts' -Pattern missing",
      "sls -Path '*.ts' -Pattern missing | measure",
      "gci -Recurse -Force",
      "gci -Recurse -File",
      "gci -Recurse -File | ft -AutoSize",
    ];
    const pwsh = shellPath();
    const shellEnv = { ...process.env, NO_COLOR: "1", TERM: "dumb" };
    toggle(t, "PATH", logs);
    const processes = channel("child_process");
    for (const cmd of commands) {
      const expected = execFileSync(
        pwsh,
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", cmd],
        {
          cwd,
          env: shellEnv,
        },
      );
      // Observe child creation itself. A private pwsh renderer never appears as a terminal session.
      let spawns = 0;
      const onChild = () => {
        spawns++;
      };
      processes.subscribe(onChild);
      try {
        const actual = await tryExecuteFastPath(cmd, cwd, ctx);
        assert.equal(spawns, 0, cmd);
        assert.equal(actual?.exit_code, 0, cmd);
        if (expected.length > 4) {
          assert.ok(actual.full_output_path, cmd);
          assert.deepEqual(await readFile(actual.full_output_path), expected, cmd);
        } else assert.equal(actual.output, expected.toString("utf8").replaceAll("\r\n", "\n"), cmd);
      } finally {
        processes.unsubscribe(onChild);
      }
    }
  },
);
test(
  "one native census handles a folder rollup, and reductions stay inside tree_query",
  { skip: !win },
  async (t) => {
    const cwd = await fixture(t);
    const fs = new FsRuntime();
    t.after(() => fs.dispose());
    const ops: string[] = [],
      trees: object[] = [];
    const ctx = {
      fs: () => ({
        treeQuery: (...args: Parameters<FsRuntime["treeQuery"]>) => {
          ops.push("tree");
          trees.push(args[1] ?? {});
          return fs.treeQuery(...args);
        },
        shellGrep: fs.shellGrep.bind(fs),
        du: (...args: Parameters<FsRuntime["du"]>) => {
          ops.push("du");
          return fs.du(...args);
        },
      }),
      outputDirectory: cwd,
      allocLogId: () => 1,
      retainLog: () => {},
    };
    const roll = await tryExecuteFastPath(
      "gci -Directory | % { [PSCustomObject]@{ Name=$_.Name; Size=(gci $_.FullName -r -File | measure Length -Sum).Sum } } | sort Size -desc | select -ExpandProperty Name",
      cwd,
      ctx,
    );
    assert.ok(roll);
    assert.deepEqual(ops, ["du"]);
    assert.equal(roll.output, "src\nnode_modules\n");
    for (const [cmd, mode] of [
      ["(gci -r).Count", "count"],
      ["(gci -r -File | measure Length -Sum).Sum", "measure"],
      [
        "gci -r -File | group Extension -NoElement | sort Count -desc | select -First 2 -ExpandProperty Name",
        "group_ext",
      ],
    ]) {
      assert.ok(await tryExecuteFastPath(cmd, cwd, ctx));
      assert.equal((trees.at(-1) as { mode: string }).mode, mode);
    }
    assert.ok(
      await tryExecuteFastPath(
        "gci -r | sort Length -desc | select -Skip 1 -First 2 -ExpandProperty Name",
        cwd,
        ctx,
      ),
    );
    assert.equal((trees.at(-1) as { limit: number }).limit, 2);
    assert.equal((trees.at(-1) as { skip: number }).skip, 1);
    for (const [first, cap] of [[150_000, 150_003], [2_000_000, 2_000_000]]) {
      const cmd = `gci -r -File | select -Skip 3 -First ${first} -ExpandProperty FullName`;
      assert.ok(await tryExecuteFastPath(cmd, cwd, ctx));
      assert.equal((trees.at(-1) as { max_collect: number }).max_collect, cap);
    }
  },
);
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
test("large grep line counts stay inside the bridge output budget", async (t) => {
  const cwd = await fixture(t);
  await writeFile(join(cwd, "many.log"), "hit\n".repeat(120_000));
  const fs = new FsRuntime();
  t.after(() => fs.dispose());
  let limit: number | undefined;
  const ctx = {
    fs: () => ({
      treeQuery: fs.treeQuery.bind(fs),
      du: fs.du.bind(fs),
      shellGrep: (...args: Parameters<FsRuntime["shellGrep"]>) => {
        limit = args[2]?.limit;
        return fs.shellGrep(...args);
      },
    }),
    outputDirectory: cwd,
    allocLogId: () => 1,
    retainLog: () => {},
  };
  const result = await tryExecuteFastPath("grep -rn hit many.log | wc -l", cwd, ctx);
  assert.equal(limit, 0);
  assert.equal(result?.output.trim(), "120000");
  assert.equal(result?.exit_code, 0);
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
  assert.match(short.output, /output truncated/);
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
  assert.equal((await probeServiceStatus()).supported, win);
});
test("terminal registers only its existing tools and exposes user-only filesystem status", async () => {
  const tools: string[] = [],
    commands: string[] = [];
  let handler!: Function;
  betterTerminal({
    registerTool(t: { name: string }) {
      tools.push(t.name);
    },
    registerCommand(n: string, c: { handler: Function }) {
      commands.push(n);
      handler = c.handler;
    },
    on() {},
  } as unknown as ExtensionAPI);
  assert.deepEqual(tools, ["bash", "powershell", "exec_command", "write_stdin", "terminal_sessions"]);
  assert.deepEqual(commands, ["terminal"]);
  for (const args of ["fs", "fs status"]) {
    let message = "";
    await handler(args, {
      ui: {
        notify: (s: string) => {
          message = s;
        },
      },
    });
    assert.match(message, /parallel/i);
  }
});

test("readTerminalConfig defaults to mftService=true and validates config files", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-prime-term-cfg-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "pi-prime-terminal.json");
  assert.deepEqual(await readTerminalConfig(path), { mftService: true });
  assert.equal(terminalConfigPath({ PI_PRIME_TERMINAL_CONFIG: ` ${path} ` }), path);

  await writeFile(path, JSON.stringify({}));
  assert.deepEqual(await readTerminalConfig(path), { mftService: true });

  await writeFile(path, JSON.stringify({ mftService: false }));
  assert.deepEqual(await readTerminalConfig(path), { mftService: false });

  // Windows PowerShell 5.1 Set-Content -Encoding UTF8 writes a leading UTF-8 BOM.
  await writeFile(path, "\uFEFF" + JSON.stringify({ mftService: false }));
  assert.deepEqual(await readTerminalConfig(path), { mftService: false });

  await writeFile(path, "{bad json");
  await assert.rejects(readTerminalConfig(path), /valid JSON/i);

  await writeFile(path, "[]");
  await assert.rejects(readTerminalConfig(path), /JSON object/i);

  await writeFile(path, JSON.stringify({ mftService: "no" }));
  await assert.rejects(readTerminalConfig(path), /boolean/i);
});

test("compareSemver and isInteractiveTui enforce strict SemVer 2.0 and real-TTY TUI boundaries", () => {
  assert.equal(compareSemver("0.1.8", "0.1.8"), 0);
  assert.equal(compareSemver("v0.1.8", "0.1.8"), 0);
  assert.equal(compareSemver("0.1.8", "0.1.9"), -1);
  assert.equal(compareSemver("0.1.10", "0.1.9"), 1);
  assert.equal(compareSemver("0.1.9-rc.1", "0.1.9"), -1);
  assert.equal(compareSemver("0.1.9-alpha.2", "0.1.9-alpha.10"), -1);
  // Arbitrary-precision numeric prerelease comparison (above Number.MAX_SAFE_INTEGER).
  assert.equal(compareSemver("0.1.9-9007199254740992", "0.1.9-9007199254740993"), -1);
  // Invalid empty identifiers and leading zeros must be rejected (null), never misclassified as older.
  assert.equal(compareSemver("0.1.8-rc..1", "0.1.8"), null);
  assert.equal(compareSemver("0.01.8", "0.1.8"), null);
  assert.equal(compareSemver("0.1.8-01", "0.1.8"), null);
  assert.equal(compareSemver("custom-dev", "0.1.9"), null);

  assert.equal(isInteractiveTui({ hasUI: true, mode: "tui" }, true), true);
  assert.equal(isInteractiveTui({ hasUI: true, mode: "tui" }, false), false);
  assert.equal(isInteractiveTui({ hasUI: true, mode: "rpc" }, true), false);
  assert.equal(isInteractiveTui({ hasUI: false, mode: "tui" }, true), false);
  assert.equal(isInteractiveTui({ hasUI: true, mode: "print" }, true), false);
  assert.equal(isInteractiveTui({ hasUI: true }, true), false);
});

test("ensureMftService auto-installs or updates by default, handles UAC cancel, and guards RPC/multi-user/downgrades", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-prime-mft-auto-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cfgPath = join(dir, "pi-prime-terminal.json");
  const status = (overrides: Partial<ServiceStatus> = {}): ServiceStatus => ({
    supported: true,
    installed: false,
    running: false,
    reachable: false,
    service_state: "absent",
    pipe_error: null,
    supports_ensure: true,
    version: null,
    binary_version: "0.1.9",
    elevated: false,
    pipe: "\\\\.\\pipe\\pi-prime-fs-svc",
    ...overrides,
  });
  const makeCtx = (hasUI: boolean, mode: string | undefined) => {
    const notices: { message: string; level?: string }[] = [];
    return {
      notices,
      ctx: {
        hasUI,
        mode,
        ui: {
          notify(message: string, level?: "info" | "warning" | "error") {
            notices.push({ message, level });
          },
        },
      },
    };
  };

  // Non-Windows, non-UI, RPC mode, non-TTY host, and missing mode skip silently.
  {
    const { ctx, notices } = makeCtx(true, "tui");
    let probed = false;
    assert.equal(
      await ensureMftService(ctx, {
        platform: "linux",
        env: {},
        isTty: true,
        configPath: () => cfgPath,
        probe: async () => {
          probed = true;
          return status();
        },
      }),
      "skipped",
    );
    assert.equal(probed, false);
    assert.deepEqual(notices, []);
  }
  for (const [hasUI, mode, isTty] of [
    [false, "tui", true],
    [true, "tui", false],
    [true, "rpc", true],
    [true, "json", true],
    [true, undefined, true],
  ] as const) {
    const { ctx, notices } = makeCtx(hasUI, mode);
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env: {},
        isTty,
        configPath: () => cfgPath,
        probe: async () => assert.fail("unexpected probe"),
      }),
      "skipped",
    );
    assert.deepEqual(notices, []);
  }

  // Env opt-outs disable silently.
  for (const env of [{ PI_PRIME_FAST_PATH: "0" }, { PI_PRIME_MFT_SERVICE: "0" }]) {
    const { ctx, notices } = makeCtx(true, "tui");
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env,
        isTty: true,
        configPath: () => cfgPath,
        probe: async () => assert.fail("unexpected probe"),
      }),
      "disabled",
    );
    assert.deepEqual(notices, []);
  }

  // Config opt-out disables silently.
  await writeFile(cfgPath, JSON.stringify({ mftService: false }));
  {
    const { ctx, notices } = makeCtx(true, "tui");
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env: {},
        isTty: true,
        configPath: () => cfgPath,
        probe: async () => assert.fail("unexpected probe"),
      }),
      "disabled",
    );
    assert.deepEqual(notices, []);
  }

  // Malformed config warns and does not trigger UAC.
  await writeFile(cfgPath, JSON.stringify({ mftService: 123 }));
  {
    const { ctx, notices } = makeCtx(true, "tui");
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env: {},
        isTty: true,
        configPath: () => cfgPath,
        probe: async () => assert.fail("unexpected probe"),
      }),
      "config_error",
    );
    assert.equal(notices.length, 1);
    assert.equal(notices[0]?.level, "warning");
    assert.ok(notices[0]?.message.includes(cfgPath));
  }

  // Remove config -> default enabled. Current OR newer running service stays silent (never downgrades).
  await rm(cfgPath);
  for (const runningVersion of ["0.1.9", "0.1.10", "0.2.0"]) {
    const { ctx, notices } = makeCtx(true, "tui");
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env: {},
        isTty: true,
        configPath: () => cfgPath,
        probe: async () =>
          status({
            installed: true,
            running: true,
            reachable: true,
            service_state: "running",
            version: runningVersion,
          }),
        install: async () => assert.fail("must not install or downgrade active/newer service"),
      }),
      "active",
    );
    assert.deepEqual(notices, []);
  }

  // Pending / unknown / disabled / other_account / custom / managed=false SCM states must NEVER pop UAC.
  for (const overrides of [
    { installed: true, running: false, reachable: false, service_state: "pending" as const },
    { installed: true, running: false, reachable: false, service_state: "unknown" as const },
    { installed: true, running: false, reachable: false, service_state: "disabled" as const, managed: false },
    { installed: true, running: false, reachable: false, service_state: "other_account" as const, managed: false },
    { installed: true, running: false, reachable: false, service_state: "custom" as const, managed: false },
    { installed: true, running: true, reachable: true, service_state: "running" as const, version: "0.1.8", managed: false },
  ]) {
    const { ctx, notices } = makeCtx(true, "tui");
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env: {},
        isTty: true,
        configPath: () => cfgPath,
        probe: async () => status(overrides),
        install: async () => assert.fail(`must not hijack ${JSON.stringify(overrides)}`),
      }),
      "unreachable",
    );
    assert.equal(notices.length, 1);
    assert.equal(notices[0]?.level, "warning");
  }

  // Multi-user ACL vs transient busy/timeout must NEVER hijack running service and report distinct causes.
  {
    const { ctx, notices } = makeCtx(true, "tui");
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env: {},
        isTty: true,
        configPath: () => cfgPath,
        probe: async () =>
          status({
            installed: true,
            running: true,
            reachable: false,
            service_state: "running",
            pipe_error: "access_denied",
          }),
        install: async () => assert.fail("must not hijack running service owned by another account"),
      }),
      "unreachable",
    );
    assert.match(notices[0]!.message, /another Windows account/i);
    assert.match(notices[0]!.message, /\/terminal fs install/);
  }
  {
    const { ctx, notices } = makeCtx(true, "tui");
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env: {},
        isTty: true,
        configPath: () => cfgPath,
        probe: async () =>
          status({
            installed: true,
            running: true,
            reachable: false,
            service_state: "running",
            pipe_error: "busy",
          }),
        install: async () => assert.fail("must not hijack busy service"),
      }),
      "unreachable",
    );
    assert.match(notices[0]!.message, /temporarily busy/i);
    assert.doesNotMatch(notices[0]!.message, /another Windows account/i);
  }

  // Non-semver custom service version is not auto-clobbered.
  {
    const { ctx, notices } = makeCtx(true, "tui");
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env: {},
        isTty: true,
        configPath: () => cfgPath,
        probe: async () =>
          status({
            installed: true,
            running: true,
            reachable: true,
            service_state: "running",
            version: "0.1.8-rc..1",
          }),
        install: async () => assert.fail("must not overwrite custom/invalid version"),
      }),
      "unreachable",
    );
    assert.equal(notices.length, 1);
    assert.equal(notices[0]?.level, "warning");
  }

  // Not installed -> installs automatically and confirms active.
  {
    const { ctx, notices } = makeCtx(true, "tui");
    let installs = 0;
    let probes = 0;
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env: {},
        isTty: true,
        configPath: () => cfgPath,
        probe: async () => {
          probes++;
          return probes === 1
            ? status()
            : status({
                installed: true,
                running: true,
                reachable: true,
                service_state: "running",
                version: "0.1.9",
              });
        },
        install: async () => {
          installs++;
        },
      }),
      "installed",
    );
    assert.equal(installs, 1);
    assert.equal(probes, 2);
    assert.equal(notices.length, 2);
    assert.match(notices[0]!.message, /Installing Windows NTFS \$MFT service/);
    assert.equal(notices[0]!.level, "info");
    assert.match(notices[1]!.message, /active \(\$MFT \+ USN, v0\.1\.9\)/);
  }

  // Installed but stopped -> starts via ensure binary and confirms active.
  {
    const { ctx, notices } = makeCtx(true, "tui");
    let probes = 0;
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env: {},
        isTty: true,
        configPath: () => cfgPath,
        probe: async () => {
          probes++;
          return probes === 1
            ? status({ installed: true, running: false, reachable: false, service_state: "stopped" })
            : status({
                installed: true,
                running: true,
                reachable: true,
                service_state: "running",
                version: "0.1.9",
              });
        },
        install: async () => {},
      }),
      "installed",
    );
    assert.match(notices[0]!.message, /Starting Windows NTFS \$MFT service/);
  }

  // Outdated running version -> auto-updates.
  {
    const { ctx, notices } = makeCtx(true, "tui");
    let probes = 0;
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env: {},
        isTty: true,
        configPath: () => cfgPath,
        probe: async () => {
          probes++;
          return probes === 1
            ? status({
                installed: true,
                running: true,
                reachable: true,
                service_state: "running",
                version: "0.1.8",
              })
            : status({
                installed: true,
                running: true,
                reachable: true,
                service_state: "running",
                version: "0.1.9",
              });
        },
        install: async () => {},
      }),
      "installed",
    );
    assert.match(notices[0]!.message, /Updating.*0\.1\.8 -> 0\.1\.9/);
    assert.match(notices[1]!.message, /v0\.1\.9/);
  }

  // User clicks Cancel on UAC -> warns clearly with manual config disable instructions.
  {
    const { ctx, notices } = makeCtx(true, "tui");
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env: {},
        isTty: true,
        configPath: () => cfgPath,
        probe: async () => status(),
        install: async () => {
          throw new Error("Error: UAC elevation was cancelled by the user");
        },
      }),
      "cancelled",
    );
    assert.equal(notices.length, 2);
    assert.equal(notices[1]!.level, "warning");
    assert.match(notices[1]!.message, /cancelled/i);
    assert.ok(notices[1]!.message.includes('{"mftService": false}'));
    assert.ok(notices[1]!.message.includes(cfgPath));
  }

  // AbortSignal fired while probing -> skips without triggering UAC or notifying.
  {
    const { ctx, notices } = makeCtx(true, "tui");
    const controller = new AbortController();
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env: {},
        isTty: true,
        configPath: () => cfgPath,
        signal: controller.signal,
        probe: async () => {
          controller.abort();
          return status();
        },
        install: async () => assert.fail("must not pop UAC after abort"),
      }),
      "skipped",
    );
    assert.deepEqual(notices, []);
  }

  // Older native helper binary lacking `--ensure-service` (supports_ensure !== true) warns clearly without spawning it.
  {
    const { ctx, notices } = makeCtx(true, "tui");
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env: {},
        isTty: true,
        configPath: () => cfgPath,
        probe: async () => status({ binary_version: "0.1.8", supports_ensure: false }),
      }),
      "unsupported",
    );
    assert.equal(notices.length, 1);
    assert.equal(notices[0]?.level, "warning");
    assert.match(notices[0]!.message, /does not support automatic Windows \$MFT service setup/i);
  }
});

test("betterTerminal guards RPC/multi-session quit, buffers reload notices, and serializes manual fs commands", async (t) => {
  const mftKey = Symbol.for("pi-prime.terminal.mftAutoInstall");
  const prevState = (globalThis as Record<symbol, unknown>)[mftKey];
  t.after(() => {
    if (prevState === undefined) delete (globalThis as Record<symbol, unknown>)[mftKey];
    else (globalThis as Record<symbol, unknown>)[mftKey] = prevState;
  });

  // Safety net: fail immediately if any real service subprocess escapes the Jiti mock.
  const childProcess = (await import("node:child_process")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const realExecFile = childProcess.execFile;
  const execGuard = t.mock.method(
    childProcess,
    "execFile",
    (...args: Parameters<typeof realExecFile>) => {
      const cliArgs = Array.isArray(args[1]) ? args[1] : [];
      if (cliArgs.some((a) => /^--(?:install|ensure|uninstall|service-status)/.test(String(a)))) {
        throw new Error(`Unexpected real service command in test: ${cliArgs.join(" ")}`);
      }
      return realExecFile(...args);
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    execGuard.mock.restore();
    syncBuiltinESMExports();
  });

  const { createJiti } = await import("jiti");
  const realMftService = await import("../src/terminal/mft-service.ts");
  const events: string[] = [];
  let releaseProbe!: () => void;
  let probePending = new Promise<void>((resolve) => {
    releaseProbe = resolve;
  });
  let releaseInstall!: () => void;
  let installPending = new Promise<void>((resolve) => {
    releaseInstall = resolve;
  });
  let blockProbe = true;
  let blockInstall = false;
  let installed = false;
  let probeCalls = 0;

  const mockProbe = async (): Promise<ServiceStatus> => {
    probeCalls++;
    events.push(`probe:${probeCalls}`);
    if (blockProbe) {
      blockProbe = false;
      await probePending;
    }
    return {
      supported: true,
      installed,
      running: installed,
      reachable: installed,
      service_state: installed ? "running" : "absent",
      pipe_error: null,
      supports_ensure: true,
      version: installed ? "0.1.9" : null,
      binary_version: "0.1.9",
      elevated: false,
      pipe: "\\\\.\\pipe\\pi-prime-fs-svc",
    };
  };
  const mockInstall = async () => {
    events.push("install:start");
    if (blockInstall) await installPending;
    installed = true;
    events.push("install:end");
  };
  const mockUninstall = async () => {
    events.push("uninstall");
    installed = false;
  };
  const mockMftService = {
    ...realMftService,
    createMftServiceController: () =>
      realMftService.createMftServiceController({
        env: {},
        isInteractiveTui: (ctx) => realMftService.isInteractiveTui(ctx, true),
        probeServiceStatus: mockProbe,
        installMftService: mockInstall,
        uninstallMftService: mockUninstall,
        ensureMftService: (ctx, deps) =>
          realMftService.ensureMftService(ctx, {
            ...deps,
            env: {},
            isTty: true,
            configPath: () => join(tmpdir(), `pi-prime-nonexistent-${process.pid}.json`),
            probe: mockProbe,
            install: mockInstall,
          }),
      }),
  };
  const jiti = createJiti(import.meta.url, {
    tryNative: false,
    moduleCache: false,
    virtualModules: {
      "./mft-service.ts": mockMftService,
      [fileURLToPath(new URL("../src/terminal/mft-service.ts", import.meta.url))]: mockMftService,
    },
  });
  const register = await jiti.import<typeof betterTerminal>(
    new URL("../src/terminal/index.ts", import.meta.url).href,
    { default: true },
  );

  const handlers = new Map<string, Function>();
  const commands = new Map<string, Function>();
  register({
    registerTool() {},
    registerCommand(name: string, cmd: { handler: Function }) {
      commands.set(name, cmd.handler);
    },
    on(name: string, handler: Function) {
      handlers.set(name, handler);
    },
  } as unknown as ExtensionAPI);

  const makeSessionCtx = (mode: "tui" | "rpc", sessionManager: object = {}) => {
    const notices: { message: string; level?: string }[] = [];
    return {
      notices,
      ctx: {
        hasUI: true,
        mode,
        sessionManager,
        ui: {
          notify(message: string, level?: "info" | "warning" | "error") {
            notices.push({ message, level });
          },
        },
      },
    };
  };

  // 1. RPC mode must never start auto-install even when hasUI is true.
  delete (globalThis as Record<symbol, unknown>)[mftKey];
  await handlers.get("session_start")!({ reason: "startup" }, makeSessionCtx("rpc").ctx);
  assert.equal(probeCalls, 0);
  assert.equal((globalThis as Record<symbol, unknown>)[mftKey], undefined);

  if (process.platform !== "win32") return;

  // 2a. Manual /terminal fs uninstall while startup probe is still in flight cancels auto-install before install runs.
  delete (globalThis as Record<symbol, unknown>)[mftKey];
  const tuiA = makeSessionCtx("tui", { id: "A" });
  const rpcB = makeSessionCtx("rpc", { id: "B" });
  await handlers.get("session_start")!({ reason: "startup" }, tuiA.ctx);
  // An unrelated RPC session quitting in the same process must NOT abort TUI A's check.
  await handlers.get("session_shutdown")!({ reason: "quit" }, rpcB.ctx);
  assert.ok((globalThis as Record<symbol, unknown>)[mftKey], "RPC quit must not clear TUI A state");

  const uninstallPromise = commands.get("terminal")!("fs uninstall", tuiA.ctx);
  releaseProbe();
  await uninstallPromise;
  assert.ok(!events.includes("install:start"), `startup auto-install raced past manual uninstall: ${events.join(", ")}`);
  assert.ok(events.includes("uninstall"), events.join(", "));
  assert.equal(installed, false);

  // 2b. Manual /terminal fs uninstall while startup install is already running waits for install to finish before uninstalling.
  events.length = 0;
  blockProbe = false;
  blockInstall = true;
  delete (globalThis as Record<symbol, unknown>)[mftKey];
  await handlers.get("session_start")!({ reason: "startup" }, tuiA.ctx);
  for (let i = 0; i < 50 && !events.includes("install:start"); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(events.includes("install:start"), `expected install to start: ${events.join(", ")}`);
  const uninstallAfterInstall = commands.get("terminal")!("fs uninstall", tuiA.ctx);
  await new Promise((r) => setTimeout(r, 25));
  assert.ok(!events.includes("uninstall"), "uninstall must wait for in-flight install to finish");
  releaseInstall();
  await uninstallAfterInstall;
  assert.equal(installed, false);
  assert.ok(events.indexOf("install:end") < events.indexOf("uninstall"), events.join(", "));

  // 2c. Manual /terminal fs install while startup install is in flight reuses the completed install (no double UAC).
  events.length = 0;
  blockInstall = true;
  installPending = new Promise<void>((resolve) => {
    releaseInstall = resolve;
  });
  delete (globalThis as Record<symbol, unknown>)[mftKey];
  await handlers.get("session_start")!({ reason: "startup" }, tuiA.ctx);
  for (let i = 0; i < 50 && !events.includes("install:start"); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const manualInstall = commands.get("terminal")!("fs install", tuiA.ctx);
  releaseInstall();
  await manualInstall;
  assert.equal(events.filter((e) => e === "install:start").length, 1, `duplicate install: ${events.join(", ")}`);
  assert.equal(installed, true);

  // 2d. /reload while startup install is in flight buffers completion notice and flushes it on rebind.
  events.length = 0;
  installed = false;
  blockProbe = false;
  blockInstall = true;
  installPending = new Promise<void>((resolve) => {
    releaseInstall = resolve;
  });
  delete (globalThis as Record<symbol, unknown>)[mftKey];
  const tuiPreReload = makeSessionCtx("tui", { id: "reload" });
  const tuiPostReload = makeSessionCtx("tui", tuiPreReload.ctx.sessionManager);
  await handlers.get("session_start")!({ reason: "startup" }, tuiPreReload.ctx);
  for (let i = 0; i < 50 && !events.includes("install:start"); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  await handlers.get("session_shutdown")!({ reason: "reload" }, tuiPreReload.ctx);
  releaseInstall();
  await (globalThis as Record<symbol, { promise: Promise<unknown> }>)[mftKey]!.promise;
  await handlers.get("session_start")!({ reason: "reload" }, tuiPostReload.ctx);
  assert.ok(
    tuiPostReload.notices.some((n) => /active \(\$MFT \+ USN/.test(n.message)),
    JSON.stringify(tuiPostReload.notices),
  );

  // 2e. /new detaching mid-probe defers auto-install via retryOnBind instead of popping UAC unattached, then completes on rebind.
  events.length = 0;
  installed = false;
  blockProbe = true;
  blockInstall = false;
  probePending = new Promise<void>((resolve) => {
    releaseProbe = resolve;
  });
  delete (globalThis as Record<symbol, unknown>)[mftKey];
  const tuiBeforeNew = makeSessionCtx("tui", { id: "before-new" });
  const tuiAfterNew = makeSessionCtx("tui", { id: "after-new" });
  await handlers.get("session_start")!({ reason: "startup" }, tuiBeforeNew.ctx);
  await handlers.get("session_shutdown")!({ reason: "new" }, tuiBeforeNew.ctx);
  releaseProbe();
  await (globalThis as Record<symbol, { promise: Promise<unknown> }>)[mftKey]!.promise;
  assert.equal(events.includes("install:start"), false, "must not install while detached");
  await handlers.get("session_start")!({ reason: "new" }, tuiAfterNew.ctx);
  await (globalThis as Record<symbol, { promise: Promise<unknown> }>)[mftKey]!.promise;
  assert.equal(events.filter((e) => e === "install:start").length, 1, events.join(", "));
  assert.equal(installed, true);

  // 2f. Concurrent manual `/terminal fs install` calls deduplicate into a single elevation.
  events.length = 0;
  installed = false;
  blockProbe = false;
  blockInstall = true;
  installPending = new Promise<void>((resolve) => {
    releaseInstall = resolve;
  });
  delete (globalThis as Record<symbol, unknown>)[mftKey];
  const m1 = commands.get("terminal")!("fs install", tuiA.ctx);
  const m2 = commands.get("terminal")!("fs install", tuiA.ctx);
  for (let i = 0; i < 50 && !events.includes("install:start"); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  releaseInstall();
  await Promise.all([m1, m2]);
  assert.equal(events.filter((e) => e === "install:start").length, 1, `duplicate manual install: ${events.join(", ")}`);
  assert.equal(installed, true);

  // 2g. Concurrent manual `/terminal fs uninstall` followed by `/terminal fs install` preserves strict FIFO order.
  events.length = 0;
  installed = true;
  blockProbe = true;
  blockInstall = false;
  probePending = new Promise<void>((resolve) => {
    releaseProbe = resolve;
  });
  delete (globalThis as Record<symbol, unknown>)[mftKey];
  await handlers.get("session_start")!({ reason: "startup" }, tuiA.ctx);
  const firstUninstall = commands.get("terminal")!("fs uninstall", tuiA.ctx);
  const thenInstall = commands.get("terminal")!("fs install", tuiA.ctx);
  releaseProbe();
  await Promise.all([firstUninstall, thenInstall]);
  assert.ok(events.includes("uninstall") && events.includes("install:start"), events.join(", "));
  assert.ok(events.indexOf("uninstall") < events.indexOf("install:start"), events.join(", "));
  assert.equal(installed, true);

  // 2h. Fresh TUI startup after previous TUI quit mid-probe runs its own check (never inherits aborted state).
  events.length = 0;
  installed = false;
  blockProbe = true;
  blockInstall = false;
  probePending = new Promise<void>((resolve) => {
    releaseProbe = resolve;
  });
  delete (globalThis as Record<symbol, unknown>)[mftKey];
  const dyingTui = makeSessionCtx("tui", { id: "dying" });
  const freshTui = makeSessionCtx("tui", { id: "fresh" });
  await handlers.get("session_start")!({ reason: "startup" }, dyingTui.ctx);
  await handlers.get("session_shutdown")!({ reason: "quit" }, dyingTui.ctx);
  await handlers.get("session_start")!({ reason: "startup" }, freshTui.ctx);
  releaseProbe();
  await (globalThis as Record<symbol, { promise: Promise<unknown> }>)[mftKey]!.promise;
  assert.equal(events.filter((e) => e === "install:start").length, 1, events.join(", "));
  assert.equal(installed, true);

  // 2i. Once startup auto-install has settled, a later explicit `/terminal fs install` still performs a reinstall.
  await commands.get("terminal")!("fs install", freshTui.ctx);
  assert.equal(events.filter((e) => e === "install:start").length, 2, events.join(", "));
});

test("typed PowerShell properties, DateTime formatting, right-aligned booleans, and fail-closed unknown tokens", () => {
  const mtime = new Date(2026, 2, 5, 9, 7, 4, 321).getTime();
  const dirRow: Row = {
    kind: "entry",
    path: "C:\\work\\sub.a",
    name: "sub.a",
    parent: "C:\\work",
    dir: true,
    length: 0,
    mtime,
    extension: ".a",
    attributes: 16,
  };
  const rootRow: Row = {
    kind: "entry",
    path: "C:\\",
    name: "C:\\",
    parent: "C:\\",
    dir: true,
    length: 0,
    mtime,
    extension: "",
    attributes: 22,
  };
  const fileRow: Row = {
    kind: "entry",
    path: "C:\\work\\index.ts",
    name: "index.ts",
    parent: "C:\\work",
    dir: false,
    length: 42,
    mtime,
    extension: ".ts",
    attributes: 32,
  };
  const dotfileRow: Row = {
    kind: "entry",
    path: "C:\\work\\.gitignore",
    name: ".gitignore",
    parent: "C:\\work",
    dir: false,
    length: 12,
    mtime,
    extension: ".gitignore",
    attributes: 35,
  };
  const noExtRow: Row = {
    kind: "entry",
    path: "C:\\work\\LICENSE",
    name: "LICENSE",
    parent: "C:\\work",
    dir: false,
    length: 100,
    mtime,
    extension: "",
    attributes: 38,
  };
  const linkRow: Row = {
    kind: "entry",
    path: "C:\\work\\junc",
    name: "junc",
    parent: "C:\\work",
    dir: true,
    link: true,
    length: 0,
    mtime,
    extension: "",
    attributes: 1040,
  };
  const unixRow: Row = {
    kind: "entry",
    path: "/work/index.ts",
    name: "index.ts",
    parent: "/work",
    dir: false,
    length: 42,
    mtime,
    extension: ".ts",
  };

  assert.equal(field(dirRow, "PSIsContainer"), true);
  assert.equal(field(fileRow, "PSIsContainer"), false);
  assert.ok(field(fileRow, "LastWriteTime") instanceof Date);
  assert.equal((field(fileRow, "LastWriteTime") as Date).getTime(), mtime);
  assert.deepEqual(field(dirRow, "Parent"), { kind: "dirinfo", path: "C:\\work" });
  assert.equal(field(rootRow, "Parent"), null);
  assert.equal(field(fileRow, "Parent"), null);
  assert.equal(field(dirRow, "Directory"), null);
  assert.equal(field(dirRow, "DirectoryName"), null);
  assert.deepEqual(field(fileRow, "Directory"), { kind: "dirinfo", path: "C:\\work" });
  assert.equal(field(fileRow, "DirectoryName"), "C:\\work");
  assert.equal(field(dirRow, "BaseName"), "sub.a");
  assert.equal(field(fileRow, "BaseName"), "index");
  assert.equal(field(dotfileRow, "BaseName"), "");
  assert.equal(field(noExtRow, "BaseName"), "LICENSE");
  // Mode defers to pwsh so NTFS hardlinks preserve exact `la---` Mode parity.
  assert.equal(field(dirRow, "Mode"), undefined);
  assert.equal(field(fileRow, "Mode"), undefined);
  assert.equal(field(linkRow, "Mode"), undefined);
  assert.equal(field(unixRow, "Mode"), undefined);

  const enCulture = {
    uiLocale: "en-US",
    shortDate: "M/d/yyyy",
    shortTime: "h:mm tt",
    longTime: "h:mm:ss tt",
    am: "AM",
    pm: "PM",
    decimalSeparator: ".",
    decimalDigits: 2,
  };
  const customCulture = {
    uiLocale: "fr-CA",
    shortDate: "yy-MM-dd",
    shortTime: "HH:mm",
    longTime: "HH 'h' mm 'min' ss 's' 'o''clock' \\' t",
    am: "AM",
    pm: "PM",
    decimalSeparator: ",",
    decimalDigits: 2,
  };
  const midnight = new Date(2026, 0, 2, 0, 5, 9);
  assert.equal(formatDateTimePattern(midnight, "M/d/yyyy h:mm:ss tt", enCulture), "1/2/2026 12:05:09 AM");
  // In .NET custom DateTime formats, adjacent single quotes ('o''clock') close/reopen literals (producing oclock), while \' emits a literal apostrophe.
  assert.equal(
    formatDateTimePattern(new Date(mtime), customCulture.shortDate + " " + customCulture.longTime, customCulture),
    "26-03-05 09 h 07 min 04 s oclock ' A",
  );
  // Unknown .NET format tokens must fail closed (return undefined).
  for (const bad of ["MMM d, yyyy", "dddd", "HH:mm:ss.fff", "yyyy gg", "HH:mm zzz", "%d", "HH 'unclosed"]) {
    assert.equal(formatDateTimePattern(midnight, bad, enCulture), undefined, bad);
  }

  const projected = [dirRow, fileRow].map(
    (r) =>
      project(r, [
        { name: "Name", field: "Name" },
        { name: "LastWriteTime", field: "LastWriteTime" },
        { name: "PSIsContainer", field: "PSIsContainer" },
      ])!,
  );
  // Missing longTime, unknown tokens, or non-Gregorian locales (e.g. th-TH Buddhist calendar) fail closed.
  const noLongTime = { ...enCulture, longTime: undefined };
  assert.equal(renderFastObjects(projected, [], ".", noLongTime), undefined);
  assert.equal(renderFastObjects(projected, [], ".", { ...enCulture, longTime: "HH:mm:ss.fff" }), undefined);
  assert.equal(
    renderFastObjects(projected, [], ".", {
      ...enCulture,
      uiLocale: "th-TH",
      shortDate: "d/M/yyyy",
      longTime: "HH:mm:ss",
    }),
    undefined,
  );
  // English UI with non-Gregorian user regional format (e.g. Thai Buddhist calendar) must also fail closed.
  assert.equal(
    renderFastObjects(projected, [], ".", {
      ...enCulture,
      uiLocale: "en-US",
      formatLocale: "th-TH",
      gregorian: false,
      shortDate: "d/M/yyyy",
      longTime: "HH:mm:ss",
    }),
    undefined,
  );

  // Present longTime renders purely in TS with LastWriteTime left-aligned and PSIsContainer right-aligned.
  const rendered = renderFastObjects(projected, [], ".", enCulture);
  assert.equal(
    rendered,
    [
      "",
      "Name     LastWriteTime       PSIsContainer",
      "----     -------------       -------------",
      "sub.a    3/5/2026 9:07:04 AM          True",
      "index.ts 3/5/2026 9:07:04 AM         False",
      "",
      "",
    ].join(EOL),
  );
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
  // Curly quotes (anywhere including inside ASCII quotes), explicit Mode filters, mixed/multi-path rg globs,
  // head/tail on PowerShell objects, Int32 overflow, -not binary precedence, -Line:$false, grep --color, and BSD-unsupported GNU flags fail closed.
  assert.equal(plan("gci | ? { $_.Name -in \u201ca,b\u201d }"), null);
  assert.equal(plan("gci 'hello\u201cworld'"), null);
  assert.equal(plan("gci | ? { $_.Mode -like 'l*' }"), null);
  assert.equal(plan("gci | ? { -not $_.Name -eq 'a' }"), null);
  assert.equal(plan("gci | select -SkipLast 3000000000"), null);
  assert.equal(plan("gci | measure -Line:$false"), null);
  assert.equal(plan("gci | head -n 1"), null);
  assert.equal(plan("find . | Out-String | head -n 1", "linux"), null);
  assert.equal(plan("rg --files -g '!*.ts' -g 'alpha.ts'", "linux"), null);
  assert.equal(plan("rg --files --iglob '!*.ts' --iglob 'alpha.ts'", "linux"), null);
  assert.equal(plan("rg --files -g 'a/*.ts' -g 'b/*.ts'", "linux"), null);
  assert.equal(plan("rg --files -g '*.ts' -g 'b/*.txt'", "linux"), null);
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

test("pushdown never pushes -First/-Last past -Unique or Sort-Object, nor pushes -Top/-Bottom as walker limit", { skip: !win }, async (t) => {
  const cwd = await fixture(t);
  const fs = new FsRuntime();
  t.after(() => fs.dispose());
  const queries: Array<{ limit?: number; tail?: number; skip?: number; sort_by?: string }> = [];
  const ctx = {
    fs: () => ({
      treeQuery: (...args: Parameters<FsRuntime["treeQuery"]>) => {
        queries.push((args[1] ?? {}) as { limit?: number; tail?: number; skip?: number; sort_by?: string });
        return fs.treeQuery(...args);
      },
      shellGrep: fs.shellGrep.bind(fs),
      du: fs.du.bind(fs),
      shellCulture: fs.shellCulture,
    }),
    outputDirectory: cwd,
    allocLogId: () => 1,
    retainLog: () => {},
  };
  for (const cmd of [
    "gci -r -File | select -Unique | select -First 2 -ExpandProperty Name",
    "gci -r -File | select -Unique -First 2 -ExpandProperty Extension",
    "gci -r -File | sort Extension, Name -Descending | select -First 2 -ExpandProperty Name",
    "gci -r -File | sort Length -Top 2 | select -ExpandProperty Name",
    "gci -r -File | sort Length -Bottom 2 | select -ExpandProperty Name",
  ]) {
    queries.length = 0;
    const res = await tryExecuteFastPath(cmd, cwd, ctx);
    assert.ok(res, cmd);
    assert.equal(queries.length, 1, cmd);
    assert.equal(queries[0].limit, undefined, cmd);
    assert.equal(queries[0].tail, undefined, cmd);
  }
});

test("live PowerShell parity for typed properties, zero-spawn LastWriteTime rendering, and extended pipeline syntax", { skip: !win }, async (t) => {
  const cwd = await fixture(t);
  await mkdir(join(cwd, "dirA"), { recursive: true });
  await mkdir(join(cwd, "dirB"), { recursive: true });
  await mkdir(join(cwd, "dir, C"), { recursive: true });
  await writeFile(join(cwd, "dirA", "one.ts"), "1");
  await writeFile(join(cwd, "dirB", "two.TS"), "22");
  await writeFile(join(cwd, "dir, C", "three.txt"), "333");
  await writeFile(join(cwd, "UPPER.TS"), "upper");
  await writeFile(join(cwd, "readonly.txt"), "ro");
  await writeFile(join(cwd, "sysonly.txt"), "sys");
  await writeFile(join(cwd, "hid.txt"), "hid");
  await writeFile(join(cwd, "hidsys.txt"), "hs");
  await writeFile(join(cwd, "long_" + "x".repeat(75) + ".txt"), "long");
  execFileSync("attrib", ["+R", join(cwd, "readonly.txt")]);
  execFileSync("attrib", ["+S", join(cwd, "sysonly.txt")]);
  execFileSync("attrib", ["+H", join(cwd, "hid.txt")]);
  execFileSync("attrib", ["+H", "+S", join(cwd, "hidsys.txt")]);

  const pwsh = shellPath();
  const shellEnv = { ...process.env, NO_COLOR: "1", TERM: "dumb" };
  const liveLongTime = execFileSync(
    pwsh,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "(Get-Culture).DateTimeFormat.LongTimePattern"],
    { cwd, env: shellEnv, encoding: "utf8" },
  ).trim();

  const fs = new FsRuntime();
  t.after(() => fs.dispose());
  await fs.treeQuery(cwd, { mode: "count", max_depth: 0 });
  assert.ok(fs.shellCulture);
  assert.equal(fs.shellCulture.longTime, liveLongTime);
  const cultureWithLongTime = fs.shellCulture;
  const logs = await mkdtemp(join(tmpdir(), "pi-partb-logs-"));
  t.after(() => rm(logs, { recursive: true, force: true }));
  let logId = 0;
  const makeCtx = (culture: typeof fs.shellCulture) => ({
    fs: () => ({
      treeQuery: fs.treeQuery.bind(fs),
      shellGrep: fs.shellGrep.bind(fs),
      du: fs.du.bind(fs),
      shellCulture: culture,
    }),
    maxTokens: 1,
    outputDirectory: logs,
    allocLogId: () => ++logId,
    retainLog: () => {},
  });

  const zeroSpawnCmds = [
    "gci | Select-Object Name, LastWriteTime | Format-Table -AutoSize",
    "gci | Select-Object Parent, Name, LastWriteTime -First 40 | Format-Table -AutoSize",
    "gci | Select-Object Name, PSIsContainer, Length, LastWriteTime | Format-Table -AutoSize",
    "gci | Select-Object -First 3 Name, BaseName, Directory, DirectoryName, Parent, PSIsContainer, LastWriteTime | Format-List",
    "gci -Filter 'long_*.txt' | Select-Object FullName, Name | Format-Table -Wrap",
    "gci -File | Select-Object -First 2 Name, Length | Format-Table -Force -AutoSize:$true -HideTableHeaders:$false",
    "gci -r -File | Where-Object { $_.BaseName -like 'a*' -or $_.Extension -eq '.txt' } | Sort-Object Extension, Name -Descending | Select-Object Name, BaseName",
    "gci | Where-Object { $_.Length -le 0 } | Select-Object -ExpandProperty Name",
    "gci | Where-Object Length -le 0 | Select-Object -ExpandProperty Name",
    "gci | Where-Object { $_.Length -eq 1 } | Select-Object -ExpandProperty Name",
    "gci -File | Where-Object { $_.Name -eq 'alpha.ts' -or $_.Name -eq 'beta.txt' -and $_.Extension -eq '.txt' } | Select-Object -ExpandProperty Name",
    "gci | Where-Object { $_.PSIsContainer } | Select-Object Parent, Name | Format-Table -AutoSize",
    "gci | Where-Object { -not $_.PSIsContainer } | Select-Object Name, Directory | Format-Table -AutoSize",
    "gci | Where-Object { $_.PSIsContainer -eq $false } | Select-Object -ExpandProperty BaseName",
    "gci | Where-Object PSIsContainer | Select-Object -ExpandProperty Name",
    "gci | Where-Object -Not PSIsContainer | Select-Object -ExpandProperty Name",
    "gci -File -Force | Where-Object { $_.Extension -cin '.ts', '.txt' } | Sort-Object Name | Select-Object -ExpandProperty Name",
    "gci -File -Force | Where-Object { $_.Extension -cnotin @('.ts', '.txt') } | Sort-Object Name | Select-Object -ExpandProperty Name",
    "gci -File | Where-Object { $_.LastWriteTime -gt (Get-Date).AddMinutes(-60) } | Sort-Object Name | Select-Object -ExpandProperty Name",
    "gci -File | Where-Object { $_.LastWriteTime -gt (Get-Date).AddMonths(-1) } | Sort-Object Name | Select-Object -ExpandProperty Name",
    "gci -File | Select-Object -ExpandProperty Extension -Unique",
    "gci -File | Select-Object Extension -Unique",
    "gci -File | Select-Object -SkipLast 2 -ExpandProperty Name",
    "gci -File | Select-Object -Skip:1 -SkipLast:2 -Property:Name,BaseName",
    "gci -File | Sort-Object Extension, Name -Descending | Select-Object -ExpandProperty Name",
    "gci -File | Sort-Object Extension -Unique | Select-Object -ExpandProperty Name",
    "gci -File | Sort-Object Extension -Unique -CaseSensitive | Select-Object -ExpandProperty Name",
    "gci -File | Sort-Object Length -Top:2 | Select-Object -ExpandProperty Name",
    "gci -File | Sort-Object Length -Bottom:2 | Select-Object -ExpandProperty Name",
    "gci -File | Sort-Object Length -Descending:$true -Top:2 | Select-Object -ExpandProperty Name",
    "gci -File | Sort-Object Length -Descending:$false -Bottom:2 | Select-Object -ExpandProperty Name",
    "gci -File | Measure-Object -Property:Length -Max -Min -Ave",
    "gci -Recurse:$false -File:$false -Force:$false -Name",
    "gci -Recurse:$true -Depth:1 -File:$true -ErrorAction:SilentlyContinue -Name",
    "gci -ad -Name",
    "gci -af -Name",
    "gci -ah -Name",
    "gci -as -Name",
    "gci -Attributes Hidden -Name",
    "gci -Attributes !Directory+Hidden -Name",
    "gci -Attributes Hidden,System -Name",
    "gci -Attributes ReadOnly -Name",
    "gci -Attributes Directory -Name",
    "gci dirA, dirB | Select-Object -ExpandProperty Name",
    "gci 'dir, C' | Select-Object -ExpandProperty Name",
  ];

  const processes = channel("child_process");
  const ctxZero = makeCtx(cultureWithLongTime);
  for (const cmd of zeroSpawnCmds) {
    const expected = execFileSync(pwsh, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", cmd], {
      cwd,
      env: shellEnv,
    });
    let spawns = 0;
    const onChild = () => {
      spawns++;
    };
    processes.subscribe(onChild);
    try {
      const actual = await tryExecuteFastPath(cmd, cwd, ctxZero);
      if (!cmd.includes("LastWriteTime") || fs.shellCulture.gregorian !== false) {
        assert.equal(spawns, 0, `expected zero pwsh spawns for: ${cmd}`);
      }
      assert.equal(actual?.exit_code, 0, cmd);
      if (expected.length > 4) {
        assert.ok(actual.full_output_path, cmd);
        assert.deepEqual(await readFile(actual.full_output_path), expected, cmd);
      } else {
        assert.equal(actual.output, expected.toString("utf8").replaceAll("\r\n", "\n"), cmd);
      }
    } finally {
      processes.unsubscribe(onChild);
    }
  }

  // When culture.longTime is absent, Date display cleanly falls back to pwsh with 100% live parity.
  const fallbackCmd = "gci | Select-Object Name, LastWriteTime | Format-Table -AutoSize";
  const expectedFallback = execFileSync(
    pwsh,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", fallbackCmd],
    { cwd, env: shellEnv },
  );
  const actualFallback = await tryExecuteFastPath(
    fallbackCmd,
    cwd,
    makeCtx({ ...fs.shellCulture, longTime: undefined }),
  );
  assert.equal(actualFallback?.exit_code, 0);
  assert.ok(actualFallback?.full_output_path);
  assert.deepEqual(await readFile(actualFallback.full_output_path), expectedFallback);

  // Live parity for R1/R2 edge cases that cleanly defer to pwsh: Unicode \w & \a regex, NTFS hardlink Mode,
  // DirectoryInfo -eq string, Unicode NFC/NFD -ceq, Select-Object Directory | ExpandProperty,
  // projected + unprojected sub-ms LastWriteTime ties, and -Attributes !Hidden,Archive.
  await writeFile(join(cwd, "中文测试.txt"), "cn");
  await writeFile(join(cwd, "caf\u00e9.txt"), "cafe");
  await writeFile(join(cwd, "a.txt"), "a");
  execFileSync(pwsh, [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    `New-Item -ItemType HardLink -Path '${join(cwd, "hardlink.txt")}' -Target '${join(cwd, "readonly.txt")}' | Out-Null; ` +
      `$t0 = [datetime]::new(2025, 1, 15, 0, 0, 0, [DateTimeKind]::Local); ` +
      `Set-Content '${join(cwd, "tie_a.txt")}' 'a'; Set-Content '${join(cwd, "tie_b.txt")}' 'b'; ` +
      `(Get-Item '${join(cwd, "tie_a.txt")}').LastWriteTime = $t0.AddTicks(1000); ` +
      `(Get-Item '${join(cwd, "tie_b.txt")}').LastWriteTime = $t0.AddTicks(5000)`,
  ]);
  for (const edgeCmd of [
    "gci -File | Where-Object { $_.BaseName -match '^\\w+$' } | Sort-Object Name | Select-Object -ExpandProperty Name",
    "gci -File | Where-Object { $_.BaseName -match '^\\a$' } | Select-Object -ExpandProperty Name",
    `gci -File | Where-Object { $_.Directory -eq '${cwd}' } | Select-Object -ExpandProperty Name`,
    "gci -File | Where-Object { $_.BaseName -ceq 'cafe\u0301' } | Select-Object -ExpandProperty Name",
    "gci -Attributes '!Hidden,Archive' -Name",
    "gci -Filter 'hardlink.txt' | Select-Object Name, Mode",
    "gci -File | Select-Object -First 1 Directory | Select-Object -ExpandProperty Directory",
    "gci -Filter 'tie_*.txt' | Sort-Object LastWriteTime -Descending -Top 1 | Select-Object -ExpandProperty Name",
    "gci -Filter 'tie_*.txt' | Select-Object Name, LastWriteTime | Sort-Object LastWriteTime -Descending -Top 1 | Select-Object -ExpandProperty Name",
    "gci -Filter 'tie_*.txt' | Select-Object LastWriteTime -Unique | Measure-Object",
    "gci -Filter 'tie_*.txt' | Select-Object Name, LastWriteTime | Select-Object LastWriteTime -Unique | Measure-Object",
  ]) {
    const exp = execFileSync(pwsh, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", edgeCmd], {
      cwd,
      env: shellEnv,
    });
    const act = await tryExecuteFastPath(edgeCmd, cwd, ctxZero);
    assert.equal(act?.exit_code, 0, edgeCmd);
    if (exp.length > 4) {
      assert.ok(act.full_output_path, edgeCmd);
      assert.deepEqual(await readFile(act.full_output_path), exp, edgeCmd);
    } else {
      assert.equal(act.output, exp.toString("utf8").replaceAll("\r\n", "\n"), edgeCmd);
    }
  }
});

test("live parity for extended fd, rg --files, find, du, and head/tail syntax", async (t) => {
  const cwd = await fixture(t);
  await mkdir(join(cwd, ".git"), { recursive: true });
  await mkdir(join(cwd, "empty-dir"), { recursive: true });
  await mkdir(join(cwd, "dirA"), { recursive: true });
  await mkdir(join(cwd, "dirB"), { recursive: true });
  await mkdir(join(cwd, ".hdir"), { recursive: true });
  await writeFile(join(cwd, ".hdir", "inside.ts"), "hidden-dir");
  await writeFile(join(cwd, ".dot.ts"), "dotfile-ts");
  await writeFile(join(cwd, "dirA", "sub.ts"), "sub-content");
  await writeFile(join(cwd, "dirA-file.ts"), "dash-content");
  await writeFile(join(cwd, "dirA0.ts"), "zero-content");
  await writeFile(join(cwd, "dirB", "Other.TXT"), "other-content");
  await writeFile(join(cwd, "a.b.txt"), "fixed-match");
  await writeFile(join(cwd, "axb.txt"), "regex-only");
  const oldTime = new Date(Date.now() - 20 * 60_000);
  await utimes(join(cwd, "beta.txt"), oldTime, oldTime);

  toggle(t, "PI_PRIME_FAST_PATH", undefined);
  let unix = !win;
  if (win) {
    const git = execFileSync("where.exe", ["git"], { encoding: "utf8" }).trim().split(/\r?\n/)[0];
    const utils = resolve(dirname(git), "../usr/bin");
    if (existsSync(join(utils, "find.exe"))) {
      toggle(t, "PATH", utils + delimiter + process.env.PATH);
      toggle(t, "MSYS", "noglob");
      unix = true;
    }
  }
  const r = new TerminalRuntime();
  t.after(() => r.dispose());

  const cmds: string[] = [];
  if (hasBinary("fd")) {
    cmds.push(
      "fd -S +5b -S -30b | sort",
      "fd --size=+10b | sort",
      "fd -S -0b | sort",
      "fd -t d --size +0b",
      "fd -t f -t e | sort",
      "fd -t d -t e | sort",
      "fd -t e | sort",
      "fd -tf -td | sort",
      "fd --changed-within=5m -t f | sort",
      "fd --changed-before=5m -t f | sort",
      "fd --newer 2020-01-01 -t f | sort",
      "fd --older 2020-01-01 -t f | sort",
      "fd --changed-within '@1700000000' -t f | sort",
      "fd --changed-within=@1700000000 -t f | sort",
      "fd --min-depth=2 | sort",
      "fd --exact-depth=1 | sort",
      "fd --exact-depth 2 | sort",
      "fd -F a.b | sort",
      "fd -F A.B",
      "fd --search-path dirA --search-path dirB | sort",
      "fd --strip-cwd-prefix=always | sort",
      "fd --strip-cwd-prefix=auto | sort",
      "fd --strip-cwd-prefix=never | sort",
      "fd --strip-cwd-prefix | sort",
      "fd --color never -tf | sort",
      "fd --color=auto -td | sort",
      "fd -d2 -ets | sort",
      "fd -HI1 | wc -l",
      "fd --max-results=2 | wc -l",
    );
  }
  if (hasBinary("rg")) {
    cmds.push(
      "rg --files -u | sort",
      "rg --files -uu | sort",
      "rg --files -uuu | sort",
      "rg --files --no-ignore-vcs | sort",
      "rg --files --max-depth 1 | sort",
      "rg --files --iglob '*.ts' | sort",
      "rg --files --sort path",
      "rg --files --sort=path",
    );
  }
  if (unix) {
    cmds.push(
      "find . -type f -mmin -5 | sort",
      "find . -type f -mmin +5 | sort",
      "find . -ipath '*dirb*' | sort",
      "find . -type f -maxdepth 1 | sort",
      "find . -empty | sort",
      "find . -not -name '*.ts' -type f | sort",
      "find . -type f -name '*.ts' -o -name '*.TXT' | sort",
      "find . -type f | sort | head -n2",
      "find . -type f | sort | tail -n2",
    );
    if (process.platform !== "darwin") {
      cmds.push(
        "du --apparent-size -B1 alpha.ts",
        "du --apparent-size --block-size=1 alpha.ts",
        "du -b -a --exclude=node_modules --max-depth=1 . | sort",
        "find . -type f | sort | head --lines=2",
        "find . -type f | sort | head --lines 2",
        "find . -type f | sort | tail --lines=2",
        "find . -type f | sort | tail --lines 2",
      );
    }
  }

  for (const cmd of cmds) {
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
      assert.equal(shellOpened, false, `expected native execution: ${cmd}`);
      assert.deepEqual([actual.output, actual.exit_code], [baseline.output, baseline.exit_code], cmd);
    });
  }
});

test("ensureMftService restarts same-version service when configured_strict_acl is pending live restart", async () => {
  const pending: ServiceStatus = {
    supported: true,
    installed: true,
    running: true,
    reachable: true,
    service_state: "running",
    supports_ensure: true,
    managed: true,
    strict_acl: false,
    configured_strict_acl: true,
    live_strict_acl: false,
    version: "0.1.11",
    binary_version: "0.1.11",
    elevated: false,
    pipe: "\\\\.\\pipe\\pi-prime-fs-mft-v1",
  };
  assert.equal(isServiceActive(pending), false);
  let installs = 0;
  const notices: string[] = [];
  const outcome = await ensureMftService(
    { hasUI: true, mode: "tui", ui: { notify: (m) => notices.push(m) } },
    {
      platform: "win32",
      isTty: true,
      readConfig: async () => ({ mftService: true }),
      probe: async () =>
        installs === 0 ? pending : { ...pending, strict_acl: true, live_strict_acl: true },
      install: async () => {
        installs++;
      },
    },
  );
  assert.equal(installs, 1);
  assert.equal(outcome, "installed");
  assert.ok(notices.some((n) => n.includes("active")));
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

test("PowerShell multiline continuations, parameter prefixes, FilterScript, Value, Out-String -Width, BaseName pushdown, and multi-target First budget", async (t) => {
  const plan = (cmd: string) => planFastPath(cmd, "D:\\", "win32");

  // Multiline pipeline, multiline scriptblock, and PowerShell backtick continuation.
  for (const okCmd of [
    'Get-ChildItem D:\\ -Recurse -Depth 3 -Directory -ErrorAction SilentlyContinue |\n  Where-Object { $_.Name -match\n "sovits|SoVITS|cosyvoice" } |\n  Select-Object -First 10 FullName',
    'Get-ChildItem D:\\ -Recurse -Depth 3 -Directory `\r\n  | Where-Object {\r\n    $_.Name -match "sovits" -or\r\n    $_.BaseName -match "cosyvoice"\r\n  } | Select-Object -First 10 FullName',
    'Get-ChildItem D:\\ -Rec -Dep 3 -Dir -EA SilentlyContinue | Where-Object -FilterScript { $_.Name -match "sovits" } | Select-Object -First 10 -Expand FullName',
    'Get-ChildItem D:\\ -Rec -Dep 3 -Dir | Where-Object -Filter:{ $_.Name -match "sovits" } | Select-Object -First 10 -Prop FullName | Format-Table -Auto | Out-String -Width 300',
    'Get-ChildItem D:\\ -Dep 2 -Dir | Where-Object -Prop Name -Match -Val "sovits" | Select-Object -First 5 FullName | Out-String -Wi 200',
    'Get-ChildItem D:\\ -Dep 2 -Dir | Where-Object Name -Match -Value "sovits" | Select-Object -First 5 FullName',
    'Get-ChildItem D:\\ -Dep 2 -File | Group-Object -NoEl -Prop Extension | Sort-Object -Desc Count | Select-Object -First 5 Name, Count | Format-Table -Hide',
  ]) {
    assert.ok(plan(okCmd), `expected plan for: ${okCmd}`);
  }

  // Fail-closed ambiguous/duplicate/unsupported parameters and non-continuation newlines.
  for (const badCmd of [
    "Get-ChildItem D:\\ -Fil '*.ts'", // ambiguous -File / -Filter
    "Get-ChildItem D:\\ -Re", // ambiguous -ReadOnly / -Recurse
    "Get-ChildItem D:\\ -Dir -Directory", // duplicate canonical parameter
    "Get-ChildItem D:\\ -Rec -Recurse", // duplicate canonical parameter
    "Get-ChildItem D:\\ -Follow", // unsupported -FollowSymlink
    "Get-ChildItem D:\\ | Select-Object -Ex FullName", // ambiguous -ExcludeProperty / -ExpandProperty
    "Get-ChildItem D:\\ | Select-Object -Excl FullName", // unsupported -ExcludeProperty
    "Get-ChildItem D:\\ | Select-Object -Sk 1", // ambiguous -Skip / -SkipIndex / -SkipLast
    'Get-ChildItem D:\\ | Where-Object -Property -Property Name -Match "a"', // duplicate -Property
    "Get-ChildItem D:\\ | Out-String -W 200", // ambiguous -WarningAction / -Width
    "Get-ChildItem D:\\ | Out-String -Width 1", // below minimum width 2
    'Get-ChildItem D:\\ -Dir ` \n  | Select-Object -First 5 FullName', // trailing space after backtick
    'Get-ChildItem -Path src`\n  -File | Select-Object -First 1 -ExpandProperty Name', // attached backtick-LF inside token
    'Get-ChildItem -Path src`\r\n  -File | Select-Object -First 1 -ExpandProperty Name', // attached backtick-CRLF inside token
    "Get-ChildItem src -a Directory -Name", // ambiguous -a (-Attributes vs -ad/-af/-ah/-ar/-as)
    "Get-ChildItem D:\\ -File | Where-Object Name -eq -Value -Verbose | Measure-Object", // unquoted switch after -Value
    "Get-ChildItem D:\\ -File | Where-Object Name -eq -Value \u2013Verbose | Measure-Object", // Unicode en-dash switch after -Value (R2-024)
    "Get-ChildItem D:\\ -File | Where-Object Name -like -Value -? | Measure-Object", // bare -? triggers help (R2-025)
    "Get-ChildItem D:\\ -File | Where-Object Name -eq -Value 001 | Measure-Object", // unquoted numeric literal (R2-023)
    "Get-ChildItem D:\\ -File | Where-Object Name -eq -Value 0x10 | Measure-Object", // unquoted hex literal (R2-023)
    "Get-ChildItem D:\\ -File | Where-Object Name -in 'a',001 | Measure-Object", // unquoted numeric in comma list (R2-023)
    "Get-ChildItem D:\\ -Filt '*.*'", // Win32 DOS *.* matches extensionless files (R2-003)
    "Get-ChildItem D:\\ -Filt -Force", // unquoted switch after -Filt (R2-017)
    "Get-ChildItem D:\\ -File | Where-Object Name -eq -Verbose", // unquoted switch as positional -Value
    'Get-ChildItem D:\\ | Where-Object { $_.Name -match "a"\n $_.Name -match "b" }', // two expressions
    "Get-ChildItem D:\\\nGet-ChildItem C:\\", // two statements
  ]) {
    assert.equal(plan(badCmd), null, `expected fail-closed null for: ${badCmd}`);
  }

  // Predicate pushdown allowlist: BaseName & pure ASCII literal alternation push; .NET escapes, class subtraction, Rust set ops & non-ASCII stay deferred.
  const { canPushPredicate } = await import("../src/terminal/shell-predicates.ts");
  const { wherePredicate } = await import("../src/terminal/shell-predicates.ts");
  assert.equal(canPushPredicate(wherePredicate(['{ $_.BaseName -match "sovits|cosyvoice" }'], "win32"), "ps_dirs"), true);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.Name -match "^a.*z$" }'], "win32"), "ps_dirs"), true);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.Name -match "^\\w+$" }'], "win32"), "ps_dirs"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.Name -match "(?i)sovits" }'], "win32"), "ps_dirs"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.Name -match "中文" }'], "win32"), "ps_dirs"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.Name -eq "café" }'], "win32"), "ps_files"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.BaseName -cmatch "^[a-z-[aeiou]]+$" }'], "win32"), "ps_files"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.BaseName -cmatch "[a&&b]" }'], "win32"), "ps_files"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.BaseName -cmatch "[a--b]" }'], "win32"), "ps_files"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.BaseName -cmatch "[a~~b]" }'], "win32"), "ps_files"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.BaseName -cmatch "^a++$" }'], "win32"), "ps_files"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.BaseName -cmatch "^s++r" }'], "win32"), "ps_files"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.BaseName -cmatch "a{1,2}+" }'], "win32"), "ps_files"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.BaseName -cmatch "a???" }'], "win32"), "ps_files"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.BaseName -cmatch "^a+?z$" }'], "win32"), "ps_files"), true);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.BaseName -like "**/tree.rs" }'], "win32"), "ps_files"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.BaseName -like "[!a]*" }'], "win32"), "ps_files"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.BaseName -like "{a,b}" }'], "win32"), "ps_files"), false);
  // Non-standard ASCII case-folding locales (tr-TR, az-Latn-AZ, cu-RU, en-US-POSIX) must not push case-insensitive predicates (R2-001/R2-002/R2-022).
  assert.equal(canPushPredicate(wherePredicate(['{ $_.Name -match "^image$" }'], "win32"), "ps_files", "tr-TR"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.Name -like "*ile*" }'], "win32"), "ps_files", "tr-TR"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.Name -cmatch "^image$" }'], "win32"), "ps_files", "tr-TR"), true);

  if (!win) return;

  // Live parity against real pwsh for multiline, prefixes, BaseName pushdown, multi-target lazy First,
  // Out-String -Width, and Unicode/regex/wildcard/exact parity.
  const cwd = await fixture(t);
  await mkdir(join(cwd, "dirA", "sub_sovits"), { recursive: true });
  await mkdir(join(cwd, "dirA", "nested", "hit_cosyvoice"), { recursive: true });
  await mkdir(join(cwd, "dirB", "hit_indextts"), { recursive: true });
  await mkdir(join(cwd, "dirB", "dir.v1"), { recursive: true });
  await mkdir(join(cwd, "dirB", "深度伪造音频"), { recursive: true });
  await mkdir(join(cwd, "dirU"), { recursive: true });
  await writeFile(join(cwd, "dirA", ".env"), "env");
  await writeFile(join(cwd, "dirA", "a.b.txt"), "ab");
  await writeFile(join(cwd, "dirA", "a.txt"), "vowel");
  await writeFile(join(cwd, "dirA", "b.txt"), "consonant");
  await writeFile(join(cwd, "dirB", "\u{1F600}"), "emoji");
  await writeFile(join(cwd, "dirU", "\u017F_longs.txt"), "longs");
  await writeFile(join(cwd, "dirU", "caf\u00E9"), "cafe");
  await writeFile(join(cwd, "dirU", "\u7532"), "hanzi");
  await writeFile(join(cwd, "dirU", "x"), "ascii1");
  await writeFile(join(cwd, "dirU", "a\u00ADb.txt"), "shy");
  await writeFile(join(cwd, "dirU", "X\u2028Y"), "lsep");
  await writeFile(join(cwd, "dirU", "1"), "one");
  await writeFile(join(cwd, "dirU", "001"), "z001");

  toggle(t, "PI_PRIME_FAST_PATH", undefined);
  const r = new TerminalRuntime();
  t.after(() => r.dispose());

  const nativeCases = [
    'Get-ChildItem . -Recurse -Depth 3 -Directory -ErrorAction SilentlyContinue |\n  Where-Object { $_.Name -match\n "sovits|SoVITS|cosyvoice|indextts" } |\n  Select-Object -First 2 FullName',
    'Get-ChildItem . -Rec -Dep 3 -Dir `\r\n  | Where-Object -FilterScript { $_.Name -match "sovits|cosyvoice|indextts" } | Select-Object -First 2 -Expand FullName',
    'Get-ChildItem . -Rec -Dep 3 -Dir | Where-Object -Prop Name -Match -Val "sovits|cosyvoice" | Select-Object -First 2 -Prop FullName | Format-Table -Auto | Out-String -Width 300',
    'Get-ChildItem dirA, dirB -Rec | Where-Object { $_.BaseName -match "^(a\\.b|dir\\.v1)$" } | Select-Object -First 5 FullName',
    'Get-ChildItem dirA, dirB -Rec -Dir | Where-Object { $_.Name -match "sovits|cosyvoice|indextts" } | Select-Object -Skip 1 -First 2 FullName',
    // Lazy multi-target -First: dirA satisfies -First 1, so missing_nope is never touched and exit code stays 0.
    'Get-ChildItem dirA, missing_nope -Rec -Dir -EA SilentlyContinue | Where-Object { $_.Name -match "sovits|cosyvoice" } | Select-Object -First 1 FullName',
    // Pure ASCII dot, .* and negated classes stay on native fast path (R1-008/R1-009).
    'Get-ChildItem dirA -File | Where-Object { $_.BaseName -cmatch "^.$" } | Select-Object -Expand FullName',
    'Get-ChildItem dirA -File | Where-Object { $_.Name -match "^a.*t$" } | Select-Object -Expand FullName',
    'Get-ChildItem dirA -File | Where-Object { $_.BaseName -cmatch "^[^a]$" } | Select-Object -Expand FullName',
    'Get-ChildItem dirA -File | Where-Object BaseName -like "a?b" | Select-Object -Expand FullName',
    "Get-ChildItem dirA -File | Where-Object Name -eq -Value '-Verbose' | Measure-Object",
    // CJK directories and emoji present in directory do not break literal alternation native execution.
    'Get-ChildItem dirB | Where-Object { $_.Name -match "indextts" } | Select-Object -Expand FullName',
  ];
  for (const cmd of nativeCases) {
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
    assert.equal(shellOpened, false, `expected native execution: ${cmd}`);
    assert.deepEqual([actual.output, actual.exit_code], [baseline.output, baseline.exit_code], cmd);
  }

  // Fail-closed parity cases: Unicode wildcards/exact/case-fold/surrogates, .NET class subtraction,
  // Rust set operators, Out-String narrow heading wrap, attached backtick-newline, alias ambiguity, and -Value -Verbose.
  for (const cmd of [
    'Get-ChildItem dirU -File | Where-Object { $_.Name -match "^s" } | Select-Object -Expand FullName',
    'Get-ChildItem dirB -File | Where-Object { $_.Name -cmatch "^.$" } | Select-Object -Expand FullName',
    "Get-ChildItem dirU -File | Where-Object BaseName -CLike 'caf?' | Select-Object -Expand FullName",
    "Get-ChildItem dirU -File | Where-Object BaseName -like '?' | Select-Object -Expand FullName",
    "Get-ChildItem dirU -File | Where-Object BaseName -ceq 'ab' | Select-Object -Expand FullName",
    "Get-ChildItem dirU -File | Where-Object BaseName -eq 'ab' | Select-Object -Expand FullName",
    "Get-ChildItem dirA -File | Where-Object BaseName -cmatch '^[a-z-[aeiou]]+$' | Select-Object -Expand FullName",
    "Get-ChildItem dirA -File | Select-Object -First 5 | Where-Object -FilterScript { $_.BaseName -cmatch '^[a-z-[aeiou]]+$' } | Select-Object -Expand FullName",
    "Get-ChildItem dirA -File | Where-Object BaseName -cmatch '[a&&b]' | Select-Object -Expand FullName",
    "Get-ChildItem dirA -File | Where-Object BaseName -cmatch '^a++$' | Select-Object -Expand FullName",
    "Get-ChildItem dirU -File | Select-Object -First 10 | Where-Object -FilterScript { $_.Name -cmatch '^X.Y$' } | Select-Object -Expand FullName",
    "Get-ChildItem dirU -File -Filt '*.*' | Select-Object -Expand FullName",
    "Get-ChildItem dirU -File | Where-Object Name -eq -Value 001 | Select-Object -Expand FullName",
    "Get-ChildItem dirU -File | Where-Object Name -eq -Value '001' | Select-Object -Expand FullName",
    "Get-ChildItem dirU -File | Where-Object Name -like -Value -? | Select-Object -Expand FullName",
    "Get-ChildItem dirA -Filt -Force",
    "Get-ChildItem -LiteralPath dirA/a.txt | Out-String -Width 55",
    'Get-ChildItem -Path dirA`\n  -File | Select-Object -First 1 -ExpandProperty Name',
    "Get-ChildItem dirA -a Directory -Name",
    "Get-ChildItem dirA -File | Where-Object Name -eq -Value -Verbose | Measure-Object",
    'Get-ChildItem dirA, missing_nope -Rec -Dir -EA SilentlyContinue | Where-Object { $_.Name -match "sovits|cosyvoice" } | Select-Object -First 100 FullName',
  ]) {
    process.env.PI_PRIME_FAST_PATH = "0";
    const baseline = await r.exec({ cmd, cwd });
    delete process.env.PI_PRIME_FAST_PATH;
    const actual = await r.exec({ cmd, cwd });
    assert.deepEqual([actual.output, actual.exit_code], [baseline.output, baseline.exit_code], cmd);
  }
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
