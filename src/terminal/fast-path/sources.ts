import { readdir, stat } from "node:fs/promises";
import { basename, join, matchesGlob, resolve, sep } from "node:path";
import type { MeasureStats, ShellCulture, ShellGrepOptions } from "../fs-types.ts";
import { supported } from "../shell-lexer.ts";
import { glob } from "../shell-predicates.ts";
import type { ShellPlan, Source, Target } from "../shell-plan.ts";
import { filterProcess } from "../shell-pwsh-render.ts";
import { field, isDirInfo, project, scalar, valueText, type Row } from "../shell-render.ts";
import type { Column, Stage } from "../shell-stages.ts";
import {
  collate,
  compareValues,
  displayPath,
  measure,
  windows,
  type Context,
} from "./eval.ts";

function human(n: number): string {
  if (n < 1024) return String(n);
  const p = Math.min(6, Math.floor(Math.log(n) / Math.log(1024)));
  const size = n / 1024 ** p,
    rounded = size < 10 ? Math.ceil(size * 10) / 10 : Math.ceil(size);
  return (rounded < 10 ? rounded.toFixed(1) : String(rounded)) + "KMGTPE"[p - 1];
}
async function duTargets(targets: Target[]) {
  const expanded: Target[] = [];
  for (const t of targets) {
    if (!t.wildcard) {
      expanded.push(t);
      continue;
    }
    const names = (await readdir(t.path))
      .filter((n) => !n.startsWith(".") && matchesGlob(n, t.wildcard!))
      .sort(collate);
    supported(names.length);
    for (const name of names)
      expanded.push({ path: join(t.path, name), display: t.display.slice(0, -t.wildcard.length) + name });
  }
  return expanded;
}
export async function disk(plan: ShellPlan, s: Extract<Source, { op: "du" }>, ctx: Context) {
  const rows: Row[] = [];
  let total = 0;
  const emit = (n: number, path: string) =>
    rows.push(scalar((s.unit === "human" ? human(n) : Math.ceil(n / s.unit)) + "\t" + path));
  const only = plan.targets.length === 1 ? plan.targets[0] : undefined;
  if (only?.wildcard === "*" && s.summary) {
    const result = await ctx
      .fs()
      .du(
        only.path,
        { ...s.options, max_depth: 1, include_files: true, skip_root_dotfiles: true, shell_order: false },
        ctx.signal,
      );
    supported(
      (!result.error_count || plan.silent) &&
        result.entries.length > 0 &&
        result.entries.length < 100001 &&
        !result.multiple_links,
    );
    const key = s.options.apparent_size ? "logical_bytes" : "allocated_bytes";
    for (const entry of result.entries.sort((a, b) => collate(a.path, b.path))) {
      emit(entry[key], only.display.slice(0, -1) + entry.path);
      total += entry[key];
    }
    if (s.total) emit(total, "total");
    return rows;
  }
  const targets = await duTargets(plan.targets);
  if (targets.length > 1) {
    const ordered = targets.map((t) => (windows ? t.path.toLowerCase() : t.path)).sort();
    supported(ordered.every((p, i) => !i || (p !== ordered[i - 1] && !p.startsWith(ordered[i - 1] + sep))));
  }
  for (const t of targets) {
    if (s.options.exclude_globs?.some((g) => matchesGlob(basename(t.path), g) || matchesGlob(t.display, g)))
      continue;
    const du = await ctx.fs().du(t.path, { ...s.options, detect_links: targets.length > 1 }, ctx.signal);
    supported(
      (!du.error_count || plan.silent) &&
        du.entries.length < 100001 &&
        (!du.multiple_links || (s.summary && targets.length === 1)),
    );
    const bytes = s.options.apparent_size ? "logical_bytes" : "allocated_bytes";
    for (const e of du.entries) emit(e[bytes], displayPath(t, e.path, "du"));
    emit(du[bytes], t.display);
    total += du[bytes];
  }
  if (s.total) emit(total, "total");
  return rows;
}
export async function grepRows(
  plan: ShellPlan,
  s: Extract<Source, { op: "grep" }>,
  targets: Target[],
  ctx: Context,
  stages: Stage[],
  pushCount = false,
) {
  const rows: Row[] = [];
  const countStage = stages[0];
  const reduce =
    pushCount &&
    (countStage?.op === "wc" ||
      (countStage?.op === "measure" && !countStage.field && !countStage.stats.length)) &&
    !s.options.mode &&
    !(countStage.op === "measure" && countStage.line && (s.options.before_context || s.options.after_context)) &&
    (s.style === "sls" || (!s.options.before_context && !s.options.after_context));
  let matches = 0;
  for (const t of targets) {
    const info = await stat(t.path);
    const o: ShellGrepOptions = { ...s.options };
    if (t.wildcard) {
      if (s.style === "sls")
        o.candidates = {
          powershell_order: true,
          ...o.candidates,
          max_depth: o.candidates?.max_depth ?? 1,
          all_name_globs: [...(o.candidates?.all_name_globs ?? []), glob(t.wildcard, false)],
        };
      else o.include_globs = [t.wildcard, ...(o.include_globs ?? [])];
    }
    if (
      stages[0]?.op === "select" &&
      !stages[0].unique &&
      stages[0].skipLast === undefined &&
      s.style !== "sls" &&
      !o.before_context &&
      !o.after_context &&
      !(o.mode === "count" && s.style === "rg")
    ) {
      const n = stages[0].first;
      if (n !== undefined) o.limit = (stages[0].skip ?? 0) + n;
    }
    supported(s.style !== "sls" || !info.isDirectory() || o.candidates !== undefined);
    if (reduce) o.limit = 0;
    const g = await ctx.fs().shellGrep(t.path, s.pattern, o, ctx.signal);
    supported(!g.truncated);
    matches += g.total_matches;
    let lastPath = "",
      lastNumber = 0,
      displayThrough = 0;
    for (const [i, row] of g.rows.entries()) {
      const path = info.isDirectory() ? resolve(t.path, row.path) : t.path;
      if (s.style === "sls") {
        if (!row.is_match) continue;
        const r: Extract<Row, { kind: "match" }> = {
          kind: "match",
          path,
          row,
          pattern: s.pattern,
          ignoreCase: !!o.ignore_case,
        };
        if (o.before_context || o.after_context) {
          r.before = [];
          r.after = [];
          r.displayBefore = [];
          r.displayAfter = [];
          if (lastPath !== path) displayThrough = 0;
          for (let j = i - 1; j >= 0 && i - j <= (o.before_context ?? 0); j--) {
            const v = g.rows[j];
            if (v.path !== row.path || v.line_number !== row.line_number - (i - j)) break;
            r.before.unshift(v.text);
            if (v.line_number > displayThrough) r.displayBefore.unshift(v.text);
          }
          let nextHit = false;
          for (let j = i + 1; j < g.rows.length && j - i <= (o.after_context ?? 0); j++) {
            const v = g.rows[j];
            if (v.path !== row.path || v.line_number !== row.line_number + j - i) break;
            r.after.push(v.text);
            nextHit ||= v.is_match;
            if (!nextHit) r.displayAfter.push(v.text);
          }
          lastPath = path;
          displayThrough = row.line_number + r.displayAfter.length;
        }
        rows.push(r);
        continue;
      }
      const name = info.isDirectory() ? displayPath(t, row.path, s.style) : t.display;
      if (o.mode === "files_without_match" || o.mode === "files_with_matches") {
        rows.push(scalar(name));
        continue;
      }
      const file = s.filename ?? (info.isDirectory() || targets.length > 1);
      if (o.mode === "count") {
        if (s.style !== "rg" || row.count) rows.push(scalar((file ? name + ":" : "") + row.count));
        continue;
      }
      const separator = row.is_match ? ":" : "-";
      if (
        (o.before_context || o.after_context) &&
        rows.length > 0 &&
        (lastPath !== name || row.line_number !== lastNumber + 1)
      )
        rows.push(scalar("--"));
      rows.push(
        scalar((file ? name + separator : "") + (s.numbers ? row.line_number + separator : "") + row.text),
      );
      lastPath = name;
      lastNumber = row.line_number;
    }
  }
  if (reduce) {
    stages.shift();
    rows.push(
      countStage.op === "wc"
        ? scalar(await wcValue(matches, plan.cwd, ctx.wcWidthCache))
        : measure(matches, undefined, countStage),
    );
  }
  return { rows, code: s.style === "sls" || matches > 0 ? 0 : 1 };
}
export function rollupRow(row: Row, bytes: number | null, columns: Column[]): Row {
  const object = project(row, columns, bytes);
  supported(object);
  return object;
}
export async function rollup(rows: Row[], s: Extract<Stage, { op: "rollup" }>, ctx: Context) {
  const result: Row[] = [];
  for (const row of rows) {
    supported(row.kind === "entry");
    const du = await ctx.fs().du(
      row.path,
      {
        apparent_size: true,
        include_files: false,
        max_depth: 0,
        limit: 0,
        files_only_size: true,
        count_links: true,
        skip_hidden: !s.spec.force,
      },
      ctx.signal,
    );
    supported(!du.error_count || s.spec.silent);
    result.push(rollupRow(row, du.file_count ? du.logical_bytes : null, s.spec.columns));
  }
  return result;
}
export const strings = (rows: Row[]) =>
  rows.map((r) => {
    supported(r.kind === "text");
    return String(r.value);
  });
