import { randomUUID } from "node:crypto";
import { lstat, realpath, stat, unlink } from "node:fs/promises";
import { basename, join, matchesGlob, resolve, sep } from "node:path";
import type {
  MeasureStats,
  Predicate,
  ShellCulture,
  SpillOptions,
  SpillResult,
  TreeQueryEntry,
  TreeQueryOptions,
} from "../fs-types.ts";
import { MAX_OUTPUT_BYTES } from "../output.ts";
import { supported } from "../shell-lexer.ts";
import {
  and,
  canPushPredicate,
  glob,
  hasNonStandardAsciiCaseLocale,
  isPsRegexPortable,
  stripPredicateForRust,
} from "../shell-predicates.ts";
import type { ShellPlan, Source, Target } from "../shell-plan.ts";
import { filterProcess, scalar, valueText, type Row } from "../shell-render.ts";
import type { Stage } from "../shell-stages.ts";
import {
  collate,
  comparePathComponents,
  compareSortVal,
  compareValues,
  displayPath,
  eol,
  evalWhere,
  fileRow,
  MAX_LOG_BYTES,
  measure,
  propertySort,
  psExtension,
  slice,
  sortValue,
  windows,
  type Context,
} from "./eval.ts";
import { grepRows, rollupRow, wcValue } from "./sources.ts";

