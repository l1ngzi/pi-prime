import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { EOL, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep, delimiter } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { planFastPath, tryExecuteFastPath } from "../src/terminal/fast-path.ts";
import {
  compareSemver,
  ensureMftService,
  FsBridgeError,
  FsRuntime,
  isInteractiveTui,
  probeServiceStatus,
  readTerminalConfig,
  terminalConfigPath,
  type ServiceStatus,
} from "../src/terminal/fs-runtime.ts";
import { project, renderFastObjects } from "../src/terminal/shell-render.ts";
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
  const realFsRuntime = await import("../src/terminal/fs-runtime.ts");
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
  const mockFsRuntime = {
    ...realFsRuntime,
    isInteractiveTui: (ctx: Parameters<typeof realFsRuntime.isInteractiveTui>[0]) =>
      realFsRuntime.isInteractiveTui(ctx, true),
    probeServiceStatus: mockProbe,
    installMftService: mockInstall,
    ensureMftServiceBinary: mockInstall,
    uninstallMftService: mockUninstall,
    ensureMftService: (
      ctx: Parameters<typeof realFsRuntime.ensureMftService>[0],
      deps?: Parameters<typeof realFsRuntime.ensureMftService>[1],
    ) =>
      realFsRuntime.ensureMftService(ctx, {
        ...deps,
        env: {},
        isTty: true,
        configPath: () => join(tmpdir(), `pi-prime-nonexistent-${process.pid}.json`),
        probe: mockProbe,
        install: mockInstall,
      }),
  };
  const jiti = createJiti(import.meta.url, {
    tryNative: false,
    moduleCache: false,
    virtualModules: {
      "./fs-runtime.ts": mockFsRuntime,
      [fileURLToPath(new URL("../src/terminal/fs-runtime.ts", import.meta.url))]: mockFsRuntime,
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
