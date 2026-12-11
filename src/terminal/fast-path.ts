import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ShellCulture, SpillResult } from "./fs-types.ts";
import { MAX_OUTPUT_BYTES, OutputBuffer, utf8FloorBoundary } from "./output.ts";
import type { TerminalOutput } from "./runtime.ts";
import { supported } from "./shell-lexer.ts";
import { planFastPath } from "./shell-plan.ts";
import type { Row } from "./shell-render.ts";
import { customIgnores, expandsInBash, MAX_LOG_BYTES, windows, type Context } from "./fast-path/eval.ts";
import { outputRows } from "./fast-path/output.ts";
import { disk, grepRows } from "./fast-path/sources.ts";
import { tree } from "./fast-path/tree-query.ts";

export { planFastPath } from "./shell-plan.ts";

const missMessages = new Map<string, string>();
const wcWidthCache: { promise?: Promise<number> } = {};

function noMatchMessage(style: "where" | "dir", cwd: string, signal?: AbortSignal): Promise<string> {
  const cached = missMessages.get(style);
  if (cached !== undefined) return Promise.resolve(cached);
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("Aborted"));
  return new Promise<string>((res, reject) => {
    const binary = join(process.env.SystemRoot!, "System32", style === "where" ? "where.exe" : "cmd.exe");
    execFile(
      binary,
      style === "where" ? [randomUUID()] : ["/d", "/c", "dir", "/b", randomUUID()],
      { cwd, env: { ...process.env, PATH: dirname(binary) }, windowsHide: true, timeout: 5_000, signal },
      (error, _out, err) => {
        if (error?.code === 1 && err) {
          missMessages.set(style, err);
          res(err);
        } else {
          reject(error?.name === "AbortError" ? error : new Error("Missing shell diagnostic"));
        }
      },
    );
  });
}

export async function tryExecuteFastPath(
  cmd: string,
  cwd: string,
  inputCtx: Context,
): Promise<TerminalOutput | null> {
  const ctx: Context = inputCtx.wcWidthCache ? inputCtx : { ...inputCtx, wcWidthCache };
  ctx.signal?.throwIfAborted();
  const plan = planFastPath(cmd, cwd);
  if (!plan) return null;
  const start = performance.now();
  try {
    supported(
      (await stat(cwd)).isDirectory() &&
        (await stat(plan.cwd)).isDirectory() &&
        !(await expandsInBash(plan)) &&
        !(await customIgnores(plan)),
    );
    for (const loc of plan.locations) supported((await stat(loc)).isDirectory());
    if (windows) {
      const expandShort = async (p: string) => {
        if (!p.includes("~")) return p;
        try {
          if ((await lstat(p)).isSymbolicLink()) return p;
          return await realpath(p);
        } catch {
          return p;
        }
      };
      plan.cwd = await expandShort(plan.cwd);
      for (const t of plan.targets) t.path = await expandShort(t.path);
    }
    ctx.signal?.throwIfAborted();
    const maxOutputBytes = Math.min(MAX_OUTPUT_BYTES, (ctx.maxTokens ?? 8000) * 4);
    const stages = [...plan.stages];
    let rows: Row[],
      code = 0,
      member = plan.member;
    if (plan.source.op === "tree") {
      const result = await tree(plan, plan.source, stages, ctx, maxOutputBytes);
      rows = result.rows;
      code = result.code;
      if (result.consumedMember) member = undefined;
      if (result.spilled && result.spilled.result.total_bytes > 0) {
        const { result: spill, logPath } = result.spilled;
        if (ctx.signal?.aborted) {
          if (spill.log_written) await unlink(logPath).catch(() => {});
          ctx.signal.throwIfAborted();
        }
        if (
          plan.stages.length &&
          !(windows && plan.lastExit && !plan.stages.some((s) => s.op === "wc" || s.op === "linegrep"))
        )
          code = 0;
        const output = new OutputBuffer(maxOutputBytes);
        output.originalBytes = spill.total_bytes;
        const head = Buffer.from(spill.head_b64, "base64");
        const tail = Buffer.from(spill.tail_b64, "base64");
        if (head.length) output.append(head);
        if (spill.omitted_bytes > 0) output.omit(spill.omitted_bytes);
        if (tail.length) output.append(tail);
        if (spill.log_written) ctx.retainLog(logPath);
        return {
          output: output.text,
          exit_code: code,
          wall_time_seconds: Math.round((performance.now() - start) / 100) / 10,
          original_token_count: Math.ceil(spill.total_bytes / 4),
          ...(spill.log_written
            ? { truncated: true, full_output_path: logPath, ...(spill.log_truncated ? { log_truncated: true } : {}) }
            : {}),
        };
      }
    } else if (plan.source.op === "du") rows = await disk(plan, plan.source, ctx);
    else {
      const result = await grepRows(plan, plan.source, plan.targets, ctx, stages, true);
      rows = result.rows;
      code = result.code;
    }
    const result = await outputRows(rows, stages, member, plan, ctx);
    let diagnostic = "";
    if ((plan.source.style === "where" || plan.source.style === "dir") && code === 1 && !plan.silent)
      diagnostic = await noMatchMessage(plan.source.style, plan.cwd, ctx.signal);
    if (
      plan.stages.length &&
      !(windows && plan.lastExit && !plan.stages.some((s) => s.op === "wc" || s.op === "linegrep"))
    )
      code = result.code;
    ctx.signal?.throwIfAborted();
    const bytes = Buffer.from(diagnostic + result.text);
    const output = new OutputBuffer(maxOutputBytes);
    output.originalBytes = bytes.length;
    output.append(bytes);
    let full_output_path: string | undefined;
    const partial = bytes.length > MAX_LOG_BYTES;
    if (output.truncated) {
      full_output_path = join(ctx.outputDirectory, ctx.allocLogId() + ".log");
      const end = partial ? utf8FloorBoundary(bytes, MAX_LOG_BYTES) : bytes.length;
      await writeFile(full_output_path, bytes.subarray(0, end), { flag: "wx", mode: 0o600 });
      ctx.retainLog(full_output_path);
    }
    return {
      output: output.text,
      exit_code: code,
      wall_time_seconds: Math.round((performance.now() - start) / 100) / 10,
      original_token_count: Math.ceil(bytes.length / 4),
      ...(full_output_path
        ? { truncated: true, full_output_path, ...(partial ? { log_truncated: true } : {}) }
        : {}),
    };
  } catch {
    ctx.signal?.throwIfAborted();
    return null;
  }
}