function pushTree(
  source: Extract<Source, { op: "tree" }>,
  stages: Stage[],
  member: string | undefined,
  single: boolean,
) {
  const o = { ...source.options };
  if (
    stages[0]?.op === "sort" &&
    !stages[0].unique &&
    stages[0].top === undefined &&
    stages[0].bottom === undefined &&
    (stages[1]?.op === "wc" || stages[1]?.op === "measure" || (stages.length === 1 && member === "count"))
  )
    stages.shift();
  while (
    stages[0]?.op === "where" &&
    !source.names &&
    source.style === "gci" &&
    canPushPredicate(stages[0].predicate, o.entry_kind)
  ) {
    const s = stages.shift() as Extract<Stage, { op: "where" }>;
    o.predicate = and(o.predicate, stripPredicateForRust(s.predicate));
  }
  const countMember = member === "count" || member === "array_count";
  let counted = false,
    aggregate: Extract<Stage, { op: "measure" }> | undefined,
    grouped = false,
    multiBudget: { skip: number; first: number } | undefined;
  const postFiltered = Boolean(source.attrFilter || source.impossible || source.strictAfterMs !== undefined);
  if (source.maxResults !== undefined && !postFiltered) {
    o.limit = source.maxResults;
    if (
      single &&
      stages[0]?.op === "select" &&
      stages[0].first !== undefined &&
      stages[0].last === undefined &&
      stages[0].skip === undefined &&
      stages[0].skipLast === undefined &&
      !stages[0].unique
    ) {
      o.limit = Math.min(source.maxResults, stages[0].first);
      if (stages[0].expand || stages[0].columns)
        stages[0] = { op: "select", expand: stages[0].expand, columns: stages[0].columns };
      else stages.shift();
    }
  } else if (
    !single &&
    !postFiltered &&
    !source.sortPath &&
    !source.listing &&
    source.maxResults === undefined &&
    (source.style === "gci" || source.style === "rg-files" || source.style === "fd" || source.style === "find")
  ) {
    const select = stages[0];
    if (
      select?.op === "select" &&
      !select.unique &&
      select.first !== undefined &&
      select.first > 0 &&
      select.last === undefined &&
      select.skipLast === undefined &&
      (select.skip ?? 0) + select.first <= 2_000_000
    ) {
      const afterOp = select.expand || select.columns ? "select" : stages[1]?.op;
      if (afterOp !== "sls" && afterOp !== "rollup") {
        multiBudget = { skip: select.skip ?? 0, first: select.first };
        if (select.expand || select.columns)
          stages[0] = { op: "select", expand: select.expand, columns: select.columns };
        else stages.shift();
      }
    }
  } else if (single && !postFiltered && !source.sortPath && source.maxResults === undefined) {
    const sort = stages[0];
    if (
      sort?.op === "sort" &&
      source.style === "gci" &&
      !source.names &&
      (!sort.keys || sort.keys.length <= 1) &&
      !sort.unique &&
      !sort.caseSensitive &&
      sort.top === undefined &&
      sort.bottom === undefined &&
      propertySort[sort.key] &&
      !(sort.key === "Length" && !sort.desc && o.entry_kind !== "ps_files")
    ) {
      o.sort_by = propertySort[sort.key];
      o.descending = sort.desc;
      stages.shift();
    }
    // In the C locale find's printed paths and normalized relative paths have the
    // same byte order. Push sort + head into the bounded native heap.
    if (
      stages[0]?.op === "sort" &&
      stages[0].external &&
      source.style === "find" &&
      !source.listing &&
      !windows &&
      /^(?:C(?:\.UTF-?8)?|POSIX)$/i.test(
        process.env.LC_ALL || process.env.LC_COLLATE || process.env.LANG || "C",
      ) &&
      !stages[0].unique &&
      !stages[0].numeric &&
      !stages[0].human &&
      stages[1]?.op === "select" &&
      stages[1].first !== undefined &&
      !stages[1].unique &&
      stages[1].skipLast === undefined
    ) {
      o.sort_by = "path";
      o.descending = stages[0].desc;
      stages.shift();
    }
    const select = stages[0];
    if (
      select?.op === "select" &&
      !select.unique &&
      select.skipLast === undefined &&
      (select.first !== undefined || select.last !== undefined || select.skip !== undefined) &&
      !(select.last !== undefined && (select.first !== undefined || select.skip !== undefined))
    ) {
      o.limit = select.first;
      o.skip = select.skip;
      o.tail = select.last;
      if (select.expand || select.columns)
        stages[0] = { op: "select", expand: select.expand, columns: select.columns };
      else stages.shift();
    }
  }
  if (source.sortPath) o.max_collect = Math.min(o.max_collect ?? 5_000, 5_000);
  if (o.limit !== undefined && o.max_collect !== null)
    o.max_collect = Math.max(o.max_collect ?? 0, Math.min(2_000_000, (o.skip ?? 0) + o.limit));
  const s = stages[0];
  if (
    !multiBudget &&
    !postFiltered &&
    source.maxResults === undefined &&
    ((s?.op === "measure" && !s.field && !s.stats.length) || s?.op === "wc")
  ) {
    o.mode = "count";
    counted = true;
    stages.shift();
    if (s.op === "measure") aggregate = s;
  } else if (!multiBudget && !postFiltered && source.maxResults === undefined && !stages.length && countMember) {
    o.mode = "count";
    counted = true;
  } else if (
    !multiBudget &&
    !postFiltered &&
    o.limit === undefined &&
    o.tail === undefined &&
    !o.skip &&
    s?.op === "measure" &&
    s.field === "Length" &&
    !source.names &&
    source.style === "gci"
  ) {
    o.mode = "measure";
    aggregate = s;
    stages.shift();
  } else if (
    !multiBudget &&
    !postFiltered &&
    s?.op === "group" &&
    s.field === "Extension" &&
    source.style === "gci" &&
    !source.names &&
    o.limit === undefined &&
    o.tail === undefined &&
    !o.skip &&
    (s.noElement || selectsGroupScalars(stages.slice(1)))
  ) {
    o.mode = "group_ext";
    grouped = true;
    stages.shift();
  }
  if (
    (o.mode ?? "entries") === "entries" &&
    o.tail === undefined &&
    o.limit !== undefined &&
    o.limit > 0 &&
    !source.listing &&
    ((source.style === "gci" && o.powershell_order && (!o.sort_by || o.sort_by === "none")) ||
      ((source.style === "rg-files" || source.style === "fd") &&
        !o.powershell_order &&
        !o.directory_order &&
        !o.sort_directory_names &&
        (!o.sort_by || o.sort_by === "none")) ||
      (source.style === "find" &&
        !o.powershell_order &&
        !o.directory_order &&
        !o.sort_directory_names &&
        o.sort_by === "traversal"))
  ) {
    o.early_stop = true;
  }
  return { o, counted, aggregate, grouped, multiBudget };
}
function selectsGroupScalars(stages: Stage[]): boolean {
  for (const s of stages) {
    if (
      s.op === "sort" &&
      (s.keys ? s.keys.every((k) => k === "Count" || k === "Name") : s.key === "Count" || s.key === "Name")
    )
      continue;
    if (s.op !== "select") return false;
    if (s.expand) return s.expand === "Count" || s.expand === "Name";
    if (s.columns) return s.columns.every((c) => c.field === "Name" || c.field === "Count");
  }
  return false;
}
function buildTreeSpill(
  source: Extract<Source, { op: "tree" }>,
  t: Target,
  expandFullName: boolean,
  logPath: string,
  maxOutputBytes: number,
): SpillOptions {
  const dir_suffix = source.style === "fd" ? sep : "";
  const base = {
    log_path: logPath,
    max_output_bytes: maxOutputBytes,
    max_log_bytes: MAX_LOG_BYTES,
    dir_suffix,
    eol,
  };
  if (expandFullName || source.absolute) return { ...base, use_root_prefix: true, sep };
  if (source.style === "gci" && source.names) return { ...base, use_root_basename: true, sep };
  const slash = windows && !["find", "grep", "du"].includes(source.style) ? sep : "/";
  const prefix =
    t.display === "." && t.implicit && ["rg", "rg-files", "fd", "grep"].includes(source.style)
      ? ""
      : source.style === "fd" && t.display === "."
        ? "./"
        : t.display + (/[\\/]$/.test(t.display) ? "" : slash);
  return {
    ...base,
    prefix,
    empty_rel: t.display,
    sep: slash,
  };
}
export async function tree(
  plan: ShellPlan,
  source: Extract<Source, { op: "tree" }>,
  stages: Stage[],
  ctx: Context,
  maxOutputBytes: number,
): Promise<{
  rows: Row[];
  consumedMember: boolean;
  code: number;
  spilled?: { result: SpillResult; logPath: string };
}> {
  const { o, counted, aggregate, grouped, multiBudget } = pushTree(
    source,
    stages,
    plan.member,
    plan.targets.length === 1,
  );
  const rows: Row[] = [];
  let matched = 0;
  const stats: MeasureStats = { count: 0, sum: 0, min: null, max: null, avg: null };
  const groups = new Map<string, { name: string; count: number }>();
  const next = stages[0];
  const expandFullName =
    source.style === "gci" &&
    !source.names &&
    !counted &&
    !grouped &&
    !aggregate &&
    stages.length === 1 &&
    next.op === "select" &&
    next.expand === "FullName" &&
    !next.columns &&
    !next.unique &&
    next.first === undefined &&
    next.last === undefined &&
    next.skip === undefined &&
    next.skipLast === undefined;
  if (expandFullName) stages.shift();
  const fuse =
    next?.op === "sls" &&
    !source.names &&
    !grouped &&
    !counted &&
    !aggregate &&
    !source.attrFilter &&
    !source.impossible;
  if (fuse) stages.shift();
  if (
    !fuse &&
    source.strictAfterMs === undefined &&
    (source.style !== "gci" || source.names || expandFullName || counted || grouped)
  ) {
    o.omit_metadata = true;
  }
  const canSpill =
    plan.targets.length === 1 &&
    !stages.length &&
    !plan.member &&
    !counted &&
    !aggregate &&
    !grouped &&
    !fuse &&
    !source.listing &&
    !source.attrFilter &&
    !source.impossible &&
    !source.sortPath &&
    source.strictAfterMs === undefined &&
    (expandFullName || source.names || source.style !== "gci");
  // A folder-size pipeline over immediate children is one subtree census, including
  // when -Force differs between the outer and inner Get-ChildItem commands.
  if (
    next?.op === "rollup" &&
    source.style === "gci" &&
    !source.names &&
    !source.attrFilter &&
    !source.impossible &&
    o.max_depth === 1 &&
    !o.predicate &&
    o.limit === undefined &&
    !o.skip &&
    o.tail === undefined &&
    !o.sort_by &&
    !o.name_globs &&
    !o.all_name_globs &&
    plan.targets.every((t) => !t.wildcard) &&
    ["all", "ps_dirs"].includes(o.entry_kind ?? "all")
  ) {
    stages.shift();
    for (const t of plan.targets) {
      supported((await lstat(t.path)).isDirectory());
      const d = await ctx.fs().du(
        t.path,
        {
          max_depth: 1,
          limit: 100001,
          include_files: o.entry_kind !== "ps_dirs",
          apparent_size: true,
          files_only_size: true,
          count_links: true,
          skip_root_hidden: o.skip_win_hidden,
          skip_hidden: !next.spec.force,
        },
        ctx.signal,
      );
      supported((!d.error_count || next.spec.silent) && d.entries.length < 100001);
      for (const e of d.entries.sort(
        (a, b) => Number(b.is_dir) - Number(a.is_dir) || collate(a.path, b.path),
      )) {
        const path = join(t.path, e.path);
        const row: Row = {
          kind: "entry",
          path,
          name: e.path,
          parent: t.path,
          extension: psExtension(e.path),
          mtime: 0,
          dir: e.is_dir,
          length: e.logical_bytes,
        };
        rows.push(rollupRow(row, e.file_count ? e.logical_bytes : null, next.spec.columns));
      }
    }
    return { rows, consumedMember: false, code: 0 };
  }
  for (const t of plan.targets) {
    let remainingBudget: number | undefined;
    if (multiBudget) {
      remainingBudget = multiBudget.skip + multiBudget.first - rows.length;
      if (remainingBudget <= 0) break;
    } else if (
      source.maxResults !== undefined &&
      !source.attrFilter &&
      !source.impossible &&
      source.strictAfterMs === undefined &&
      plan.targets.length > 1
    ) {
      remainingBudget = source.maxResults - rows.length;
      if (remainingBudget <= 0) break;
    }
    const info = await lstat(t.path);
    supported(!info.isSymbolicLink() || source.style === "find");
    if (source.style === "fd") supported(info.isDirectory());
    if (source.impossible) continue;
    const options = { ...o, path_prefix: t.display };
    if (remainingBudget !== undefined) {
      options.skip = 0;
      options.limit = options.limit !== undefined ? Math.min(options.limit, remainingBudget) : remainingBudget;
      options.max_collect = Math.max(options.max_collect ?? 0, Math.min(2_000_000, options.limit));
      if (
        !source.listing &&
        ((source.style === "gci" && options.powershell_order && (!options.sort_by || options.sort_by === "none")) ||
          ((source.style === "rg-files" || source.style === "fd") &&
            !options.powershell_order &&
            !options.directory_order &&
            !options.sort_directory_names &&
            (!options.sort_by || options.sort_by === "none")) ||
          (source.style === "find" && options.sort_by === "traversal"))
      ) {
        options.early_stop = true;
      }
    }
    if (
      source.plainChildren &&
      !t.wildcard &&
      !t.literal &&
      info.isDirectory() &&
      options.name_globs?.length &&
      !options.name_globs.some((g) => matchesGlob(basename(t.path).toLowerCase(), g.pattern.toLowerCase()))
    )
      continue;
    if (t.wildcard) options.all_name_globs = [...(options.all_name_globs ?? []), glob(t.wildcard, false)];
    if (!info.isDirectory() && source.style !== "find") options.min_depth = 0;
    if (fuse) {
      supported(options.entry_kind !== "ps_dirs");
      const result = await grepRows(
        plan,
        {
          op: "grep",
          style: "sls",
          pattern: next.search.pattern,
          numbers: true,
          options: {
            ...next.search.options,
            candidates: options,
            ignore_errors: options.ignore_errors || next.search.options.ignore_errors,
          },
        },
        [t],
        ctx,
        stages,
      );
      rows.push(...result.rows);
      continue;
    }
    const spillLogPath = canSpill ? join(ctx.outputDirectory, `spill-${randomUUID()}.log`) : undefined;
    if (spillLogPath) options.spill = buildTreeSpill(source, t, expandFullName, spillLogPath, maxOutputBytes);
    let result;
    try {
      result = await ctx.fs().treeQuery(t.path, options, ctx.signal);
    } catch (err) {
      if (spillLogPath) await unlink(spillLogPath).catch(() => {});
      throw err;
    }
    if (result.truncated && result.spill?.log_written && spillLogPath)
      await unlink(spillLogPath).catch(() => {});
    supported(!result.truncated);
    if (source.attrFilter) {
      result.entries = result.entries.filter((e) => {
        supported(e.attributes !== undefined);
        const a = e.attributes;
        return source.attrFilter!.some((c) => (a & c.require) === c.require && (a & c.forbid) === 0);
      });
      result.total_matched = result.entries.length;
    }
    if (source.strictAfterMs !== undefined) {
      const cutoffNs = BigInt(source.strictAfterMs) * 1_000_000n;
      const kept: TreeQueryEntry[] = [];
      for (const e of result.entries) {
        ctx.signal?.throwIfAborted();
        if (e.mtime_ms === source.strictAfterMs) {
          const st = await lstat(resolve(t.path, e.rel_path), { bigint: true });
          if (st.mtimeNs <= cutoffNs) continue;
        }
        kept.push(e);
      }
      result.entries = kept;
      result.total_matched = kept.length;
    }
    if (source.sortPath) {
      result.entries.sort((a, b) => comparePathComponents(a.rel_path, b.rel_path));
    }
    let n = Math.max(0, result.total_matched - (options.skip ?? 0));
    n = Math.min(n, options.limit ?? Infinity, options.tail ?? Infinity);
    matched += n;
    if (result.spill && spillLogPath) {
      return {
        rows: [],
        consumedMember: false,
        code: ["where", "dir", "rg-files"].includes(source.style) && !matched ? 1 : 0,
        spilled: { result: result.spill, logPath: spillLogPath },
      };
    }
    if (result.measure) {
      const m = result.measure;
      stats.count += m.count;
      stats.sum += m.sum;
      if (m.min !== null) stats.min = Math.min(stats.min ?? m.min, m.min);
      if (m.max !== null) stats.max = Math.max(stats.max ?? m.max, m.max);
    }
    for (const g of result.groups) {
      const key = g.key.toLowerCase();
      const row = groups.get(key) ?? { name: g.key, count: 0 };
      row.count += g.count;
      groups.set(key, row);
    }
    if (source.listing && !counted) {
      const names = result.entries.map((e) => displayPath(t, e.rel_path, "find"));
      for (let i = 0; i < names.length; i += 100) {
        const data = await filterProcess(
          "find",
          [...names.slice(i, i + 100), "-maxdepth", "0", "-ls"],
          plan.cwd,
          "",
          ctx.signal,
        );
        rows.push(
          ...data
            .toString("utf8")
            .replace(/\r?\n$/, "")
            .split(/\r?\n/)
            .map(scalar),
        );
      }
    } else if (expandFullName) {
      const root = resolve(result.root || t.path);
      const rootPrefix = root.endsWith(sep) ? root : root + sep;
      for (const e of result.entries)
        rows.push(scalar(e.rel_path ? rootPrefix + e.rel_path.replaceAll("/", sep) : root));
    } else {
      const root = result.root || t.path;
      for (const e of result.entries) {
        if (source.style === "gci") {
          rows.push(
            source.names
              ? scalar(e.rel_path ? e.rel_path.split("/").join(sep) : basename(root))
              : fileRow(root, e),
          );
          continue;
        }
        let value = source.absolute ? resolve(root, e.rel_path) : displayPath(t, e.rel_path, source.style);
        if (source.style === "fd" && e.is_dir) value += sep;
        rows.push(scalar(value));
      }
    }
  }
  if (multiBudget) {
    if (multiBudget.skip > 0) rows.splice(0, multiBudget.skip);
    if (rows.length > multiBudget.first) rows.splice(multiBudget.first);
    matched = rows.length;
  }
  if (source.maxResults !== undefined && rows.length > source.maxResults) {
    rows.splice(source.maxResults);
    matched = Math.min(matched, source.maxResults);
  }
  let consumedMember = false;
  if (aggregate) {
    stats.avg = stats.count ? stats.sum / stats.count : null;
    if (!aggregate.field || stats.count)
      rows.push(measure(counted ? matched : stats.count, counted ? undefined : stats, aggregate));
  } else if (counted) {
    rows.push(scalar(plan.stages.some((s) => s.op === "wc") ? await wcValue(matched, plan.cwd, ctx.wcWidthCache) : matched));
    consumedMember =
      (plan.member === "count" || plan.member === "array_count") && !plan.stages.some((s) => s.op === "wc");
  } else if (grouped) {
    rows.push(
      ...[...groups.values()]
        .sort((a, b) => collate(a.name, b.name))
        .map((g) => ({ kind: "group" as const, ...g })),
    );
  }
  return {
    rows,
    consumedMember,
    code: ["where", "dir", "rg-files"].includes(source.style) && !matched ? 1 : 0,
  };
}