export function textSort(lines: string[], s: Extract<Stage, { op: "sort" }>) {
  function value(line: string) {
    const m = /^\s*([+-]?[\d.]+)\s*([KMGTPE]?)/i.exec(line);
    if (!m) return 0;
    const amount = Number(m[1]);
    if (!s.human) return amount;
    const unitPower = " KMGTPE".indexOf(m[2].toUpperCase());
    return amount * 1024 ** unitPower;
  }
  lines.sort(
    (a, b) =>
      ((s.numeric || s.human ? value(a) - value(b) : 0) || Buffer.compare(Buffer.from(a), Buffer.from(b))) *
      (s.desc ? -1 : 1),
  );
  return (s.unique ? [...new Set(lines)] : lines).map(scalar);
}
const defaultWcWidthCache: { promise?: Promise<number> } = {};
export async function wcValue(n: number, cwd: string, cache: { promise?: Promise<number> } = defaultWcWidthCache): Promise<string> {
  if (process.platform !== "darwin") return String(n);
  if (!cache.promise) {
    const pending = filterProcess("wc", ["-l"], cwd, "")
      .then((b) => b.toString().trimEnd().length)
      .catch((error) => {
        if (cache.promise === pending) cache.promise = undefined;
        throw error;
      });
    cache.promise = pending;
  }
  return String(n).padStart(await cache.promise);
}

