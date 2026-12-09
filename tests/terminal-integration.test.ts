import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { Type } from "typebox";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession, createCodemodeExtension, DefaultResourceLoader, initTheme, SessionManager, SettingsManager, ToolExecutionComponent,
  type AgentToolResult,
} from "@earendil-works/pi-coding-agent";
import { artifactsRoot } from "../src/artifacts.ts";
import type { TerminalOutput } from "../src/terminal/runtime.ts";
import { alive, createTerminalWorkspace, node, shell, windows } from "./terminal-helpers.ts";

const { cwd } = await createTerminalWorkspace();

test("pi-prime integration preserves running terminals and referenced logs across reload", async t => {
  const agentDir = join(cwd, "agent");
  const settingsManager = SettingsManager.inMemory({ defaultTools: ["read", "edit", "write", "bash", "powershell", "codemode"], extensions: ["-builtin:codemode"] });
  const loader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager,
    additionalExtensionPaths: [fileURLToPath(new URL("../", import.meta.url))],
    extensionFactories: [{ name: "codemode", factory: createCodemodeExtension(), builtin: true, replaceable: true }, pi => {
      pi.registerTool({
        name: "probe", label: "Probe", description: "Test nested tool visibility.",
        parameters: Type.Object({}),
        async execute(_id, _params, _signal, _update, ctx) {
          assert.ok(!ctx.tools.some(tool => tool.name === "bash" || tool.name === "powershell"));
          return { content: [{ type: "text", text: "OK" }], details: undefined };
        },
      });
    }],
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await loader.reload();
  assert.equal(loader.getExtensions().errors.length, 0);
  assert.deepEqual(loader.getExtensions().warnings, []);
  const codemodeDefinitions = () => loader.getExtensions().extensions.flatMap(extension => [...extension.tools.values()])
    .filter(tool => tool.definition.name === "codemode");
  assert.equal(codemodeDefinitions().length, 1);
  const model = { provider: "test", api: "openai-completions" as const, id: "gpt-terminal-test", name: "Terminal test",
    baseUrl: "http://127.0.0.1", reasoning: false, input: ["text" as const], contextWindow: 8192, maxTokens: 1024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const { session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader: loader, sessionManager: SessionManager.inMemory(cwd), model });
  const errors: unknown[] = [];
  try {
    await session.bindExtensions({ onError: error => errors.push(error) });
    assert.deepEqual(errors, []);
    const active = session.getActiveToolNames();
    assert.ok(active.includes("exec_command") && active.includes("write_stdin"));
    assert.ok(!active.includes("bash") && !active.includes("powershell"));
    session.setActiveToolsByName([...active, "bash", "powershell"]);
    assert.deepEqual(session.getActiveToolNames(), active);
    const tools = session.getAllTools();
    assert.equal(tools.find(tool => tool.name === "bash")?.exposure, "hidden");
    assert.equal(tools.find(tool => tool.name === "powershell")?.exposure, "hidden");
    initTheme("dark", false);
    const definition = loader.getExtensions().extensions.flatMap(extension => [...extension.tools.values()]).find(tool => tool.definition.name === "exec_command")?.definition;
    assert.ok(definition?.renderCall);
    const ui = { requestRender() {} } as ConstructorParameters<typeof ToolExecutionComponent>[5];
    const preview = new ToolExecutionComponent("exec_command", "preview", {}, undefined, definition, ui, cwd);
    assert.equal(definition.label, windows ? "PowerShell" : "Bash");
    assert.match(definition.description, windows ? /PowerShell 7/ : /bash/i);
    assert.match(definition.promptSnippet!, windows ? /PowerShell/ : /bash/i);
    assert.match(JSON.stringify(definition.parameters), windows ? /PowerShell script/ : /bash script/i);
    const prompt = windows ? "PS>" : "$";
    assert.ok(preview.render(80).map(stripVTControlCharacters).join("\n").includes(prompt));
    preview.updateArgs({ cmd: shell('Get-Location\n"中文 引号"', 'pwd\nprintf "%s\\n" "中文 引号"'), workdir: shell("C:/with space", "/with space"), tty: true });
    const rendered = preview.render(80).map(stripVTControlCharacters).join("\n");
    assert.match(rendered, windows ? /PS> Get-Location +C:\/with space  TTY/ : /\$ pwd +\/with space  TTY/);
    assert.ok(rendered.includes('"中文 引号"') && !rendered.includes("cmd="), rendered);
    const exec = session.agent.state.tools.find(tool => tool.name === "exec_command");
    assert.ok(exec);
    const jsonFailure = await exec.execute("json-log-before-failure", {
      cmd: `${node('console.log(JSON.stringify({step:"init",ok:true})); console.error("FATAL: fixture failure"); process.exit(7)')}${windows ? "; exit $LASTEXITCODE" : ""}`,
    });
    assert.equal(jsonFailure.isError, true);
    assert.equal((jsonFailure.structuredContent as TerminalOutput).exit_code, 7);
    const failureText = jsonFailure.content.filter(item => item.type === "text").map(item => item.text).join("\n");
    assert.match(failureText, /^Exit 7\n/);
    assert.match(failureText, /\{"step":"init","ok":true\}/);
    assert.match(failureText, /FATAL: fixture failure/);
    if (windows) {
      const checked = await exec.execute("powershell-test-and-inspection", {
        cmd: `${node("process.exit(7)")}; $testExit = $LASTEXITCODE; Get-Item -LiteralPath . | Select-Object Name | Out-String; exit $testExit`,
      });
      const status = checked.structuredContent as TerminalOutput;
      assert.equal(status.exit_code, 7);
      assert.match(status.output, /pi-prime-terminal-/);
    }
    const sessionsTool = session.agent.state.tools.find(tool => tool.name === "terminal_sessions");
    assert.ok(sessionsTool);
    await assert.rejects(sessionsTool.execute("invalid-close", { action: "close" }), /requires session_id/);
    await assert.rejects(exec.execute("float-yield", { cmd: "exit 0", yield_time_ms: 1.5 }), /integer >= 0/);
    await assert.rejects(exec.execute("float-budget", { cmd: "exit 0", max_output_tokens: 2.5 }), /integer >= 0/);
    await assert.rejects(sessionsTool.execute("float-session", { action: "close", session_id: 1.5 }), /integer >= 1/);
    const managed = await exec.execute("managed", { cmd: node('setInterval(() => {}, 1000)'), yield_time_ms: 0 });
    const managedId = (managed.structuredContent as TerminalOutput).session_id;
    assert.ok(managedId);
    // Cancellation before launch, or before input reaches a session, says that nothing happened.
    const sessionIds = async () => ((await sessionsTool.execute("ids", {})).structuredContent as { sessions: { session_id: number }[] }).sessions.map(s => s.session_id);
    const idsBefore = await sessionIds();
    await assert.rejects(exec.execute("cancelled-launch", { cmd: node("") }, AbortSignal.abort()), /Cancelled before launch; the command did not start\./);
    const writeTool = session.agent.state.tools.find(tool => tool.name === "write_stdin")!;
    await assert.rejects(writeTool.execute("float-session", { session_id: 1.5 }), /integer >= 1/);
    await assert.rejects(writeTool.execute("missing-session", {} as never), /integer >= 1/);
    await assert.rejects(writeTool.execute("cancelled-input", { session_id: managedId, chars: "x" }, AbortSignal.abort()), new RegExp(`Cancelled before reaching session ${managedId}; no input was sent\\.`));
    assert.deepEqual(await sessionIds(), idsBefore);
    const listed = await sessionsTool.execute("list", {});
    assert.ok((listed.structuredContent as { sessions: { session_id: number }[] }).sessions.some(s => s.session_id === managedId));
    const closed = await sessionsTool.execute("close", { action: "close", session_id: managedId });
    assert.equal((closed.structuredContent as { closed_session_id: number }).closed_session_id, managedId);
    assert.equal((closed.structuredContent as { close_status: string }).close_status, "termination_requested");
    const output = await exec.execute("integration", { cmd: shell("'PI_READY'; 1..120 | ForEach-Object { 'line-{0:D3} 中文 sample output' -f $_ }", "printf 'PI_READY\\n'; printf 'line-%03d 中文 sample output\\n' {1..120}"), max_output_tokens: 128 });
    const structured = output.structuredContent as TerminalOutput;
    assert.ok(structured.output.includes("PI_READY"));
    assert.equal(structured.exit_code, 0);
    assert.ok(structured.full_output_path);
    assert.ok(!structured.output.includes(structured.full_output_path));
    assert.equal(output.details, structured, "codemode and renderers share the same clean output");
    assert.ok(output.content.some(block => block.type === "text" && block.text.includes(structured.full_output_path!)));
    const full = await readFile(structured.full_output_path, "utf8");
    assert.ok(full.includes("line-060 中文 sample output"));
    assert.ok(full.includes("line-120 中文 sample output"));

    const codemode = session.agent.state.tools.find(tool => tool.name === "codemode");
    assert.ok(codemode);
    session.agent.state.messages.push({
      role: "assistant", content: [], api: "openai-responses", provider: "test", model: "test",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse", timestamp: Date.now(),
    });
    const unchangedFile = join(cwd, "noop.txt");
    await writeFile(unchangedFile, "unchanged");
    const noop = await codemode.execute("noop-then-error", { code: `
      await tools.edit({path: ${JSON.stringify(unchangedFile)}, edits:[{oldText:"unchanged", newText:"unchanged"}]});
      throw Error("script stopped");
    ` });
    assert.equal(noop.isError, true);
    assert.match(JSON.stringify(noop.content), /no write needed.*noop\.txt/);
    assert.doesNotMatch(JSON.stringify(noop.content), /file action completed/);
    assert.equal(await readFile(unchangedFile, "utf8"), "unchanged");
    const settled = await codemode.execute("settled-errors", { code: `text(await Promise.allSettled([
      tools.read({ path: ${JSON.stringify(join(cwd, "missing.txt"))} }),
      tools.exec_command({ cmd: "exit 7" }),
    ]));` });
    assert.equal(settled.isError, undefined, JSON.stringify(settled.content));
    assert.doesNotMatch(JSON.stringify(settled.content), /Nested tool outcomes/);
    const values = JSON.parse((settled.content[1] as { text: string }).text);
    assert.equal(values[0].status, "rejected");
    assert.equal(values[0].reason.name, "Error");
    assert.match(values[0].reason.message, /ENOENT/);
    assert.equal(values[1].value.exit_code, 7);
    assert.equal(values[1].value.output, "");
    // An oversized wait still launches or collects the command and reports its actual exit status.
    const silent = await codemode.execute("silent-failure", { code: 'await tools.exec_command({cmd:"exit 7",yield_time_ms:600000});' });
    assert.equal(silent.isError, undefined, JSON.stringify(silent.content));
    assert.match((silent.content[0] as { text: string }).text, /^Script completed\n/);
    assert.doesNotMatch(JSON.stringify(silent.content), /Nested tool outcomes|exited with code 7/);
    for (const exitCode of [0, 7]) {
      const finished = await codemode.execute("poll-to-exit-" + exitCode, { code:
        "const job = await tools.exec_command(" + JSON.stringify({ cmd: "exit " + exitCode, yield_time_ms: 0 }) + ");\n" +
        "text(job.session_id ? await tools.write_stdin({session_id:job.session_id,yield_time_ms:600000}) : job);",
      });
      assert.equal(finished.isError, undefined, JSON.stringify(finished.content));
      assert.equal(JSON.parse((finished.content[1] as { text: string }).text).exit_code, exitCode);
      assert.doesNotMatch(JSON.stringify(finished.content), /process still running|use tools\.write_stdin/);
      assert.doesNotMatch(JSON.stringify(finished.content), /Nested tool outcomes/);
    }
    const closedInScript = await codemode.execute("close-in-script", { code:
      "const jobs = await Promise.all([0,1].map(() => tools.exec_command(" +
      JSON.stringify({ cmd: node("setTimeout(() => {}, 10000)"), yield_time_ms: 0 }) + ")));\n" +
      "text({ids:jobs.map(job => job.session_id),closed:await tools.terminal_sessions({action:'close',session_id:jobs[0].session_id})});",
    });
    assert.equal(closedInScript.isError, undefined, JSON.stringify(closedInScript.content));
    const { ids } = JSON.parse((closedInScript.content[1] as { text: string }).text) as { ids: number[] };
    const outcomes = closedInScript.content.flatMap(item => item.type === "text" && item.text.startsWith("Nested tool outcomes") ? [item.text] : []).join("\n");
    assert.ok(!outcomes.includes("session_id:" + ids[0]), outcomes);
    assert.ok(outcomes.includes("session_id:" + ids[1]), outcomes);
    await sessionsTool.execute("close-other-job", { action: "close", session_id: ids[1] });
    // Normal yields consume output too. Recover it when the parent fails after the call returned.
    const returned = await codemode.execute("returned-before-error", { code: `
let r = await tools.exec_command({cmd:${JSON.stringify(node('console.log("RECOVERY_EARLY");setTimeout(()=>console.log("RECOVERY_LATE"),3500)'))},yield_time_ms:500});
while (r.session_id && !r.output.includes("RECOVERY_EARLY")) r = await tools.write_stdin({session_id:r.session_id,yield_time_ms:500});
if (!r.session_id) throw new Error("fixture exited before the ordinary yield");
JSON.parse("{"); text(r);` });
    assert.equal(returned.isError, true);
    const recovery = returned.content.filter(item => item.type === "text" && item.text.startsWith("Nested tool outcomes"));
    assert.equal(recovery.length, 1, JSON.stringify(returned.content));
    const recovered = (recovery[0] as { text: string }).text;
    assert.match(recovered, /RECOVERY_EARLY/);
    assert.doesNotMatch(recovered, /"cancelled":true/);
    const returnedId = /"session_id":(\d+)/.exec(recovered)?.[1];
    assert.ok(returnedId, recovered);
    const remainder = await writeTool.execute("after-ordinary-yield", { session_id: Number(returnedId), yield_time_ms:5000 });
    assert.equal((remainder.structuredContent as TerminalOutput).exit_code, 0);
    assert.match((remainder.structuredContent as TerminalOutput).output, /RECOVERY_LATE/);
    assert.doesNotMatch((remainder.structuredContent as TerminalOutput).output, /RECOVERY_EARLY/);
    for (const exitCode of [0, 7]) {
      const done: AgentToolResult<unknown> = await codemode.execute(`completed-before-error-${exitCode}`, { code: `
await tools.exec_command({cmd:${JSON.stringify(node(`console.log("RECOVERY_COMPLETE_${exitCode}");process.exit(${exitCode})`) + (windows ? "; exit $LASTEXITCODE" : ""))}});
throw new Error("parent failed after command finished");` });
      const saved = done.content.filter(item => item.type === "text" && item.text.startsWith("Nested tool outcomes"));
      assert.equal(saved.length, 1, JSON.stringify(done.content));
      assert.match((saved[0] as { text: string }).text, new RegExp(`RECOVERY_COMPLETE_${exitCode}`));
      assert.match((saved[0] as { text: string }).text, new RegExp(`"exit_code":${exitCode}`));
    }
    const large = await codemode.execute("large-returned-before-error", { code: `
await tools.exec_command({cmd:${JSON.stringify(node('for(let i=0;i<400;i++)console.log("RECOVERY_LINE_"+i+"_中文_"+"x".repeat(20))'))},max_output_tokens:10000});
throw new Error("parent failed with a large returned result");` });
    const largeRecovery = large.content.find(item => item.type === "text" && item.text.startsWith("Nested tool outcomes")) as { text: string };
    assert.ok(largeRecovery && largeRecovery.text.length < 2500, JSON.stringify(large.content));
    const recoveryPath = /Read the complete results at (.+)\.\nPreview:/.exec(largeRecovery.text)?.[1];
    assert.ok(recoveryPath, largeRecovery.text);
    assert.ok(dirname(recoveryPath).startsWith(join(artifactsRoot, "codemode-")));
    t.after(() => rm(dirname(recoveryPath), { recursive: true, force: true }));
    const savedOutput = await readFile(recoveryPath, "utf8");
    for (const line of [0, 199, 399]) assert.ok(savedOutput.includes(`RECOVERY_LINE_${line}_中文_`));
    const statusOnly = await codemode.execute("status-only-before-error", { code: `
await tools.exec_command({cmd:${JSON.stringify(node('console.log("STATUS_ONLY_RECOVERY")'))},max_output_tokens:0});
throw new Error("parent failed after a status-only call");` });
    const statusRecovery = statusOnly.content.find(item => item.type === "text" && item.text.startsWith("Nested tool outcomes")) as { text: string };
    assert.ok(statusRecovery, JSON.stringify(statusOnly.content));
    const statusLine = statusRecovery.text.split("\n").find(line => line.startsWith('{"wall_time_seconds":'));
    assert.ok(statusLine, statusRecovery.text);
    assert.match(await readFile(JSON.parse(statusLine).full_output_path, "utf8"), /STATUS_ONLY_RECOVERY/);
    const timedScript = `// @options: {"timeout_ms":2000}
await tools.exec_command({cmd:${JSON.stringify(node('setTimeout(() => console.log("recovered-worker"), 3500)'))}});`;
    t.mock.method(session.modelRuntime, "checkAuth", async () => ({ type: "api_key" }));
    for (const selected of [model, { ...model, id: "deepseek-flash" }]) {
      if (selected !== model) await session.setModel(selected);
      const timed: AgentToolResult<unknown> = await codemode.execute("terminal-timeout", { code: timedScript });
      assert.equal(timed.isError, true);
      assert.match((timed.content[0] as { text: string }).text, /^Script failed\n/);
      const summary = timed.content.filter(item => item.type === "text").map(item => item.text).join("\n");
      assert.match(summary, /exec_command.*wait stopped; process may still be running/);
      assert.doesNotMatch(summary, /no final receipt/);
      const errorText = timed.content.filter(item => item.type === "text").map(item => item.text).join("\n");
      assert.match(errorText, /exec_command \[[^\]]+\] \(wait stopped\)/);
      assert.doesNotMatch(errorText, /exec_command \[[^\]]+\] \(cancelled\)/);
      const route = selected === model ? /In codemode, use tools\.write_stdin\(\{session_id:(\d+)\}\)/ : /Call write_stdin\(\{session_id:(\d+)\}\)/;
      const sessionId = route.exec(summary)?.[1];
      assert.ok(sessionId, JSON.stringify(timed.content));
      const closeRoute = selected === model ? "In codemode, use tools." : "Call ";
      assert.ok(summary.includes(`${closeRoute}terminal_sessions({action:"close",session_id:${sessionId}})`), summary);
      assert.ok((await sessionsTool.execute("after-timeout", {})).content.some(item => item.type === "text" && item.text.includes(sessionId)));
      const poll = session.agent.state.tools.find(tool => tool.name === "write_stdin")!;
      const collected = await poll.execute("collect-timeout", { session_id: Number(sessionId), yield_time_ms: 5000 });
      const finished = collected.structuredContent as TerminalOutput;
      assert.equal(finished.exit_code, 0);
      assert.match(finished.output, /recovered-worker/);
      const repeated = await poll.execute("poll-completed", { session_id: Number(sessionId) });
      assert.equal((repeated.structuredContent as TerminalOutput).output, "");
    }
    await session.setModel(model);
    const background = await codemode.execute("background", { code: `await tools.exec_command({cmd:${JSON.stringify(node("setTimeout(() => {}, 10000)"))},yield_time_ms:0});` });
    const backgroundId = /tools\.write_stdin\(\{session_id:(\d+)\}\)/.exec((background.content[1] as { text: string }).text)?.[1];
    assert.ok(backgroundId, JSON.stringify(background.content));
    await sessionsTool.execute("close-background", { action: "close", session_id: Number(backgroundId) });
    const nested = await codemode.execute("nested", { code: `// @options: {"max_output_tokens": 64}
const r = await tools.exec_command(${JSON.stringify({ cmd: shell("1..120 | ForEach-Object { 'nested-{0:D3}' -f $_ }", "printf 'nested-%03d\\n' {1..120}"), max_output_tokens: 128 })}); text(r);` });
    const outerLog = (nested.details as { fullOutputPath?: string }).fullOutputPath;
    assert.ok(outerLog, JSON.stringify(nested.content));
    t.after(() => rm(outerLog, { force: true }));
    const baseCodemode = codemodeDefinitions()[0]!.definition;
    const renderers = session.extensionRunner.resolveToolRenderers("codemode", () => baseCodemode);
    const nestedPreview = new ToolExecutionComponent("codemode", "nested", { code: "" }, undefined, { ...baseCodemode, ...renderers }, ui, cwd);
    nestedPreview.updateResult({ ...nested, isError: nested.isError ?? false });
    assert.match(nestedPreview.render(80).map(stripVTControlCharacters).join("\n"), windows ? /PS> 1\.\.120/ : /\$ printf 'nested-/);
    const pathLine = (await readFile(outerLog, "utf8")).split("\n").find(line => line.startsWith('{"wall_time_seconds":'));
    assert.ok(pathLine, "text(r) must retain the inner full-output path and terminal status");
    const nestedLog = JSON.parse(pathLine).full_output_path as string;
    assert.match(await readFile(nestedLog, "utf8"), /nested-060/);

    const quiet = await exec.execute("quiet", { cmd: shell("$null", ":") });
    assert.equal((quiet.structuredContent as TerminalOutput).output, "");
    assert.deepEqual(quiet.content, [{ type: "text", text: "Exit 0" }]);
    assert.equal(quiet.details, quiet.structuredContent);
    const stdin = session.agent.state.tools.find(tool => tool.name === "write_stdin");
    assert.ok(stdin);
    const stdinDefinition = loader.getExtensions().extensions.flatMap(extension => [...extension.tools.values()]).find(tool => tool.definition.name === "write_stdin")!.definition;
    assert.doesNotMatch((stdinDefinition.promptGuidelines ?? []).join("\n"), /codemode|text\(r\)/);
    for (const tty of [false, true]) {
      const cmd = tty
        ? shell("[Console]::WriteLine('READY'); Start-Sleep -Seconds 30", "printf 'READY\\n'; sleep 30")
        : shell("Start-Sleep -Seconds 30", "sleep 30");
      let started = (await exec.execute("background", { cmd, tty, yield_time_ms: tty ? 10_000 : 0 })).structuredContent as TerminalOutput;
      if (tty) {
        let seen = started.output;
        while (started.session_id && !seen.includes("READY")) {
          started = (await stdin.execute("ready", { session_id: started.session_id, yield_time_ms: 2000 })).structuredContent as TerminalOutput;
          seen += started.output;
        }
      }
      const stopped = await stdin.execute("stop", { session_id: started.session_id!, chars: "\u0003", yield_time_ms: 5000 });
      let status = stopped.structuredContent as TerminalOutput;
      assert.equal(status.interrupt_sent, true, `expected interrupt_sent on Ctrl+C (tty=${tty}): ${JSON.stringify(status)}`);
      const exitDeadline = performance.now() + 15_000;
      let finalReceipt = stopped;
      while (status.exit_code === undefined && status.session_id !== undefined && performance.now() < exitDeadline) {
        finalReceipt = await stdin.execute("stop-drain", { session_id: status.session_id, yield_time_ms: 2000 });
        status = finalReceipt.structuredContent as TerminalOutput;
      }
      assert.ok(status.exit_code !== undefined && status.exit_code !== 0, `expected non-zero exit after Ctrl+C (tty=${tty}): ${JSON.stringify(status)}`);
      assert.equal(status.termination_reason, tty ? undefined : "ctrl_c", `unexpected termination_reason (tty=${tty}): ${JSON.stringify(status)}`);
      if (finalReceipt === stopped) {
        assert.ok(stopped.content.some(block => block.type === "text" && block.text.includes(tty ? `Exit ${status.exit_code} · Ctrl+C sent` : `Terminated (Ctrl+C) · exit ${status.exit_code}`)));
      }
    }
    const probe = session.agent.state.tools.find(tool => tool.name === "probe");
    assert.ok(probe);
    await probe.execute("nested-visibility", {});
    const pending = await exec.execute("reload", { cmd: shell("[Console]::WriteLine($PID); Start-Sleep -Seconds 30", "printf '%s\\n' $$; sleep 30"), yield_time_ms: 1000 });
    const running = pending.structuredContent as TerminalOutput;
    const pid = Number(running.output.trim());
    assert.ok(running.session_id && pid && alive(pid));
    const timers = t.mock.method(globalThis, "setTimeout");
    await session.reload();
    assert.ok(timers.mock.calls.some(call => call.arguments[1] === 30_000 && call.result?.hasRef() === false));
    timers.mock.restore();
    assert.deepEqual(errors, []);
    assert.equal(codemodeDefinitions().length, 1);
    assert.ok(alive(pid));
    assert.equal(await readFile(structured.full_output_path, "utf8"), full);
    assert.match(await readFile(nestedLog, "utf8"), /nested-060/);
    assert.equal(await readFile(recoveryPath, "utf8"), savedOutput);
    const reopenedSessions = session.agent.state.tools.find(tool => tool.name === "terminal_sessions")!;
    const resumed = await reopenedSessions.execute("list-after-reload", {});
    assert.match(JSON.stringify(resumed.structuredContent), new RegExp(`"session_id":${running.session_id}`));
    await reopenedSessions.execute("close-after-reload", { action: "close", session_id: running.session_id });
    const reloadedExec = session.agent.state.tools.find(tool => tool.name === "exec_command");
    assert.ok(reloadedExec);
    const reloaded = await reloadedExec.execute("reloaded", { cmd: shell("'RELOADED'", "printf 'RELOADED\\n'") });
    assert.equal((reloaded.structuredContent as TerminalOutput).output.trim(), "RELOADED");
    t.after(() => rm(dirname(structured.full_output_path!), { recursive: true, force: true }));
  } finally {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  }
});

