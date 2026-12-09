import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { lstat, readdir, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, extname, join, matchesGlob, relative, resolve, sep } from "node:path";
import type { FsRuntime } from "./fs-runtime.ts";
import type {
  MeasureStats,
  Predicate,
  ShellCulture,
  ShellGrepOptions,
  SpillOptions,
  SpillResult,
  TreeQueryEntry,
  TreeQueryOptions,
} from "./fs-types.ts";
import { MAX_OUTPUT_BYTES, OutputBuffer, utf8FloorBoundary } from "./output.ts";
import type { TerminalOutput } from "./runtime.ts";
import { supported } from "./shell-lexer.ts";
import {
  and,
  canPushPredicate,
  glob,
  hasNonStandardAsciiCaseLocale,
  isPsRegexPortable,
  stripPredicateForRust,
} from "./shell-predicates.ts";
import { planFastPath, type ShellPlan, type Source, type Target } from "./shell-plan.ts";
import {
  doubleField,
  field,
  filterProcess,
  isDirInfo,
  project,
  renderObjects,
  scalar,
  valueText,
  type Row,
  type Value,
} from "./shell-render.ts";
import type { Column, Stage } from "./shell-stages.ts";

export { planFastPath } from "./shell-plan.ts";
interface Context {
  fs: () => Pick<FsRuntime, "treeQuery" | "shellGrep" | "du" | "shellCulture">;
  maxTokens?: number;
  signal?: AbortSignal;
  outputDirectory: string;
  allocLogId: () => number;
  retainLog: (path: string) => void;
}
const windows = process.platform === "win32";
const eol = windows ? "\r\n" : "\n";
const MAX_LOG_BYTES = 16 * 1024 * 1024;
function onPath(name: string, cwd: string): boolean {
  const env = process.env.PATH ?? "";
  return env.split(delimiter).some((d) => {
    const dir = d.replace(/^"|"$/g, "");
    const path = resolve(cwd, dir, name + (windows ? ".exe" : ""));
    try {
      accessSync(path, windows ? constants.F_OK : constants.X_OK);
      return statSync(path).isFile();
    } catch {
      return false;
    }
  });
}
async function expandsInBash(plan: ShellPlan) {
  if (!windows && (process.env.BASH_ENV || process.env["BASH_FUNC_" + plan.source.style + "%%"])) return true;
  for (const pattern of plan.shellGlobs) {
    const parent = dirname(pattern);
    if (/[*?[]/.test(parent)) return true;
    const base = basename(pattern);
    const entries = await readdir(resolve(plan.cwd, parent));
    if (entries.some((n) => (!n.startsWith(".") || base.startsWith(".")) && matchesGlob(n, base))) return true;
  }
  return false;
}
async function customIgnores(plan: ShellPlan) {
  if (plan.binaries?.some((b) => !onPath(b, plan.cwd))) return true;
  if (!plan.binary) return false;
  if (!onPath(plan.binary, plan.cwd) || (plan.binary === "rg" && process.env.RIPGREP_CONFIG_PATH)) return true;
  for (const t of plan.targets) {
    let dir = (await stat(t.path)).isDirectory() ? t.path : dirname(t.path);
    for (;;) {
      if ([".ignore", ".rgignore", ".fdignore"].some((name) => existsSync(join(dir, name)))) return true;
      if (existsSync(join(dir, ".git")) || dirname(dir) === dir) break;
      dir = dirname(dir);
    }
  }
  return false;
}
// Obtain the localized diagnostic without repeating a recursive walk.
// Cache only resolved diagnostics so concurrent callers keep independent AbortSignals and timeouts.
const missMessages = new Map<string, string>();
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
function displayPath(t: Target, rel: string, style: string) {
  const native = windows ? rel.replaceAll("/", sep) : rel;
  if (!rel) return t.display;
  if (t.display === "." && t.implicit && ["rg", "rg-files", "fd", "grep"].includes(style)) return native;
  if (style === "fd" && t.display === ".") return "./" + native;
  const slash = windows && !["find", "grep", "du"].includes(style) ? sep : "/";
  return t.display + (/[\\/]$/.test(t.display) ? "" : slash) + (slash === "/" ? rel : native);
}
const collate = (a: string, b: string) => a.localeCompare(b);
const psCollator = new Intl.Collator(undefined, { sensitivity: "accent" });
const psCaseCollator = new Intl.Collator(undefined, { sensitivity: "variant", caseFirst: "lower" });
const MISSING = Symbol("missing");
type SortVal = Value | typeof MISSING;
function compareValues(a: Value, b: Value, caseSensitive = false): number {
  if (a === null) return b === null ? 0 : -1;
  if (b === null) return 1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  const sa = isDirInfo(a) ? a.path : String(a);
  const sb = isDirInfo(b) ? b.path : String(b);
  return (caseSensitive ? psCaseCollator : psCollator).compare(sa, sb);
}
function compareSortVal(a: SortVal, b: SortVal, desc: boolean, caseSensitive: boolean): number {
  if (a === MISSING || b === MISSING) return a === b ? 0 : a === MISSING ? 1 : -1;
  return compareValues(a, b, caseSensitive) * (desc ? -1 : 1);
}
function sortValue(row: Row, key: string): SortVal | undefined {
  if (row.kind === "entry") {
    if (row.dir && (key === "Length" || key === "DirectoryName" || key === "Directory")) return MISSING;
    if (!row.dir && key === "Parent") return MISSING;
  }
  return field(row, key);
}
const whereFieldMap: Record<string, string> = {
  fullname: "FullName",
  name: "Name",
  directoryname: "DirectoryName",
  directory: "Directory",
  parent: "Parent",
  basename: "BaseName",
  mode: "Mode",
  extension: "Extension",
};
function psWildcardMatch(
  text: string,
  pattern: string,
  caseSensitive: boolean,
  locale?: string,
): boolean | undefined {
  // Backtick escapes, bracket character classes, non-standard case locales (tr/az/cu/POSIX), and non-ASCII strings/patterns have culture/UTF-16 rules; defer cleanly.
  if (!caseSensitive && hasNonStandardAsciiCaseLocale(locale)) return undefined;
  if (pattern.includes("`") || pattern.includes("[") || /[^\x00-\x7f]/.test(text) || /[^\x00-\x7f]/.test(pattern))
    return undefined;
  const re = "^" + pattern.replace(/[.+^${}()|\\]/g, "\\$&").replaceAll("*", "[\\s\\S]*").replaceAll("?", "[\\s\\S]") + "$";
  return new RegExp(re, caseSensitive ? "" : "i").test(text);
}
function evalWhere(row: Row, p: Predicate, locale?: string): boolean | undefined {
  switch (p.op) {
    case "all": {
      for (const term of p.terms) {
        const hit = evalWhere(row, term, locale);
        if (hit === undefined) return undefined;
        if (!hit) return false;
      }
      return true;
    }
    case "any": {
      for (const term of p.terms) {
        const hit = evalWhere(row, term, locale);
        if (hit === undefined) return undefined;
        if (hit) return true;
      }
      return false;
    }
    case "not": {
      const hit = evalWhere(row, p.term, locale);
      return hit === undefined ? undefined : !hit;
    }
    case "kind":
      if (row.kind === "entry") return p.value === "ps_files" ? !row.dir : row.dir;
      if (row.kind === "object") {
        const v = field(row, "PSIsContainer");
        return typeof v === "boolean" ? (p.value === "ps_files" ? !v : v) : undefined;
      }
      return undefined;
    case "range": {
      if (p.field === "mtime") {
        const v =
          row.kind === "entry"
            ? row.mtime
            : (() => {
                const d = field(row, "LastWriteTime");
                return d instanceof Date ? d.getTime() : undefined;
              })();
        if (v === undefined) return undefined;
        return (p.min === undefined || v >= p.min) && (p.max === undefined || v <= p.max);
      }
      if (p.field === "length") {
        if (row.kind === "entry" && row.dir) {
          // Scriptblock `$_.Length` evaluates PowerShell's scalar length 1 for DirectoryInfo;
          // simplified `Where-Object Length` sees missing property ($null, where $null -lt/-le N is True).
          if (p.script) return (p.min === undefined || 1 >= p.min) && (p.max === undefined || 1 <= p.max);
          return p.min === undefined && p.max !== undefined;
        }
        const v = field(row, "Length");
        if (v === undefined) return undefined;
        if (v === null) return p.min === undefined && p.max !== undefined;
        if (typeof v !== "number") return undefined;
        return (p.min === undefined || v >= p.min) && (p.max === undefined || v <= p.max);
      }
      return undefined;
    }
    case "text": {
      const canonical = whereFieldMap[p.field];
      const v = canonical ? field(row, canonical) : undefined;
      if (v === undefined) return undefined;
      if (v !== null && typeof v !== "string" && !isDirInfo(v)) return undefined;
      let hit: boolean | undefined;
      if (p.exact !== undefined) {
        // DirectoryInfo does not equal strings under PowerShell -eq, and non-ASCII strings / non-standard case locales require .NET collation.
        if (isDirInfo(v)) return undefined;
        if (!p.filter.case_sensitive && hasNonStandardAsciiCaseLocale(locale)) return undefined;
        if (v === null) hit = false;
        else {
          if (/[^\x00-\x7f]/.test(v) || /[^\x00-\x7f]/.test(p.exact)) return undefined;
          hit = p.filter.case_sensitive ? v === p.exact : v.toLowerCase() === p.exact.toLowerCase();
        }
      } else {
        const s = v === null ? "" : isDirInfo(v) ? v.path : v;
        if (p.regex) {
          // Only run JS RegExp for portable ASCII regexes; defer .NET escapes, character-class subtraction, nested quantifiers, non-standard case locales, U+2028/U+2029/\r line terminators, and Unicode case-folding edge cases to pwsh.
          if (!isPsRegexPortable(p.filter.pattern)) return undefined;
          if (!p.filter.case_sensitive && (hasNonStandardAsciiCaseLocale(locale) || /[\u0130\u212A]/.test(s)))
            return undefined;
          if (/[\r\u2028\u2029]/.test(s)) return undefined;
          try {
            hit = new RegExp(p.filter.pattern, p.filter.case_sensitive ? "" : "i").test(s);
          } catch {
            return undefined;
          }
        } else hit = psWildcardMatch(s, p.filter.pattern, p.filter.case_sensitive, locale);
      }
      if (hit === undefined) return undefined;
      return hit !== Boolean(p.filter.negate);
    }
    default:
      return undefined;
  }
}
function comparePathComponents(a: string, b: string): number {
  const pa = a.split("/"),
    pb = b.split("/");
  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    if (pa[i] !== pb[i]) return Buffer.compare(Buffer.from(pa[i]), Buffer.from(pb[i]));
  }
  return pa.length - pb.length;
}
function psExtension(name: string) {
  const i = name.lastIndexOf(".");
  return i >= 0 && i < name.length - 1 ? name.slice(i) : "";
}
function fileRow(root: string, e: TreeQueryEntry): Row {
  const path = resolve(root, e.rel_path),
    name = basename(path);
  return {
    kind: "entry",
    path,
    name,
    parent: dirname(path),
    length: e.size,
    dir: e.is_dir,
    extension: psExtension(name),
    mtime: e.mtime_ms,
    attributes:
      e.attributes ?? (windows ? (e.is_dir || e.is_symlink ? 0 : 32) | (e.is_hidden ? 2 : 0) : undefined),
    link: e.is_symlink,
  };
}
function measure(count: number, stats?: MeasureStats, stage?: Extract<Stage, { op: "measure" }>): Row {
  return {
    kind: "measure",
    stats: stats ?? { count, sum: 0, min: null, max: null, avg: null },
    fields: stage?.stats ?? [],
    property: stage?.field,
    line: stage?.line,
  };
}
type Select = Extract<Stage, { op: "select" }>;
function slice<T>(rows: T[], s: Select) {
  if (s.skipLast !== undefined) {
    const start = s.skip ?? 0;
    const end = Math.max(start, rows.length - s.skipLast);
    return rows.slice(start, end);
  }
  if (s.skip)
    rows =
      s.last !== undefined && !s.first
        ? rows.slice(0, Math.max(0, rows.length - s.skip))
        : rows.slice(s.skip);
  if (s.first !== undefined && s.last !== undefined)
    return rows.slice(0, s.first).concat(rows.slice(Math.max(s.first, rows.length - s.last)));
  if (s.first !== undefined) rows = rows.slice(0, s.first);
  if (s.last !== undefined) rows = rows.slice(Math.max(0, rows.length - s.last));
  return rows;
}
function exactValueKey(v: Value): string | undefined {
  if (v === null) return "N";
  if (typeof v === "boolean") return v ? "B1" : "B0";
  if (typeof v === "number") return "D" + (Object.is(v, -0) ? "0" : String(v));
  if (v instanceof Date) return "T" + v.getTime();
  if (isDirInfo(v)) return undefined;
  return "S" + v;
}
function dedupeSelect(rows: Row[], projected: boolean): Row[] | undefined {
  const seen = new Set<string>();
  const seenDateCols = new Map<string, Set<number>>();
  const out: Row[] = [];
  for (const row of rows) {
    let key: string;
    if (projected && row.kind === "object") {
      const entries: [string, string][] = [];
      for (const [k, v] of Object.entries(row.props)) {
        if (v instanceof Date) {
          let dates = seenDateCols.get(k);
          if (!dates) {
            dates = new Set<number>();
            seenDateCols.set(k, dates);
          }
          // Rust bridge timestamps have millisecond resolution; defer ms ties to pwsh for 100ns tick parity.
          if (dates.has(v.getTime())) return undefined;
          dates.add(v.getTime());
        }
        const vk = exactValueKey(v);
        if (vk === undefined) return undefined;
        entries.push([k, vk]);
      }
      key = JSON.stringify(entries);
    } else if (!projected && row.kind === "text") {
      const vk = exactValueKey(row.value);
      if (vk === undefined) return undefined;
      key = vk;
    } else if (!projected && row.kind === "entry") key = "E" + row.path;
    else return undefined;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(row);
    }
  }
  return out;
}
const propertySort: Record<string, TreeQueryOptions["sort_by"]> = {
  Name: "name",
  FullName: "path",
  Length: "size",
  LastWriteTime: "mtime",
};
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
async function tree(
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
    rows.push(scalar(plan.stages.some((s) => s.op === "wc") ? await wcValue(matched, plan.cwd) : matched));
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
async function disk(plan: ShellPlan, s: Extract<Source, { op: "du" }>, ctx: Context) {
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
async function grepRows(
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
        lastPath &&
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
        ? scalar(await wcValue(matches, plan.cwd))
        : measure(matches, undefined, countStage),
    );
  }
  return { rows, code: s.style === "sls" || matches > 0 ? 0 : 1 };
}
function rollupRow(row: Row, bytes: number | null, columns: Column[]): Row {
  const object = project(row, columns, bytes);
  supported(object);
  return object;
}
async function rollup(rows: Row[], s: Extract<Stage, { op: "rollup" }>, ctx: Context) {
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
const strings = (rows: Row[]) =>
  rows.map((r) => {
    supported(r.kind === "text");
    return String(r.value);
  });
function textSort(lines: string[], s: Extract<Stage, { op: "sort" }>) {
  function value(line: string) {
    const m = /^\s*([+-]?[\d.]+)\s*([KMGTPE]?)/i.exec(line);
    return m ? Number(m[1]) * (s.human ? 1024 ** (" KMGTPE".indexOf(m[2].toUpperCase()) || 0) : 1) : 0;
  }
  lines.sort(
    (a, b) =>
      ((s.numeric || s.human ? value(a) - value(b) : 0) || Buffer.compare(Buffer.from(a), Buffer.from(b))) *
      (s.desc ? -1 : 1),
  );
  return (s.unique ? [...new Set(lines)] : lines).map(scalar);
}
let wcWidth: Promise<number> | undefined;
async function wcValue(n: number, cwd: string): Promise<string> {
  if (process.platform !== "darwin") return String(n);
  wcWidth ??= filterProcess("wc", ["-l"], cwd, "").then((b) => b.toString().trimEnd().length);
  return String(n).padStart(await wcWidth);
}

function measureRows(rows: Row[], s: Extract<Stage, { op: "measure" }>): Row[] | undefined {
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

function noElementGroups(rows: Row[], key: string, culture?: ShellCulture): Row[] | undefined {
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

async function outputRows(
  rows: Row[],
  stages: Stage[],
  member: string | undefined,
  plan: ShellPlan,
  ctx: Context,
) {
  let stageCode = 0;
  const culture = ctx.fs().shellCulture;
  const render = (data: Row[], rest: Stage[], property?: string, files = false) =>
    renderObjects(data, rest, property, plan.cwd, ctx.signal, files, culture);
  for (let i = 0; i < stages.length; i++) {
    const s = stages[i];
    ctx.signal?.throwIfAborted();
    stageCode = 0;
    if (s.op === "where") {
      const filtered: Row[] = [];
      let ok = true;
      const locale = culture?.formatLocale ?? culture?.uiLocale;
      for (const row of rows) {
        const keep = evalWhere(row, s.predicate, locale);
        if (keep === undefined) {
          ok = false;
          break;
        }
        if (keep) filtered.push(row);
      }
      if (ok) {
        rows = filtered;
        continue;
      }
    }
    if (s.op === "rollup") {
      rows = await rollup(rows, s, ctx);
      continue;
    }
    if (s.op === "sls") {
      const targets = rows.map((r) => {
        supported(r.kind === "entry" && !r.dir);
        return { path: r.path, display: r.path };
      });
      const result = await grepRows(
        plan,
        { op: "grep", style: "sls", pattern: s.search.pattern, options: s.search.options, numbers: true },
        targets,
        ctx,
        stages.slice(i + 1),
      );
      rows = result.rows;
      continue;
    }
    if (s.op === "select") {
      const selected = slice(rows, s);
      if (s.columns) {
        const projectsLwt = s.columns.some((c) => c.field === "LastWriteTime");
        const needsTickPrecisionLater =
          projectsLwt &&
          stages
            .slice(i + 1)
            .some(
              (n) =>
                n.op === "sort" ||
                n.op === "where" ||
                n.op === "group" ||
                (n.op === "select" && Boolean(n.unique)),
            );
        const hasEntryMtimeTie =
          needsTickPrecisionLater &&
          (() => {
            const seen = new Set<number>();
            for (const row of selected) {
              if (row.kind !== "entry") continue;
              if (seen.has(row.mtime)) return true;
              seen.add(row.mtime);
            }
            return false;
          })();
        if (!hasEntryMtimeTie) {
          const objects = selected.map((row) => project(row, s.columns!));
          if (objects.every((obj) => obj !== undefined)) {
            const out = s.unique ? dedupeSelect(objects, true) : objects;
            if (out) {
              rows = out;
              continue;
            }
          }
        }
      } else if (s.expand) {
        const key = s.expand;
        const expanded = selected.map((row): Row | undefined => {
          if (
            row.kind === "entry" &&
            (key === "Parent" || key === "Directory" || key === "LastWriteTime")
          )
            return undefined;
          const v = field(row, key);
          if (v == null || v instanceof Date || isDirInfo(v)) return undefined;
          return { kind: "text", value: v, double: doubleField(row, key) };
        });
        if (expanded.every((r) => r !== undefined)) {
          const out = s.unique ? dedupeSelect(expanded, false) : expanded;
          if (out) {
            rows = out;
            continue;
          }
        }
      } else {
        const out = s.unique ? dedupeSelect(selected, false) : selected;
        if (out) {
          rows = out;
          continue;
        }
      }
    }
    if (s.op === "measure") {
      const measured = measureRows(rows, s);
      if (measured) {
        rows = measured;
        continue;
      }
    }
    if (s.op === "group" && s.noElement) {
      const groups = noElementGroups(rows, s.field, culture);
      if (groups) {
        rows = groups;
        continue;
      }
    }
    if (s.op === "wc") {
      rows = [scalar(await wcValue(rows.length, plan.cwd))];
      continue;
    }
    if (s.op === "sort" && s.external) {
      if (!windows && rows.length) {
        const flags = [s.desc ? "r" : "", s.human ? "h" : s.numeric ? "n" : "", s.unique ? "u" : ""].join("");
        const sorted = await filterProcess(
          "sort",
          flags ? ["-" + flags] : [],
          plan.cwd,
          strings(rows).join("\n") + "\n",
          ctx.signal,
        );
        rows = sorted.toString("utf8").replace(/\n$/, "").split("\n").map(scalar);
      } else rows = textSort(strings(rows), s);
      continue;
    }
    if (s.op === "sort") {
      const sortKeys = s.keys?.length ? s.keys : s.key ? [s.key] : [];
      const keyed = rows.map((row) => ({
        row,
        vals: sortKeys.length
          ? sortKeys.map((k) => sortValue(row, k))
          : [
              row.kind === "text"
                ? row.value
                : row.kind === "object"
                  ? ""
                  : row.kind === "entry"
                    ? row.name
                    : undefined,
            ],
      }));
      if (keyed.every((item) => item.vals.every((v) => v !== undefined))) {
        let hasDateTie = false;
        const numKeys = keyed[0]?.vals.length ?? 0;
        for (let k = 0; k < numKeys && !hasDateTie; k++) {
          const seenDates = new Set<number>();
          for (const item of keyed) {
            const v = item.vals[k];
            if (v instanceof Date) {
              const ms = v.getTime();
              if (seenDates.has(ms)) {
                hasDateTie = true;
                break;
              }
              seenDates.add(ms);
            }
          }
        }
        if (!hasDateTie) {
          const cs = Boolean(s.caseSensitive);
          const cmpTuple = (a: (SortVal | undefined)[], b: (SortVal | undefined)[]) => {
            for (let k = 0; k < a.length; k++) {
              const d = compareSortVal(a[k]!, b[k]!, s.desc, cs);
              if (d !== 0) return d;
            }
            return 0;
          };
          keyed.sort((a, b) => cmpTuple(a.vals, b.vals));
          let ordered = keyed;
          if (s.unique) {
            const deduped: typeof keyed = [];
            for (const item of keyed) {
              const prev = deduped.at(-1);
              if (!prev || cmpTuple(prev.vals, item.vals) !== 0) deduped.push(item);
            }
            ordered = deduped;
          }
          let out = ordered.map((item) => item.row);
          if (s.top !== undefined) out = out.slice(0, s.top);
          if (s.bottom !== undefined) out = s.bottom === 0 ? [] : out.slice(-s.bottom);
          rows = out;
          continue;
        }
      }
    }
    if (s.op === "linegrep") {
      const re = s.literal ? null : new RegExp(s.pattern, s.insensitive ? "i" : "");
      rows = strings(rows)
        .filter(
          (v) =>
            (re
              ? re.test(v)
              : s.insensitive
                ? v.toLowerCase().includes(s.pattern.toLowerCase())
                : v.includes(s.pattern)) !== s.invert,
        )
        .map(scalar);
      stageCode = rows.length ? 0 : 1;
      continue;
    }
    if (s.op === "out" && !s.string) continue;
    // Out-String emits one pipeline string, including the formatter's final newline.
    if (s.op === "out" || s.op === "format") {
      let end = i;
      if (s.op === "format") {
        while (stages[end + 1]?.op === "out") {
          const next = stages[++end];
          if (next.op === "out" && next.string) break;
        }
      }
      const last = stages[end];
      if (last.op === "out" && last.string) {
        const formatted = await render(rows, stages.slice(i, end + 1));
        rows = [scalar(formatted.slice(0, -eol.length))];
        i = end;
        continue;
      }
    }
    // Formatting and object cmdlets may precede another native stage. Preserve the
    // ordered identities across that boundary instead of rerunning the traversal.
    const boundary = stages.findIndex(
      (stage, j) =>
        j > i &&
        (stage.op === "sls" ||
          stage.op === "rollup" ||
          stage.op === "wc" ||
          stage.op === "linegrep" ||
          (stage.op === "sort" && stage.external)),
    );
    if (boundary > i) {
      const files = stages[boundary].op === "sls" || stages[boundary].op === "rollup";
      const data = await render(rows, stages.slice(i, boundary), undefined, files);
      if (files) {
        const key = (p: string) => (windows ? p.toLowerCase() : p);
        const inputs = new Map(rows.flatMap((r) => (r.kind === "entry" ? [[key(r.path), r] as const] : [])));
        const names: unknown = JSON.parse(data);
        supported(Array.isArray(names));
        rows = names.map((path) => {
          const row = typeof path === "string" ? inputs.get(key(path)) : undefined;
          supported(row);
          return row;
        });
      } else
        rows = data
          ? data
              .replace(/\r?\n$/, "")
              .split(/\r?\n/)
              .map(scalar)
          : [];
      i = boundary - 1;
      continue;
    }
    return { text: await render(rows, stages.slice(i), member), code: 0 };
  }
  if (member) {
    if (member === "array_count") rows = [scalar(rows.length)];
    else if (
      rows.length === 1 &&
      (rows[0].kind === "measure" || rows[0].kind === "object" || rows[0].kind === "group")
    ) {
      const key = member === "sum" ? "Sum" : "Count";
      let v = field(rows[0], key);
      if (v === undefined && member === "count") v = 1;
      if (v instanceof Date || isDirInfo(v)) return { text: await render(rows, [], member), code: stageCode };
      rows = v == null ? [] : [{ kind: "text", value: v, double: doubleField(rows[0], key) }];
    } else if (member === "count") rows = [scalar(rows.length)];
    else return { text: await render(rows, [], member), code: stageCode };
  }
  const text = await render(rows, []);
  return { text, code: stageCode };
}

export async function tryExecuteFastPath(
  cmd: string,
  cwd: string,
  ctx: Context,
): Promise<TerminalOutput | null> {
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
