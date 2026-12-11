import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { Check } from "typebox/value";
import { terminalOutputSchema } from "../src/terminal/output.ts";
import { classifyCommandIntent, foldTerminalOutput } from "../src/terminal/smart-fold.ts";
import { createTerminalWorkspace } from "./terminal-helpers.ts";

const { cwd, terminalTools } = await createTerminalWorkspace();

test("classifyCommandIntent gates strictly on test and polling producers while rejecting readers and inline scripts", () => {
  for (const cmd of [
    "npm test; exit $LASTEXITCODE",
    "npm run check && npx tsx --test tests/edit.test.ts; exit $LASTEXITCODE",
    "PI_PRIME_TERMINAL_BIN=bin.exe node --test tests/a.test.mjs",
    "cargo test --locked --manifest-path src/terminal/native/Cargo.toml",
    "cargo nextest run",
    "pytest -v tests/",
    "python3 -m pytest tests/test_app.py",
    "go test -v ./...",
    "npx vitest run",
    "pnpm test:unit",
    'cd "my dir" && npm test',
    "npm test 2>&1",
    "# comment\nnpm test",
    "npm test || true",
    "((((((((npm test))))))))",
  ]) {
    assert.equal(classifyCommandIntent(cmd), "test", cmd);
  }

  for (const cmd of [
    "gh pr checks 2 --watch --interval 15; exit $LASTEXITCODE",
    "Start-Sleep -Seconds 5; gh pr checks 2 --watch --interval 15",
    "gh run watch 12345",
    "kubectl get pods -w",
    "kubectl get pods --watch=true",
    "kubectl get pods --watch-only",
    "watch uptime",
    "watch -n 2 kubectl get pods",
    "docker events",
    "docker compose ps --watch",
    "while true; do status; sleep 2; done",
  ]) {
    assert.equal(classifyCommandIntent(cmd, "win32"), "poll", `${cmd} (win32)`);
    assert.equal(classifyCommandIntent(cmd, "linux"), "poll", `${cmd} (linux)`);
    assert.equal(classifyCommandIntent(cmd, "darwin"), "poll", `${cmd} (darwin)`);
  }
  assert.equal(
    classifyCommandIntent("for ($i = 0; $i -lt 10; $i++) { gh pr checks 2; Start-Sleep -Seconds 5 }", "win32"),
    "poll",
  );

  for (const cmd of [
    "Get-Content checks.tsv",
    "cat tests.log",
    "rg -n \"npm test\" src/",
    "git diff",
    "gh run view 48750772114 --log-failed",
    "echo \"npm test\"",
    "node -e 'console.log(\"npm test\")'",
    "node -p '1 + 1'",
    "cargo test -- --help",
    "cargo test | rg FAILED",
    "cargo test | tee out.txt | rg FAILED",
    'echo "$(cat a.log)" && npm test',
    "watch cat a.log",
    "watch -n 2 cat a.log",
    "& 'Get-Content' a.log && npm test",
    "$x = (Get-Content archive.log); npm test",
    "$x = @'\nnpm test\n'@\nnpm test",
    "npm test & cat archive.log",
    "(((((((((npm test)))))))))",
    "cat old.log || npm test",
    "npm test && cat previous.tap",
    "Get-Content archive.log; cargo test",
    "npm test; if ($true) { Get-Content archive.log }",
  ]) {
    assert.equal(classifyCommandIntent(cmd), null, cmd);
  }
  assert.equal(classifyCommandIntent('echo "`cat a.log`" && npm test', "linux"), null);

  // R1-014 & R2-012: POSIX LF line continuations vs fail-closed CRLF (`\\\r\n`) and mid-word continuations.
  assert.equal(classifyCommandIntent("npm test && \\\n  cat archive.tap", "linux"), null);
  assert.equal(classifyCommandIntent("npm test && c\\\nat archive.tap", "linux"), null);
  assert.equal(classifyCommandIntent("npm test && \\\r\n  cat archive.tap", "linux"), null);
  assert.equal(classifyCommandIntent("npm test && \\\r\n  npx vitest run", "linux"), null);
  assert.equal(classifyCommandIntent('npm test && "c\\\nat" archive.tap', "linux"), null);
  assert.equal(classifyCommandIntent('npm test && echo "$\\\n(cat archive.tap)"', "linux"), null);
  assert.equal(classifyCommandIntent("npm test && \\\n  npx vitest run", "linux"), "test");

  // R1-015: watch default shell command-string mode vs -x / --exec mode.
  assert.equal(classifyCommandIntent("watch -n 2 'cat archive.tap'", "linux"), null);
  assert.equal(classifyCommandIntent("watch -n 2 -- cat archive.tap", "linux"), null);
  assert.equal(classifyCommandIntent("watch -n 1 env LC_ALL=C cat report.tap", "linux"), null);
  assert.equal(classifyCommandIntent("watch -n 2 'kubectl get pods'", "linux"), "poll");
  assert.equal(classifyCommandIntent("watch -n 2 ls -la", "linux"), "poll");
  assert.equal(classifyCommandIntent("watch -x env LC_ALL=C cat report.tap", "linux"), null);
  assert.equal(classifyCommandIntent("watch --exec -n 2 kubectl get pods", "linux"), "poll");

  // R1-016 & R1-017: PowerShell assignment RHS inspection + POSIX/Windows command wrappers & shell launchers.
  assert.equal(classifyCommandIntent("$rows = Get-Content archive.tap; $rows; npm test", "win32"), null);
  assert.equal(classifyCommandIntent("$rows=Get-Content archive.tap; npm test", "win32"), null);
  assert.equal(classifyCommandIntent("$env:NODE_ENV = 'test'; npm test", "win32"), "test");
  assert.equal(classifyCommandIntent("$env:NODE_ENV='test'; npm test", "win32"), "test");
  assert.equal(classifyCommandIntent("npm test; command cat archive.tap", "linux"), null);
  assert.equal(classifyCommandIntent("npm test; command -- cat archive.tap", "linux"), null);
  assert.equal(classifyCommandIntent("command -v cat && npm test", "linux"), "test");
  assert.equal(classifyCommandIntent("npm test; ! cat archive.tap", "linux"), null);
  assert.equal(classifyCommandIntent("npm test; env -- cat archive.tap", "linux"), null);
  assert.equal(classifyCommandIntent('npm test; env -S "cat archive.tap"', "linux"), null);
  assert.equal(classifyCommandIntent("npm test && timeout 5 cat report.tap", "linux"), null);
  assert.equal(classifyCommandIntent("timeout -k 2 30s npm test", "linux"), "test");
  assert.equal(classifyCommandIntent("npm test; nohup cat report.tap", "linux"), null);
  assert.equal(classifyCommandIntent("npm test; nice -n 10 stdbuf -oL cat report.tap", "linux"), null);
  assert.equal(classifyCommandIntent("npm test; exec cat report.tap", "linux"), null);
  assert.equal(classifyCommandIntent("builtin cd src && npm test", "linux"), "test");
  assert.equal(classifyCommandIntent('npm test; sh -c "cat archive.tap"', "linux"), null);
  assert.equal(classifyCommandIntent('sh -c "npm test"', "linux"), "test");
  assert.equal(classifyCommandIntent('npm test; pwsh -NoProfile -Command "Get-Content archive.tap"', "win32"), null);
  assert.equal(classifyCommandIntent("npm test; pwsh -EncodedCommand ZABpAHIA", "win32"), null);
  assert.equal(classifyCommandIntent("npm test; cmd /c type report.tap", "win32"), null);
  assert.equal(classifyCommandIntent("npm test; cmd.exe /d /s /c findstr ok report.tap", "win32"), null);

  // R2-013..R2-019: compound PS assignments, captured RHS suppression, piped shell launchers,
  // powershell -Version, outer $-expansion in shell/watch strings, and cmd /c control-flow rejection.
  assert.equal(classifyCommandIntent("$rows += Get-Content archive.tap; $rows; npm test", "win32"), null);
  assert.equal(classifyCommandIntent("$rows+=Get-Content archive.tap; npm test", "win32"), null);
  assert.equal(classifyCommandIntent("$rows ??= Get-Content archive.tap; npm test", "win32"), null);
  assert.equal(classifyCommandIntent('pwsh -Command "$rows += Get-Content archive.tap; $rows; npm test"', "win32"), null);
  assert.equal(classifyCommandIntent("pwsh -Command '$rows += Get-Content archive.tap; $rows; npm test'", "win32"), null);
  assert.equal(classifyCommandIntent("$out = npm test; echo done", "win32"), null);
  assert.equal(classifyCommandIntent("$out += npm test; echo done", "win32"), null);
  assert.equal(classifyCommandIntent('npm test | sh -c "sed -n 1,20p"', "linux"), null);
  assert.equal(classifyCommandIntent("npm test | (sed -n 1,20p)", "linux"), null);
  assert.equal(classifyCommandIntent('powershell.exe -Version 5.1 -Command "Get-Content archive.tap; npm test"', "win32"), null);
  assert.equal(classifyCommandIntent("powershell.exe -Version 5.1 -Command 'npm test'", "win32"), "test");
  assert.equal(classifyCommandIntent('sh -c "npm test; $read_cmd"', "linux"), null);
  assert.equal(classifyCommandIntent('pwsh -Command "npm test; $read_cmd"', "win32"), null);
  assert.equal(classifyCommandIntent('watch -n 2 "$read_cmd"', "linux"), null);
  assert.equal(classifyCommandIntent("sh -c 'npm test'", "linux"), "test");
  assert.equal(classifyCommandIntent('npm test; cmd /c "if exist archive.tap type archive.tap"', "win32"), null);
  assert.equal(classifyCommandIntent("npm test; cmd /c for %f in (*.tap) do type %f", "win32"), null);
  assert.equal(classifyCommandIntent("cmd /c npm test", "win32"), "test");

  // cmd /c rejects PowerShell-only lexical characters (# comments, single quotes, backticks) that cmd.exe treats literally,
  // and git/gh reader detection parses global value-taking flags before reading the subcommand.
  assert.equal(classifyCommandIntent('npm test; cmd /c "echo #smoke & type archive.tap"', "win32"), null);
  assert.equal(classifyCommandIntent('npm test; cmd /c "echo \'hello & type archive.tap\'"', "win32"), null);
  assert.equal(classifyCommandIntent("npm test; cmd /c 'echo `& type archive.tap'", "win32"), null);
  assert.equal(classifyCommandIntent('sh -c "npm test; git -C repo show HEAD:archive.tap"', "linux"), null);
  assert.equal(classifyCommandIntent("npm test; git -C repo show HEAD:archive.tap", "linux"), null);
  assert.equal(classifyCommandIntent("npm test; git --git-dir .git -c core.pager=cat diff", "linux"), null);
  assert.equal(classifyCommandIntent("npm test; git -c alias.s=show s", "linux"), null);
  assert.equal(classifyCommandIntent("npm test; gh -R owner/repo pr view 1", "linux"), null);
  assert.equal(classifyCommandIntent("npm test; git -C repo status", "linux"), "test");
});

