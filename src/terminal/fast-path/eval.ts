import { accessSync, constants, existsSync, statSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { basename, delimiter, dirname, extname, join, matchesGlob, relative, resolve, sep } from "node:path";
import type { FsRuntime } from "../fs-runtime.ts";
import type { MeasureStats, Predicate, TreeQueryEntry, TreeQueryOptions } from "../fs-types.ts";
import { and, glob, hasNonStandardAsciiCaseLocale, isPsRegexPortable } from "../shell-predicates.ts";
import type { ShellPlan, Target } from "../shell-plan.ts";
import { doubleField, field, isDirInfo, scalar, valueText, type Row, type Value } from "../shell-render.ts";
import type { Stage } from "../shell-stages.ts";

export interface Context {
  fs: () => Pick<FsRuntime, "treeQuery" | "shellGrep" | "du" | "shellCulture">;
  maxTokens?: number;
  signal?: AbortSignal;
  outputDirectory: string;
  allocLogId: () => number;
  retainLog: (path: string) => void;
  wcWidthCache?: { promise?: Promise<number> };
}
export const windows = process.platform === "win32";
export const eol = windows ? "\r\n" : "\n";
export const MAX_LOG_BYTES = 16 * 1024 * 1024;

export function onPath(name: string, cwd: string): boolean {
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
export async function expandsInBash(plan: ShellPlan) {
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
export async function customIgnores(plan: ShellPlan) {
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

export function displayPath(t: Target, rel: string, style: string) {
  const native = windows ? rel.replaceAll("/", sep) : rel;
  if (!rel) return t.display;
  if (t.display === "." && t.implicit && ["rg", "rg-files", "fd", "grep"].includes(style)) return native;
  if (style === "fd" && t.display === ".") return "./" + native;
  const slash = windows && !["find", "grep", "du"].includes(style) ? sep : "/";
  return t.display + (/[\\/]$/.test(t.display) ? "" : slash) + (slash === "/" ? rel : native);
}
export const collate = (a: string, b: string) => a.localeCompare(b);
const psCollator = new Intl.Collator(undefined, { sensitivity: "accent" });
const psCaseCollator = new Intl.Collator(undefined, { sensitivity: "variant", caseFirst: "lower" });
const MISSING = Symbol("missing");
export type SortVal = Value | typeof MISSING;
export function compareValues(a: Value, b: Value, caseSensitive = false): number {
  if (a === null) return b === null ? 0 : -1;
  if (b === null) return 1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  const sa = isDirInfo(a) ? a.path : String(a);
  const sb = isDirInfo(b) ? b.path : String(b);
  return (caseSensitive ? psCaseCollator : psCollator).compare(sa, sb);
}
export function compareSortVal(a: SortVal, b: SortVal, desc: boolean, caseSensitive: boolean): number {
  if (a === MISSING || b === MISSING) return a === b ? 0 : a === MISSING ? 1 : -1;
  return compareValues(a, b, caseSensitive) * (desc ? -1 : 1);
}
export function sortValue(row: Row, key: string): SortVal | undefined {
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
export function psWildcardMatch(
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
export function evalWhere(row: Row, p: Predicate, locale?: string): boolean | undefined {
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
export function comparePathComponents(a: string, b: string): number {
  const pa = a.split("/"),
    pb = b.split("/");
  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    if (pa[i] !== pb[i]) return Buffer.compare(Buffer.from(pa[i]), Buffer.from(pb[i]));
  }
  return pa.length - pb.length;
}
export function psExtension(name: string) {
  const i = name.lastIndexOf(".");
  return i >= 0 && i < name.length - 1 ? name.slice(i) : "";
}
export function fileRow(root: string, e: TreeQueryEntry): Row {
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
export function measure(count: number, stats?: MeasureStats, stage?: Extract<Stage, { op: "measure" }>): Row {
  return {
    kind: "measure",
    stats: stats ?? { count, sum: 0, min: null, max: null, avg: null },
    fields: stage?.stats ?? [],
    property: stage?.field,
    line: stage?.line,
  };
}
export type Select = Extract<Stage, { op: "select" }>;
export function slice<T>(rows: T[], s: Select) {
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
export function exactValueKey(v: Value): string | undefined {
  if (v === null) return "N";
  if (typeof v === "boolean") return v ? "B1" : "B0";
  if (typeof v === "number") return "D" + (Object.is(v, -0) ? "0" : String(v));
  if (v instanceof Date) return "T" + v.getTime();
  if (isDirInfo(v)) return undefined;
  return "S" + v;
}
export function dedupeSelect(rows: Row[], projected: boolean): Row[] | undefined {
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
export const propertySort: Record<string, TreeQueryOptions["sort_by"]> = {
  Name: "name",
  FullName: "path",
  Length: "size",
  LastWriteTime: "mtime",
};