export function measureRows(rows: Row[], s: Extract<Stage, { op: "measure" }>): Row[] | undefined {
  if (s.line) {
    let lines = 0;
    for (const row of rows) {
      if (row.kind === "text" && typeof row.value === "string") {
        const v = row.value;
        lines += (v.match(/\n/g)?.length ?? 0) + Number(!!v && !v.endsWith("\n"));
      } else if (row.kind === "match") {
        lines += 1 + (row.displayBefore?.length ?? 0) + (row.displayAfter?.length ?? 0);
      } else if (row.kind !== "object") lines++;
    }
    return [measure(lines, undefined, s)];
  }
  if (!s.field && !s.stats.length) return [measure(rows.length)];
  const stats: MeasureStats = { count: 0, sum: 0, min: null, max: null, avg: null };
  for (const row of rows) {
    const value = s.field ? field(row, s.field) : row.kind === "text" ? row.value : undefined;
    if (value === undefined) return undefined;
    // DirectoryInfo has no Length/DirectoryName. A projected property containing null does count.
    if (value === null && row.kind === "entry") continue;
    stats.count++;
    if (!s.stats.length || value === null) continue;
    if (typeof value !== "number") return undefined;
    stats.sum += value;
    stats.min = Math.min(stats.min ?? value, value);
    stats.max = Math.max(stats.max ?? value, value);
  }
  if (s.field && !stats.count) return [];
  stats.avg = stats.count ? stats.sum / stats.count : null;
  return [measure(stats.count, stats, s)];
}

export function noElementGroups(rows: Row[], key: string, culture?: ShellCulture): Row[] | undefined {
  const groups = new Map<string | number | boolean | null, Extract<Row, { kind: "group" }>>();
  for (const row of rows) {
    const value = field(row, key);
    if (value === undefined || isDirInfo(value)) return undefined;
    const id =
      typeof value === "string"
        ? value.toLocaleLowerCase()
        : value instanceof Date
          ? value.getTime()
          : value;
    const group = groups.get(id);
    if (group) {
      // Millisecond timestamp ties may differ at sub-millisecond NTFS tick resolution; defer to pwsh.
      if (value instanceof Date) return undefined;
      group.count++;
    } else {
      const name = valueText(value, false, false, culture);
      if (name === undefined) return undefined;
      groups.set(id, { kind: "group", name, value, count: 1 });
    }
  }
  return [...groups.values()].sort((a, b) => compareValues(a.value ?? null, b.value ?? null));
}