test("foldTerminalOutput collapses repeated polling frames while preserving every state transition", () => {
  const mkFrame = (mac: string, macDur: string, ub: string, ubDur: string) => [
    "Refreshing checks status every 15 seconds. Press Ctrl+C to quit.",
    "",
    `test (macos-latest)\t${mac}\t${macDur}\thttps://example.test/job/1`,
    `test (ubuntu-latest)\t${ub}\t${ubDur}\thttps://example.test/job/2`,
    "test (windows-latest)\tpending\t0\thttps://example.test/job/3",
  ].join("\n");

  const frames = [
    ...Array.from({ length: 10 }, () => mkFrame("pending", "0", "pending", "0")),
    mkFrame("pending", "0", "pass", "2m26s"),
    ...Array.from({ length: 8 }, () => mkFrame("fail", "2m36s", "pass", "2m26s")),
  ].join("\n");

  const folded = foldTerminalOutput(frames, "poll", 32_000);
  assert.ok(folded, "expected polling frames to fold");
  assert.equal(folded.truncated, false);
  assert.ok(folded.text.length < frames.length / 3);
  assert.match(folded.text, /\[\.\.\. same status repeated 9 more times \.\.\.\]/);
  assert.match(folded.text, /test \(ubuntu-latest\)\tpass\t2m26s/);
  assert.match(folded.text, /test \(macos-latest\)\tfail\t2m36s/);
  assert.match(folded.text, /\[\.\.\. same status repeated 7 more times \.\.\.\]/);

  // Ticking timestamps fold intermediate frames while keeping first, transitions, and latest.
  const ticking = Array.from({ length: 10 }, (_, i) => [
    "Every 2.0s: kubectl get pods -n production-cluster",
    `api-worker-7c9d8f4b2-x9k2p  1/1  Running  0  12:00:${String(10 + i * 2).padStart(2, "0")}  healthy`,
    `job-runner-5f8b6c1a9-m4q7r  1/1  Running  0  12:00:${String(10 + i * 2).padStart(2, "0")}  healthy`,
  ].join("\n")).join("\n\n");
  const foldedTick = foldTerminalOutput(ticking, "poll", 32_000);
  assert.ok(foldedTick);
  assert.match(foldedTick.text, /12:00:10/);
  assert.match(foldedTick.text, /8 similar status updates folded/);
  assert.match(foldedTick.text, /12:00:28/);

  // R1-006/R2-002/R2-005: Latency spikes (including TSV P99 column) and REPLICA_LAG durations are NEVER normalized away.
  const metricFrames = [
    ...Array.from({ length: 7 }, (_, i) => `Every 2.0s: probe-cluster-health\nSERVICE\tSTATUS\tP99\tREPLICA_LAG\nservice-api-gateway-west\trunning\t20ms\t0m05s\t12:00:${String(10 + i * 2).padStart(2, "0")}`),
    "Every 2.0s: probe-cluster-health\nSERVICE\tSTATUS\tP99\tREPLICA_LAG\nservice-api-gateway-west\trunning\t950ms\t0m05s\t12:00:24",
    "Every 2.0s: probe-cluster-health\nSERVICE\tSTATUS\tP99\tREPLICA_LAG\nservice-api-gateway-west\trunning\t20ms\t9m50s\t12:00:26",
    ...Array.from({ length: 7 }, (_, i) => `Every 2.0s: probe-cluster-health\nSERVICE\tSTATUS\tP99\tREPLICA_LAG\nservice-api-gateway-west\trunning\t20ms\t0m05s\t12:00:${String(28 + i * 2).padStart(2, "0")}`),
  ].join("\n\n");
  const foldedMetrics = foldTerminalOutput(metricFrames, "poll", 32_000);
  assert.ok(foldedMetrics);
  assert.match(foldedMetrics.text, /950ms/, "TSV P99 latency spike must be preserved verbatim");
  assert.match(foldedMetrics.text, /9m50s/, "REPLICA_LAG duration spike must be preserved verbatim");

  // R1-021: Large contiguous blank-line runs never trigger spread argument RangeError.
  const hugeBlanks = [
    ...Array.from({ length: 6 }, () => mkFrame("pending", "0", "pending", "0")),
    "\n".repeat(150_000),
    mkFrame("pass", "1m05s", "pass", "1m05s"),
  ].join("\n");
  const foldedBlanks = foldTerminalOutput(hugeBlanks, "poll", 32_000);
  assert.ok(foldedBlanks);
  assert.ok(Buffer.byteLength(foldedBlanks.text, "utf8") <= 32_000);
});