test("real agent loop yields long codemode polling scripts to background, collects 42 via handle, and honors explicit yield_time_ms", { timeout: 90_000 }, async t => {
  const agentDir = join(cwd, "agent-bg");
  const settingsManager = SettingsManager.inMemory({ defaultTools: ["read", "edit", "write", "bash", "powershell", "codemode"], extensions: ["-builtin:codemode"] });
  const loader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager,
    additionalExtensionPaths: [fileURLToPath(new URL("../", import.meta.url))],
    extensionFactories: [{ name: "codemode", factory: createCodemodeExtension(), builtin: true, replaceable: true }],
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await loader.reload();
  const model = { provider: "test", api: "openai-completions" as const, id: "gpt-bg-loop-test", name: "BG loop test",
    baseUrl: "http://127.0.0.1", reasoning: false, input: ["text" as const], contextWindow: 8192, maxTokens: 1024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const { session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader: loader, sessionManager: SessionManager.inMemory(cwd), model });
  const errors: unknown[] = [];
  const makeReply = (content: AssistantMessage["content"], stopReason: "toolUse" | "stop") => {
    const message: AssistantMessage = {
      role: "assistant", api: model.api, provider: model.provider, model: model.id,
      content, stopReason, timestamp: Date.now(),
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "done", reason: stopReason, message });
    return stream;
  };
  const pollingScript = [
    `let r = await tools.exec_command({ cmd: ${JSON.stringify(node("setTimeout(() => console.log(42), 14000)"))} });`,
    "while (r.session_id !== undefined) {",
    "  r = await tools.write_stdin({ session_id: r.session_id });",
    "}",
    "text(r.output);",
  ].join("\n");
  try {
    await session.bindExtensions({ onError: error => errors.push(error) });
    session.agent.getApiKey = () => "offline-test";

    // 1. Default foreground wait on a 14s polling loop: model regains control around ~12s with a handle,
    // does other work in between, then collects the final output "42".
    let turn = 0;
    let t0 = 0;
    let tYield = 0;
    let jobId = "";
    let collectedText = "";
    let sideWorkText = "";
    session.agent.streamFunction = (_m, context) => {
      turn++;
      if (turn === 1) {
        t0 = performance.now();
        return makeReply([{ type: "toolCall", id: "bg-start", name: "codemode", arguments: { code: pollingScript } }], "toolUse");
      }
      const lastTool = [...context.messages].reverse().find(m => m.role === "toolResult");
      const lastText = lastTool && lastTool.role === "toolResult"
        ? lastTool.content.filter(c => c.type === "text").map(c => c.text).join("\n")
        : "";
      if (turn === 2) {
        tYield = performance.now() - t0;
        assert.match(lastText, /Script running in background/);
        const match = /job_id=(cm_\d+)/.exec(lastText);
        assert.ok(match, lastText);
        jobId = match[1]!;
        assert.ok(lastText.includes(`// @options: {"job_id": "${jobId}"`), lastText);
        // Do unrelated work while the original script continues in the background.
        return makeReply([{ type: "toolCall", id: "side-work", name: "codemode", arguments: { code: 'return "SIDE_OK";' } }], "toolUse");
      }
      if (turn === 3) {
        sideWorkText = lastText;
        assert.match(sideWorkText, /SIDE_OK/);
        return makeReply([{
          type: "toolCall",
          id: "bg-collect",
          name: "codemode",
          arguments: { code: `// @options: {"job_id": ${JSON.stringify(jobId)}, "yield_time_ms": 12000}\n// wait` },
        }], "toolUse");
      }
      if (turn === 4) {
        collectedText = lastText;
        assert.match(collectedText, /^Script completed\n/);
        assert.match(collectedText, /\b42\b/);
        // Duplicate collect must return a clean tombstone without failing.
        return makeReply([{
          type: "toolCall",
          id: "bg-dup",
          name: "codemode",
          arguments: { code: `// @options: {"job_id": ${JSON.stringify(jobId)}}\n// wait` },
        }], "toolUse");
      }
      assert.match(lastText, /already completed/);
      return makeReply([{ type: "text", text: "collected 42" }], "stop");
    };
    await session.agent.prompt("Run 14s loop with default foreground wait.");
    assert.equal(turn, 5);
    assert.ok(tYield >= 11_000 && tYield < 13_800, `expected foreground yield near 12s before 14s completion, got ${(tYield / 1000).toFixed(2)}s`);
    t.diagnostic(`Default codemode foreground yield: ${(tYield / 1000).toFixed(2)}s (job_id=${jobId})`);

    // 2. Single exec_command without a polling loop still finishes its 10s wait cleanly without spuriously backgrounding.
    let singleTurn = 0;
    let singleText = "";
    let singleSessionId = 0;
    session.agent.streamFunction = (_m, context) => {
      singleTurn++;
      if (singleTurn === 1) {
        return makeReply([{
          type: "toolCall",
          id: "single-exec",
          name: "codemode",
          arguments: { code: `const r = await tools.exec_command({ cmd: ${JSON.stringify(node("setTimeout(() => console.log(42), 14000)"))} }); text(r);` },
        }], "toolUse");
      }
      const lastTool = [...context.messages].reverse().find(m => m.role === "toolResult");
      singleText = lastTool && lastTool.role === "toolResult"
        ? lastTool.content.filter(c => c.type === "text").map(c => c.text).join("\n")
        : "";
      if (singleTurn === 2) {
        assert.match(singleText, /^Script completed\n/, singleText);
        assert.doesNotMatch(singleText, /Script running in background/, singleText);
        const sid = /"session_id":(\d+)/.exec(singleText)?.[1];
        assert.ok(sid, singleText);
        singleSessionId = Number(sid);
        return makeReply([{
          type: "toolCall",
          id: "single-close",
          name: "codemode",
          arguments: { code: `await tools.terminal_sessions({ action: "close", session_id: ${singleSessionId} }); return "closed";` },
        }], "toolUse");
      }
      return makeReply([{ type: "text", text: "closed" }], "stop");
    };
    await session.agent.prompt("Run single exec_command in codemode.");
    assert.equal(singleTurn, 3);

    // 3. Explicit extended yield_time_ms returns the final output 42 directly in one turn.
    let extTurn = 0;
    let extStart = 0;
    let extElapsed = 0;
    session.agent.streamFunction = (_m, context) => {
      extTurn++;
      if (extTurn === 1) {
        extStart = performance.now();
        return makeReply([{
          type: "toolCall",
          id: "ext-wait",
          name: "codemode",
          arguments: { code: `// @options: {"yield_time_ms": 20000}\n${pollingScript}` },
        }], "toolUse");
      }
      extElapsed = performance.now() - extStart;
      const lastTool = [...context.messages].reverse().find(m => m.role === "toolResult");
      const text = lastTool && lastTool.role === "toolResult"
        ? lastTool.content.filter(c => c.type === "text").map(c => c.text).join("\n")
        : "";
      assert.match(text, /^Script completed\n/, text);
      assert.match(text, /\b42\b/, text);
      assert.doesNotMatch(text, /Script running in background/, text);
      return makeReply([{ type: "text", text: "direct 42" }], "stop");
    };
    await session.agent.prompt("Run 14s loop with explicit 20s foreground wait.");
    assert.equal(extTurn, 2);
    assert.ok(extElapsed >= 13_500 && extElapsed < 20_000, `expected direct completion around 14s, got ${(extElapsed / 1000).toFixed(2)}s`);
    t.diagnostic(`Explicit 20s foreground wait completed directly in ${(extElapsed / 1000).toFixed(2)}s`);
    assert.deepEqual(errors, []);
  } finally {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  }
});