test("foldTerminalOutput folds large test suites across runners while preserving middle failures, skipped/ignored items, and strict byte budgets", () => {
  // 1. Node spec 432 passing tests (>36 KB) -> folds to compact summary without truncation.
  const passLines = Array.from({ length: 426 }, (_, i) => `✔ verifies invariant number ${i + 1} across Windows, Linux, and macOS edge cases (${(i % 40) + 1}.25ms)`);
  const nodePass = [
    "> pi-prime@0.1.23 test",
    ...passLines,
    "ℹ tests 432",
    "ℹ pass 426",
    "ℹ fail 0",
    "ℹ skipped 6",
    "ℹ duration_ms 94685.85",
  ].join("\n");
  assert.ok(Buffer.byteLength(nodePass, "utf8") > 32_000);
  const foldedPass = foldTerminalOutput(nodePass, "test", 32_000);
  assert.ok(foldedPass);
  assert.equal(foldedPass.truncated, false);
  assert.ok(Buffer.byteLength(foldedPass.text, "utf8") < 1_024);
  assert.match(foldedPass.text, /\[\.\.\. 426 passing tests folded \.\.\.\]/);
  assert.match(foldedPass.text, /ℹ pass 426/);

  // 2. Middle failure survives BOTH folding and tight post-fold budget (diagnostic-first allocation).
  const noisyBuild = Array.from({ length: 80 }, (_, i) => `compiling verbose step ${i}: ${"x".repeat(120)}`);
  const noisyTail = Array.from({ length: 80 }, (_, i) => `post-run artifact note ${i}: ${"y".repeat(120)}`);
  const middleFailure = [
    ...noisyBuild,
    ...passLines.slice(0, 150),
    "✖ critical middle invariant fails cleanly (14.2ms)",
    "  AssertionError [ERR_ASSERTION]: expected 'good' to equal 'broken'",
    "    at TestContext.<anonymous> (tests/middle.test.ts:42:10)",
    ...passLines.slice(150, 300),
    ...noisyTail,
    "ℹ tests 301",
    "ℹ pass 300",
    "ℹ fail 1",
  ].join("\n");
  const tightBudget = 4_096;
  const foldedMid = foldTerminalOutput(middleFailure, "test", tightBudget);
  assert.ok(foldedMid);
  assert.equal(foldedMid.truncated, true);
  assert.ok(Buffer.byteLength(foldedMid.text, "utf8") <= tightBudget);
  assert.match(foldedMid.text, /critical middle invariant fails cleanly/);
  assert.match(foldedMid.text, /expected 'good' to equal 'broken'/);
  assert.match(foldedMid.text, /ℹ fail 1/);

  // 3. Single oversized diagnostic line keeps head with explicit diagnostic truncation notice within UTF-8 budget.
  const megaFail = [
    ...passLines.slice(0, 20),
    `✖ mega diff test (5ms)`,
    `  AssertionError: ${"😀".repeat(4_000)}`,
    "ℹ fail 1",
  ].join("\n");
  const foldedMega = foldTerminalOutput(megaFail, "test", 2_048);
  assert.ok(foldedMega);
  assert.ok(Buffer.byteLength(foldedMega.text, "utf8") <= 2_048);
  assert.match(foldedMega.text, /mega diff test/);
  assert.match(foldedMega.text, /diagnostic line truncated/);

  // 4. Rust cargo test preserves warnings, ignored, and FAILED blocks.
  const rustOut = [
    "warning: unused variable `x`",
    ...Array.from({ length: 30 }, (_, i) => `test fs::case_${i} ... ok`),
    "test fs::slow_case ... ignored",
    "test fs::broken_case ... FAILED",
    ...Array.from({ length: 20 }, (_, i) => `test fs::tail_${i} ... ok`),
    "failures:",
    "---- fs::broken_case stdout ----",
    "thread 'fs::broken_case' panicked at src/fs.rs:12:5:",
    "assertion failed: false",
    "test result: FAILED. 50 passed; 1 failed; 1 ignored",
  ].join("\n");
  const foldedRust = foldTerminalOutput(rustOut, "test", 32_000);
  assert.ok(foldedRust);
  assert.match(foldedRust.text, /warning: unused variable/);
  assert.match(foldedRust.text, /\[\.\.\. 30 passing tests folded \.\.\.\]/);
  assert.match(foldedRust.text, /test fs::slow_case \.\.\. ignored/);
  assert.match(foldedRust.text, /test fs::broken_case \.\.\. FAILED/);
  assert.match(foldedRust.text, /assertion failed: false/);
  assert.match(foldedRust.text, /\[\.\.\. 20 passing tests folded \.\.\.\]/);

  // 5. TAP preserves SKIP, not ok, and unsafe YAML while folding pure ok blocks.
  const tapOut = [
    ...Array.from({ length: 12 }, (_, i) => [
      `# Subtest: tap passing test number ${i + 1} with details`,
      `ok ${i + 1} - tap passing test number ${i + 1} with details`,
      "  ---",
      "  duration_ms: 4.2",
      "  type: 'test'",
      "  ...",
    ].join("\n")),
    "ok 13 - unix only case # SKIP",
    "not ok 14 - real tap failure",
    "  ---",
    "  error: 'boom'",
    "  ...",
    "# tests 14",
    "# pass 12",
    "# fail 1",
  ].join("\n");
  const foldedTap = foldTerminalOutput(tapOut, "test", 32_000);
  assert.ok(foldedTap);
  assert.match(foldedTap.text, /\[\.\.\. 12 passing tests folded \.\.\.\]/);
  assert.match(foldedTap.text, /ok 13 - unix only case # SKIP/);
  assert.match(foldedTap.text, /not ok 14 - real tap failure/);
  assert.match(foldedTap.text, /error: 'boom'/);

  // 6. Go test -v folds clean adjacent RUN+PASS pairs, never interleaved/logged tests.
  const goOut = [
    ...Array.from({ length: 15 }, (_, i) => `=== RUN   TestCleanCase${i}_LongDescriptiveName\n--- PASS: TestCleanCase${i}_LongDescriptiveName (0.00s)`),
    "=== RUN   TestWithLog",
    "    foo_test.go:19: diagnostic log line",
    "--- PASS: TestWithLog (0.01s)",
    "=== RUN   TestParallelA",
    "=== RUN   TestParallelB",
    "--- PASS: TestParallelA (0.01s)",
    "--- PASS: TestParallelB (0.01s)",
    "PASS",
  ].join("\n");
  const foldedGo = foldTerminalOutput(goOut, "test", 32_000);
  assert.ok(foldedGo);
  assert.match(foldedGo.text, /\[\.\.\. 15 passing tests folded \.\.\.\]/);
  assert.match(foldedGo.text, /diagnostic log line/);
  assert.match(foldedGo.text, /=== RUN   TestParallelA/);
  assert.match(foldedGo.text, /=== RUN   TestParallelB/);

  // 7. Pytest -v folds PASSED lines and preserves FAILED/SKIPPED.
  const pytestOut = [
    ...Array.from({ length: 20 }, (_, i) => `tests/test_suite.py::test_case_long_name_${i} PASSED [${Math.min(100, (i + 1) * 5)}%]`),
    "tests/test_suite.py::test_skipped SKIPPED [ 95%]",
    "tests/test_suite.py::test_broken FAILED [100%]",
    "1 failed, 20 passed, 1 skipped in 0.42s",
  ].join("\n");
  const foldedPy = foldTerminalOutput(pytestOut, "test", 32_000);
  assert.ok(foldedPy);
  assert.match(foldedPy.text, /\[\.\.\. 20 passing tests folded \.\.\.\]/);
  assert.match(foldedPy.text, /test_skipped SKIPPED/);
  assert.match(foldedPy.text, /test_broken FAILED/);

  // 8. Small test runs (<8 tests) are never folded.
  const smallRun = Array.from({ length: 5 }, (_, i) => `✔ small test ${i} (1ms)`).join("\n");
  assert.equal(foldTerminalOutput(smallRun, "test", 32_000), null);

  // 9. R1-003: TAP failure YAML blocks containing embedded `ok N - ...` lines are NEVER miscounted as passes.
  const tapEmbeddedOk = [
    "not ok 1 - snapshot diff mismatch",
    "  ---",
    "  actual: |",
    ...Array.from({ length: 12 }, (_, i) => `    ok ${i + 1} - embedded actual line ${i + 1}`),
    "  expected: |",
    "    nothing",
    "  ...",
    "# tests 1",
    "# pass 0",
    "# fail 1",
  ].join("\n");
  assert.equal(foldTerminalOutput(tapEmbeddedOk, "test", 32_000), null);

  // 10. R1-004/R2-014: A huge ordinary log line right before a failure line must not starve the failing test line.
  const preFailGiant = [
    ...passLines.slice(0, 20),
    `ordinary noisy log right before failure: ${"z".repeat(1_800)}`,
    "not ok 17 - missing settings",
    "  error: 'missing settings.json'",
    "# tests 21",
    "# pass 20",
    "# fail 1",
  ].join("\n");
  const foldedPreFail = foldTerminalOutput(preFailGiant, "test", 1_024);
  assert.ok(foldedPreFail);
  assert.ok(Buffer.byteLength(foldedPreFail.text, "utf8") <= 1_024);
  assert.match(foldedPreFail.text, /not ok 17 - missing settings/);

  // 11. R1-010/R2-004/R2-012: Rust `thread '...' (tid) panicked at`, unindented cause, and embedded TAP `ok` inside
  // `---- ... stdout ----` failure sections are preserved verbatim, and truly truncated diagnostics report honestly.
  const rustPanicTight = [
    ...Array.from({ length: 40 }, () => `noise prefix ${"a".repeat(150)}`),
    ...Array.from({ length: 25 }, (_, i) => `test fs::pass_${i} ... ok`),
    "---- fs::panic_case stdout ----",
    ...Array.from({ length: 10 }, (_, i) => `ok ${i + 1} - printed inside failing rust test stdout`),
    "thread 'fs::panic_case' (47228) panicked at src/fs.rs:99:5:",
    "explicit unindented panic cause sentinel",
    "test result: FAILED. 25 passed; 1 failed",
  ].join("\n");
  const foldedRustPanic = foldTerminalOutput(rustPanicTight, "test", 3_072);
  assert.ok(foldedRustPanic);
  assert.match(foldedRustPanic.text, /ok 1 - printed inside failing rust test stdout/);
  assert.match(foldedRustPanic.text, /thread 'fs::panic_case' \(47228\) panicked at src\/fs\.rs:99:5:/);
  assert.match(foldedRustPanic.text, /explicit unindented panic cause sentinel/);
  assert.match(foldedRustPanic.summary, /preserved failure diagnostics/);

  // 12. R2-011: A stray indented `---` separator in ordinary log output does not swallow subsequent test lines.
  const strayDash = [
    "  ---",
    ...passLines.slice(0, 15),
    "ℹ pass 15",
  ].join("\n");
  const foldedStray = foldTerminalOutput(strayDash, "test", 32_000);
  assert.ok(foldedStray);
  assert.match(foldedStray.text, /\[\.\.\. 15 passing tests folded \.\.\.\]/);

  const hugeDiagTrunc = foldTerminalOutput(megaFail, "test", 1_024);
  assert.ok(hugeDiagTrunc);
  assert.match(hugeDiagTrunc.summary, /some failure diagnostics truncated/);
});

test("exec_command folds live node --test runs (>32KB) for the model while keeping structuredContent and full log intact", async t => {
  const savedNodeTestCtx = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  t.after(() => {
    if (savedNodeTestCtx === undefined) delete process.env.NODE_TEST_CONTEXT;
    else process.env.NODE_TEST_CONTEXT = savedNodeTestCtx;
  });
  const run = terminalTools(t);
  const specFile = join(cwd, "many-pass.test.mjs");
  const testSrc = [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'for (let i = 1; i <= 180; i++) {',
    '  test(`synthetic passing test case number ${i} with descriptive padding text to exceed thirty two kilobytes`, () => {',
    '    assert.equal(i > 0, true);',
    '  });',
    '}',
  ].join("\n");
  await writeFile(specFile, testSrc);

  // Run via node --test (producer-gated: "test") with a tight token budget so raw output truncates, forcing full-log recovery.
  const res = await run("exec_command", {
    cmd: "node --test --test-reporter=spec many-pass.test.mjs",
    yield_time_ms: 30_000,
    max_output_tokens: 1_200,
  });
  const structured = res.structuredContent as { output: string; full_output_path?: string; exit_code?: number; truncated?: boolean };
  assert.equal(Check(terminalOutputSchema, structured), true, "TerminalOutput schema must stay strictly valid");
  assert.equal(structured.exit_code, 0);
  assert.equal(structured.truncated, true, "raw structuredContent preserves machine truncation contract");
  assert.ok(structured.full_output_path, "folded output must retain full_output_path");

  const modelText = (res.content[0] as { text: string }).text;
  assert.match(modelText, /Folded 180 passing tests/);
  assert.match(modelText, /\[\.\.\. 180 passing tests folded \.\.\.\]/);
  assert.match(modelText, /pass 180/);
  assert.ok(modelText.length < structured.output.length / 2, "model display should be far smaller than raw truncated text");

  // Full log on disk remains untouched and complete after session close.
  const rawLog = await readFile(structured.full_output_path!, "utf8");
  assert.match(rawLog, /synthetic passing test case number 1 /);
  assert.match(rawLog, /synthetic passing test case number 180 /);

  // Reading the exact same log via a non-test reader command MUST NOT fold.
  const rawPath = structured.full_output_path!;
  const readCmd = process.platform === "win32"
    ? `Get-Content -Raw -LiteralPath '${rawPath.replace(/'/g, "''")}'`
    : `cat '${rawPath.replace(/'/g, "'\\''")}'`;
  const rawRead = await run("exec_command", { cmd: readCmd, yield_time_ms: 15_000, max_output_tokens: 1_200 });
  const rawReadText = (rawRead.content[0] as { text: string }).text;
  assert.doesNotMatch(rawReadText, /Folded \d+ passing tests/);

  // max_output_tokens: 0 skips folding cleanly.
  const zero = await run("exec_command", {
    cmd: "node --test --test-reporter=spec many-pass.test.mjs",
    yield_time_ms: 30_000,
    max_output_tokens: 0,
  });
  assert.equal((zero.structuredContent as { output: string }).output, "");
  assert.doesNotMatch((zero.content[0] as { text: string }).text, /Folded/);

  // Live middle-failure rescue: a single failing test in the middle of a truncated >18KB run
  // gets dropped by raw head/tail truncation, yet survives verbatim in the folded model display.
  const midFailFile = join(cwd, "mid-fail.test.mjs");
  await writeFile(midFailFile, [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'for (let i = 1; i <= 90; i++) test(`leading pass ${i} with descriptive padding text so head fills up`, () => { assert.ok(true); });',
    'test("MIDDLE_UNIQUE_FAILURE_SENTINEL", () => { assert.equal("actual_val", "expected_val"); });',
    'for (let i = 1; i <= 90; i++) test(`trailing pass ${i} with descriptive padding text so tail fills up`, () => { assert.ok(true); });',
  ].join("\n"));
  const midRes = await run("exec_command", {
    cmd: "node --test --test-reporter=spec mid-fail.test.mjs",
    yield_time_ms: 30_000,
    max_output_tokens: 900,
  });
  const midStructured = midRes.structuredContent as { output: string; exit_code?: number; truncated?: boolean; full_output_path?: string };
  assert.equal(midStructured.exit_code, 1);
  assert.equal(midStructured.truncated, true);
  assert.ok(midStructured.full_output_path);
  const midModelText = (midRes.content[0] as { text: string }).text;
  assert.match(midModelText, /MIDDLE_UNIQUE_FAILURE_SENTINEL/);
  assert.match(midModelText, /actual_val/);
  assert.match(midModelText, /Folded 180 passing tests; preserved failure diagnostics/);
});

test("multi-batch write_stdin does not replay prior batches when later output truncates", async t => {
  const savedNodeTestCtx = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  t.after(() => {
    if (savedNodeTestCtx === undefined) delete process.env.NODE_TEST_CONTEXT;
    else process.env.NODE_TEST_CONTEXT = savedNodeTestCtx;
  });
  const run = terminalTools(t);
  const batchFile = join(cwd, "two-batch.test.mjs");
  await writeFile(batchFile, [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'process.stdout.write("BATCH_A_NONFOLDABLE_SENTINEL\\n");',
    'test("pause before batch B", async () => { await new Promise(r => setTimeout(r, 2500)); });',
    'for (let i = 1; i <= 120; i++) {',
    '  test(`batch B synthetic passing line number ${i} with extra padding text for truncation`, () => { assert.ok(true); });',
    '}',
  ].join("\n"));

  const first = await run("exec_command", {
    cmd: "node --test --test-reporter=spec two-batch.test.mjs",
    yield_time_ms: 800,
    max_output_tokens: 800,
  });
  let current = first.structuredContent as { session_id?: number; exit_code?: number; output: string };
  let sawBatchA = current.output.includes("BATCH_A_NONFOLDABLE_SENTINEL");
  while (!sawBatchA && current.session_id !== undefined) {
    const next = await run("write_stdin", { session_id: current.session_id, yield_time_ms: 400, max_output_tokens: 800 });
    current = next.structuredContent as { session_id?: number; exit_code?: number; output: string };
    sawBatchA = current.output.includes("BATCH_A_NONFOLDABLE_SENTINEL");
  }
  assert.equal(sawBatchA, true, "batch A sentinel must be delivered before collecting batch B");
  assert.ok(current.session_id !== undefined, "session must still be running when collecting batch B");
  const second = await run("write_stdin", {
    session_id: current.session_id,
    yield_time_ms: 30_000,
    max_output_tokens: 800,
  });
  const secondText = (second.content[0] as { text: string }).text;
  assert.doesNotMatch(secondText, /BATCH_A_NONFOLDABLE_SENTINEL/, "second batch must not replay batch A from disk");
  assert.equal((second.structuredContent as { exit_code?: number }).exit_code, 0);
});

test("exec_command folds live polling loop status frames while keeping transitions and raw log intact", async t => {
  const run = terminalTools(t);
  const cmd = process.platform === "win32"
    ? `for ($i = 0; $i -lt 10; $i++) { $s = if ($i -lt 5) { "pending" } else { "pass" }; Write-Output "Refreshing checks status every 1 seconds."; Write-Output ""; Write-Output "test (ubuntu-latest)\`t$s\`t0\`thttps://example.test/job/1"; Write-Output "test (windows-latest)\`tpending\`t0\`thttps://example.test/job/2"; Start-Sleep -Milliseconds 10 }`
    : `for i in 0 1 2 3 4 5 6 7 8 9; do s="pending"; [ "$i" -ge 5 ] && s="pass"; printf "Refreshing checks status every 1 seconds.\n\ntest (ubuntu-latest)\t%s\t0\thttps://example.test/job/1\ntest (windows-latest)\tpending\t0\thttps://example.test/job/2\n" "$s"; sleep 0.01; done`;

  const res = await run("exec_command", { cmd, yield_time_ms: 20_000 });
  const structured = res.structuredContent as { output: string; full_output_path?: string; exit_code?: number };
  assert.equal(Check(terminalOutputSchema, structured), true);
  assert.equal(structured.exit_code, 0);
  assert.ok(structured.full_output_path, "folded polling output must retain full_output_path");

  const modelText = (res.content[0] as { text: string }).text;
  assert.match(modelText, /Folded 8 repeated status updates/);
  assert.match(modelText, /\[\.\.\. same status repeated 4 more times \.\.\.\]/);
  assert.match(modelText, /test \(ubuntu-latest\)\tpass\t0/);

  // Raw log on disk keeps all 10 frames verbatim.
  const rawLog = await readFile(structured.full_output_path!, "utf8");
  assert.equal((rawLog.match(/Refreshing checks status every 1 seconds\./g) ?? []).length, 10);
});
