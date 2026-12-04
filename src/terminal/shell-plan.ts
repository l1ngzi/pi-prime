import type { DuOptions, ShellGrepOptions, TreeQueryOptions } from "./fs-types.ts";
import {
  collectCommaTokens,
  commaWords,
  expandPsHome,
  hasShellGlob,
  numberArg,
  paths,
  type Platform,
  PS_COMMON_ALIASES,
  PS_COMMON_PARAMS,
  type PsParamSpec,
  psSwitchValue,
  resolvePsParam,
  splitPsParam,
  supported,
  unwrap,
  wildcard,
  word,
} from "./shell-lexer.ts";
import { and, basicRegex, combine, escaped, findExpression, glob } from "./shell-predicates.ts";
import { parseStage, selectString, type Stage } from "./shell-stages.ts";

export interface Target {
  path: string;
  display: string;
  wildcard?: string;
  literal?: boolean;
  implicit?: boolean;
}
export interface AttrClause {
  require: number;
  forbid: number;
}
export type Source =
  | {
      op: "tree";
      style: "gci" | "find" | "dir" | "where" | "fd" | "rg-files";
      options: TreeQueryOptions;
      plainChildren?: boolean;
      names?: boolean;
      listing?: boolean;
      absolute?: boolean;
      attrFilter?: AttrClause[];
      impossible?: boolean;
      maxResults?: number;
      sortPath?: boolean;
      strictAfterMs?: number;
    }
  | {
      op: "grep";
      style: "grep" | "rg" | "sls";
      options: ShellGrepOptions;
      pattern: string;
      numbers: boolean;
      filename?: boolean;
    }
  | { op: "du"; style: "du"; options: DuOptions; unit: number | "human"; total: boolean; summary: boolean };
export interface ShellPlan {
  cwd: string;
  locations: string[];
  platform: Platform;
  source: Source;
  targets: Target[];
  stages: Stage[];
  member?: string;
  lastExit: boolean;
  binary?: string;
  binaries?: string[];
  silent: boolean;
  shellGlobs: string[];
}
function target(raw: string, cwd: string, p: Platform, expand = false, literal = false): Target {
  const path = paths(p);
  supported(raw.length && !/[\0\r\n]/.test(raw) && !/^(?:[A-Za-z]+::|[A-Za-z]{2,}:|\\\\[.?]\\)/.test(raw));
  if (expand && wildcard(raw)) {
    const base = path.dirname(raw);
    supported(!wildcard(base));
    return { path: path.resolve(cwd, base), display: raw, wildcard: path.basename(raw) };
  }
  return { path: path.resolve(cwd, raw), display: raw, literal };
}
const PS_ATTR_BITS: Record<string, number> = {
  readonly: 1,
  hidden: 2,
  system: 4,
  directory: 16,
  archive: 32,
};
function parsePsAttributes(rawClauses: string[]): { clauses: AttrClause[]; mentionsHidden: boolean } {
  const parts = rawClauses.flatMap((s) => s.split(","));
  supported(parts.length > 0);
  let mentionsHidden = false;
  const clauses: AttrClause[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    supported(trimmed.length > 0);
    const terms = trimmed.split("+");
    let require = 0,
      forbid = 0;
    for (const term of terms) {
      const t = term.trim();
      supported(t.length > 0);
      const neg = t.startsWith("!");
      const name = (neg ? t.slice(1) : t).trim().toLowerCase();
      const bit = PS_ATTR_BITS[name];
      supported(bit !== undefined);
      if (bit === 2) mentionsHidden = true;
      if (neg) forbid |= bit;
      else require |= bit;
    }
    clauses.push({ require, forbid });
  }
  return { clauses, mentionsHidden };
}
const GCI_PARAMS: PsParamSpec = {
  all: [
    ...PS_COMMON_PARAMS,
    "attributes",
    "depth",
    "directory",
    "exclude",
    "file",
    "filter",
    "followsymlink",
    "force",
    "hidden",
    "include",
    "literalpath",
    "name",
    "path",
    "readonly",
    "recurse",
    "system",
  ],
  aliases: {
    ...PS_COMMON_ALIASES,
    ad: "directory",
    af: "file",
    ah: "hidden",
    ar: "readonly",
    as: "system",
    h: "hidden",
    lp: "literalpath",
    pspath: "literalpath",
    r: "recurse",
    s: "recurse",
  },
};
function readGci(raw: string[], p: Platform, cwd: string, silent: boolean) {
  const o: TreeQueryOptions = {
    entry_kind: "all",
    max_depth: 1,
    skip_win_hidden: true,
    powershell_order: true,
    ignore_errors: silent,
  };
  const inputs: string[] = [];
  const seen = new Set<string>();
  const mark = (k: string) => {
    supported(!seen.has(k));
    seen.add(k);
  };
  let names = false,
    literal = false,
    recurse = false,
    force = false,
    file = false,
    dir = false,
    hidden = false,
    system = false,
    depth: number | undefined,
    attrParsed: { clauses: AttrClause[]; mentionsHidden: boolean } | undefined;
  for (let i = 0; i < raw.length; i++) {
    const param = splitPsParam(raw[i]);
    const t = resolvePsParam(param.name, GCI_PARAMS);
    const arg = (isPath = false) => {
      if (param.value !== undefined) return word(param.value, p, isPath);
      const next = raw[++i];
      supported(next !== undefined && !/^[-\u2013\u2014\u2015][A-Za-z?]/.test(next));
      return word(next, p, isPath);
    };
    const values = (isPath = false) => {
      if (param.value === undefined) {
        const next = raw[i + 1];
        supported(next !== undefined && !/^[-\u2013\u2014\u2015][A-Za-z?]/.test(next));
      }
      const col = collectCommaTokens(raw, param.value !== undefined ? i : ++i, p, param.value);
      i = col.end;
      return commaWords(col.tokens, p, isPath);
    };
    switch (t) {
      case "-recurse":
        mark("recurse");
        recurse = psSwitchValue(param.value);
        break;
      case "-file":
        mark("file");
        file = psSwitchValue(param.value);
        break;
      case "-directory":
        mark("directory");
        dir = psSwitchValue(param.value);
        break;
      case "-hidden":
        mark("hidden");
        hidden = psSwitchValue(param.value);
        break;
      case "-system":
        mark("system");
        system = psSwitchValue(param.value);
        break;
      case "-depth":
        mark("depth");
        depth = numberArg(arg(false)) + 1;
        break;
      case "-force":
        mark("force");
        force = psSwitchValue(param.value);
        break;
      case "-name":
        mark("name");
        names = psSwitchValue(param.value);
        break;
      case "-erroraction":
        mark("ea");
        supported(/^(silentlycontinue|ignore|0)$/i.test(arg(false)));
        o.ignore_errors = true;
        break;
      case "-filter": {
        mark("filter");
        const filterVal = arg(false);
        // Win32 FindFirstFile DOS wildcards (`*.*`, trailing `.`, `?`, `<>"`) differ from globset; fail closed to pwsh.
        if (p === "win32")
          supported(!filterVal.includes("*.*") && !filterVal.endsWith(".") && !/[?<>"[\]{}]/.test(filterVal));
        (o.all_name_globs ??= []).push(glob(filterVal, false));
        break;
      }
      case "-include":
        mark("include");
        o.name_globs = values(false).map((g) => glob(g, false));
        break;
      case "-exclude":
        mark("exclude");
        (o.all_name_globs ??= []).push(...values(false).map((g) => glob(g, false, true)));
        break;
      case "-attributes":
        mark("attributes");
        attrParsed = parsePsAttributes(values(false));
        break;
      case "-literalpath":
        mark("path");
        literal = true;
        inputs.push(...values(true));
        break;
      case "-path":
        mark("path");
        inputs.push(...values(true));
        break;
      default: {
        supported(!raw[i].startsWith("-"));
        mark("path");
        const col = collectCommaTokens(raw, i, p);
        i = col.end;
        inputs.push(...commaWords(col.tokens, p, true));
      }
    }
  }
  o.skip_win_hidden = !(force || hidden || Boolean(attrParsed?.mentionsHidden));
  let impossible = false;
  if (file && dir) impossible = true;
  else if (file) o.entry_kind = "ps_files";
  else if (dir) o.entry_kind = "ps_dirs";
  let attrFilter = attrParsed?.clauses;
  if (hidden || system) {
    const extraReq = (hidden ? 2 : 0) | (system ? 4 : 0);
    attrFilter = attrFilter
      ? attrFilter.map((c) => ({ require: c.require | extraReq, forbid: c.forbid }))
      : [{ require: extraReq, forbid: 0 }];
  }
  if (attrFilter?.length === 1 && attrFilter[0].require === 16 && attrFilter[0].forbid === 0) {
    if (o.entry_kind === "ps_files") impossible = true;
    else o.entry_kind = "ps_dirs";
    attrFilter = undefined;
  } else if (attrFilter?.length === 1 && attrFilter[0].require === 0 && attrFilter[0].forbid === 16) {
    if (o.entry_kind === "ps_dirs") impossible = true;
    else o.entry_kind = "ps_files";
    attrFilter = undefined;
  }
  if (attrFilter) supported(p === "win32");
  o.max_depth = depth ?? (recurse ? undefined : 1);
  const targets = (inputs.length ? inputs : ["."]).map((v) =>
    target(p === "win32" ? expandPsHome(v) : v, cwd, p, !literal, literal),
  );
  const source: Source = {
    op: "tree",
    style: "gci",
    options: o,
    names,
    plainChildren: !recurse && depth === undefined,
    ...(attrFilter ? { attrFilter } : {}),
    ...(impossible ? { impossible: true } : {}),
  };
  return { source, targets };
}

function cmdListing(a: string[], where: boolean, p: Platform, cwd: string) {
  const opts: TreeQueryOptions = { skip_win_hidden: !where, skip_win_system: !where, directory_order: true };
  let pathsIn: string[] = [];
  if (where) {
    supported(a.length === 3 && /^\/r$/i.test(a[0]));
    pathsIn = [word(a[1], p, true)];
    opts.entry_kind = "files";
    const pattern = word(a[2], p);
    supported(!/^[-/]/.test(pattern));
    opts.name_globs = [glob(pattern, false)];
    if (!pattern.includes("."))
      opts.name_globs.push(
        ...(process.env.PATHEXT ?? "")
          .split(";")
          .filter(Boolean)
          .map((ext) => glob(pattern + ext, false)),
      );
  } else {
    let bare = false,
      recursive = false;
    for (const raw of a) {
      const v = word(raw, p, true);
      switch (v.toLowerCase()) {
        case "/b":
          bare = true;
          break;
        case "/s":
          recursive = true;
          break;
        case "/a-d":
          opts.entry_kind = "files";
          opts.skip_win_hidden = false;
          opts.skip_win_system = false;
          break;
        case "/ad":
          opts.entry_kind = "dirs";
          opts.skip_win_hidden = false;
          opts.skip_win_system = false;
          break;
        case "/on":
          opts.sort_directory_names = true;
          break;
        default:
          supported(!/^[-/]/.test(v) && !pathsIn.length);
          pathsIn.push(v);
      }
    }
    supported(bare && recursive);
  }
  const source: Source = { op: "tree", style: where ? "where" : "dir", options: opts, absolute: true };
  return { source, targets: (pathsIn.length ? pathsIn : ["."]).map((v) => target(v, cwd, p, !where)) };
}
function find(a: string[], p: Platform, cwd: string) {
  let i = 0;
  const targets: Target[] = [];
  while (i < a.length && !/^[-!(]|^\\\(|^['"][-!(]/.test(a[i])) {
    const s = word(a[i++], p, true);
    supported(!wildcard(s));
    targets.push(target(s, cwd, p));
  }
  const e = findExpression(a.slice(i), p);
  const opts: TreeQueryOptions = {
    sort_by: "traversal",
    min_depth: e.min ?? 0,
    max_depth: e.max,
    predicate: e.predicate,
    exclude_dir_globs: e.prune,
  };
  const source: Source = { op: "tree", style: "find", options: opts, listing: e.listing };
  return { source, targets: targets.length ? targets : [target(".", cwd, p)] };
}
function du(a: string[], p: Platform, cwd: string) {
  const opts: DuOptions = { include_files: false, shell_order: true, max_depth: 2147483647, limit: 100001 };
  let unit: number | "human" = p === "darwin" ? 512 : 1024,
    total = false,
    summary = false;
  const targets: Target[] = [];
  let positional = false,
    depth = false;
  for (let i = 0; i < a.length; i++) {
    const v = word(a[i], p, true);
    if (!positional && v === "--") positional = true;
    else if (!positional && v.startsWith("--exclude=")) {
      supported(p !== "darwin");
      (opts.exclude_globs ??= []).push(v.slice(10));
    } else if (!positional && v === "--exclude") {
      supported(p !== "darwin");
      (opts.exclude_globs ??= []).push(word(a[++i], p));
    } else if (
      !positional &&
      (v.startsWith("--max-depth=") || v === "--max-depth" || v === "-d" || /^-d\d+$/.test(v))
    ) {
      if (v.startsWith("--max-depth")) supported(p !== "darwin");
      depth = true;
      opts.max_depth = numberArg(
        v === "-d" || v === "--max-depth" ? word(a[++i], p) : v.replace(/^(--max-depth=|-d)/, ""),
      );
    } else if (
      !positional &&
      (v === "-B1" || v === "-B" || v.startsWith("--block-size=") || v === "--block-size")
    ) {
      supported(p !== "darwin");
      const bs =
        v === "-B1"
          ? "1"
          : v === "-B" || v === "--block-size"
            ? word(a[++i], p)
            : v.slice(13);
      supported(numberArg(bs) === 1);
      unit = 1;
    } else if (!positional && v.startsWith("-")) {
      const long: Record<string, string> = {
        "--summarize": "s",
        "--human-readable": "h",
        "--bytes": "b",
        "--all": "a",
        "--total": "c",
        "--apparent-size": "B",
      };
      if (long[v] !== undefined) supported(p !== "darwin");
      const flags = long[v] ?? v.slice(1);
      supported(long[v] !== undefined || /^[shkmbac]+$/.test(flags));
      for (const f of flags) {
        switch (f) {
          case "s":
            summary = true;
            break;
          case "h":
            unit = "human";
            break;
          case "k":
            unit = 1024;
            break;
          case "m":
            unit = 1024 ** 2;
            break;
          case "b":
            supported(p !== "darwin");
            unit = 1;
            opts.apparent_size = true;
            break;
          case "B":
            supported(p !== "darwin");
            opts.apparent_size = true;
            break;
          case "a":
            opts.include_files = true;
            break;
          case "c":
            total = true;
            break;
        }
      }
    } else targets.push(target(v, cwd, p, !/^['"]/.test(a[i])));
  }
  supported(!summary || (!opts.include_files && (!depth || opts.max_depth === 0)));
  if (summary) opts.max_depth = 0;
  if (opts.apparent_size) opts.files_only_size = true;
  const source: Source = { op: "du", style: "du", options: opts, unit, total, summary };
  return { source, targets: targets.length ? targets : [target(".", cwd, p)] };
}

function externalIgnore(o: TreeQueryOptions | ShellGrepOptions, flag: string) {
  if ("include_hidden" in o) {
    if (flag !== "--no-ignore") o.include_hidden = true;
  } else if (flag !== "--no-ignore") {
    (o as TreeQueryOptions).skip_dotfiles = false;
    (o as TreeQueryOptions).skip_win_hidden = false;
  }
  if (flag !== "--hidden") o.respect_gitignore = false;
}
function rgGlob(o: TreeQueryOptions | ShellGrepOptions, v: string, cs: boolean, tree: boolean) {
  const negative = v.startsWith("!");
  const pattern = negative ? v.slice(1) : v;
  if (tree) {
    const q = o as TreeQueryOptions;
    if (negative && pattern.endsWith("/**")) (q.exclude_dir_globs ??= []).push(glob(pattern.slice(0, -3), cs));
    else if (pattern.includes("/")) (q.path_globs ??= []).push(glob(pattern, cs, negative));
    else if (negative) (q.all_name_globs ??= []).push(glob(pattern, cs, true));
    else (q.name_globs ??= []).push(glob(pattern, cs));
  } else {
    const q = o as ShellGrepOptions;
    const g = cs ? pattern : pattern.replace(/[A-Za-z]/g, (c) => "[" + c.toLowerCase() + c.toUpperCase() + "]");
    if (negative && g.endsWith("/**")) (q.exclude_dirs ??= []).push(g.slice(0, -3));
    else if (negative) (q.exclude_globs ??= []).push(g);
    else (q.include_globs ??= []).push(g);
  }
}
function grep(cmd: string, a: string[], p: Platform, cwd: string) {
  const rg = cmd === "rg",
    files = rg && a.includes("--files");
  const q: TreeQueryOptions = {
    respect_gitignore: true,
    require_git: true,
    skip_dotfiles: true,
    skip_win_hidden: true,
    entry_kind: "files",
  };
  const o: ShellGrepOptions = {
    include_hidden: !rg,
    respect_gitignore: rg,
    require_git: rg,
    literal: cmd === "fgrep",
    require_utf8: true,
    binary_fallback: !rg,
    decode_bom: rg,
  };
  let recurse = rg,
    pattern: string | undefined,
    numbers = false,
    filename: boolean | undefined,
    smart = false,
    positional = false,
    basic = cmd === "grep",
    unrestricted = 0,
    sortPath = false,
    posGlobCount = 0,
    hasPosPathGlob = false,
    hasNegGlob = false;
  const addRgGlob = (pat: string, cs: boolean) => {
    if (pat.startsWith("!")) {
      hasNegGlob = true;
    } else {
      posGlobCount++;
      if (pat.includes("/")) hasPosPathGlob = true;
    }
    // rg evaluates positive/negative globs in command-line order and ORs positive globs;
    // tree.rs ANDs path_globs and ANDs name_globs with path_globs, so only allow order-free subsets.
    supported(!(posGlobCount > 0 && hasNegGlob));
    supported(!(hasPosPathGlob && posGlobCount > 1));
    rgGlob(files ? q : o, pat, cs, files);
    if (files && posGlobCount > 0) q.glob_overrides_hidden_files = true;
  };
  const targets: Target[] = [];
  for (let i = 0; i < a.length; i++) {
    const v = word(a[i], p, files || pattern !== undefined);
    const next = () => word(a[++i], p);
    if (!positional && v === "--") {
      positional = true;
      continue;
    }
    if (!positional && v.startsWith("-")) {
      if (rg && v === "--files") continue;
      if (v === "--recursive" && !rg) {
        recurse = true;
        continue;
      }
      if (/^--color=(never|auto)$/.test(v) || (rg && v === "--no-heading")) continue;
      if (rg && v === "--color") {
        supported(/^(never|auto)$/.test(next()));
        continue;
      }
      if (rg && ["--no-ignore", "--hidden"].includes(v)) {
        externalIgnore(files ? q : o, v);
        continue;
      }
      if (rg && v === "--no-ignore-vcs") {
        (files ? q : o).respect_gitignore = false;
        continue;
      }
      if (rg && /^--max-depth(=|$)/.test(v)) {
        (files ? q : o).max_depth = numberArg(v.includes("=") ? v.slice(12) : next());
        continue;
      }
      if (rg && /^--glob(=|$)/.test(v)) {
        addRgGlob(v.includes("=") ? v.slice(7) : next(), true);
        continue;
      }
      if (rg && /^--iglob(=|$)/.test(v)) {
        addRgGlob(v.includes("=") ? v.slice(8) : next(), false);
        continue;
      }
      if (rg && files && (v === "--sort" || v.startsWith("--sort="))) {
        const sortKey = v.includes("=") ? v.slice(7) : next();
        supported(sortKey === "path");
        sortPath = true;
        continue;
      }
      const filter = /^--(include|exclude|exclude-dir)(?:=(.*))?$/.exec(v);
      if (!rg && filter) {
        const key = (
          { include: "include_globs", exclude: "exclude_globs", "exclude-dir": "exclude_dirs" } as const
        )[filter[1] as "include"];
        (o[key] ??= []).push(filter[2] ?? next());
        continue;
      }
      const flags = v.slice(1);
      supported(flags.length && !v.startsWith("--"));
      for (let j = 0; j < flags.length; j++) {
        const f = flags[j];
        supported((rg ? (files ? "ug" : "iSsFwxvnNlcmeABCgu") : "rRnHhlLcivwxFEIsmABCe").includes(f));
        const value = () => {
          const rest = flags.slice(j + 1);
          j = flags.length;
          return rest || next();
        };
        switch (f) {
          case "r":
          case "R":
            recurse = true;
            if (f === "R") o.reject_links = true;
            break;
          case "n":
            numbers = true;
            break;
          case "N":
            numbers = false;
            break;
          case "H":
            filename = true;
            break;
          case "h":
            filename = false;
            break;
          case "i":
            o.ignore_case = true;
            smart = false;
            break;
          case "s":
            if (rg) {
              o.ignore_case = false;
              smart = false;
            } else o.ignore_errors = true;
            break;
          case "S":
            smart = true;
            break;
          case "w":
            o.word_regexp = true;
            break;
          case "x":
            o.line_regexp = true;
            break;
          case "v":
            o.invert_match = true;
            break;
          case "F":
            o.literal = true;
            break;
          case "E":
            basic = false;
            break;
          case "I":
            o.binary_fallback = false;
            break;
          case "l":
            o.mode = "files_with_matches";
            break;
          case "L":
            o.mode = "files_without_match";
            break;
          case "c":
            o.mode = "count";
            break;
          case "e":
            supported(pattern === undefined);
            pattern = value();
            break;
          case "m":
            o.max_per_file = numberArg(value());
            break;
          case "A":
            o.after_context = numberArg(value());
            break;
          case "B":
            o.before_context = numberArg(value());
            break;
          case "C":
            o.before_context = o.after_context = numberArg(value());
            break;
          case "g":
            addRgGlob(value(), true);
            break;
          case "u":
            unrestricted++;
            externalIgnore(files ? q : o, "--no-ignore");
            if (unrestricted >= 2) externalIgnore(files ? q : o, "--hidden");
            supported(files || unrestricted <= 2);
            break;
        }
      }
    } else if (!files && pattern === undefined) pattern = v;
    else targets.push(target(v, cwd, p));
  }
  supported(recurse && (files || pattern !== undefined));
  if (smart) o.ignore_case = pattern === pattern?.toLowerCase();
  if (basic && !o.literal && pattern !== undefined) pattern = basicRegex(pattern);
  const source: Source = files
    ? { op: "tree", style: "rg-files", options: q, ...(sortPath ? { sortPath: true } : {}) }
    : { op: "grep", style: rg ? "rg" : "grep", options: o, pattern: pattern!, numbers, filename };
  return {
    source,
    targets: targets.length ? targets : [{ ...target(".", cwd, p), implicit: true }],
    binary: rg ? "rg" : undefined,
  };
}
const FD_SIZE_MULT: Record<string, number> = {
  b: 1,
  k: 1_000,
  m: 1_000_000,
  g: 1_000_000_000,
  t: 1_000_000_000_000,
  ki: 1024,
  mi: 1024 ** 2,
  gi: 1024 ** 3,
  ti: 1024 ** 4,
};
const FD_DURATION_MULT: Record<string, number> = {
  s: 1_000,
  sec: 1_000,
  second: 1_000,
  seconds: 1_000,
  m: 60_000,
  min: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
  w: 604_800_000,
  week: 604_800_000,
  weeks: 604_800_000,
};
function parseFdTime(raw: string, now: number): number {
  const unix = /^@(-?\d+)$/.exec(raw);
  if (unix) {
    const ms = Number(unix[1]) * 1000;
    supported(Number.isSafeInteger(ms));
    return ms;
  }
  const dur = /^(\d+)(s|sec|second|seconds|m|min|minute|minutes|h|hour|hours|d|day|days|w|week|weeks)$/.exec(
    raw,
  );
  if (dur) {
    const delta = Number(dur[1]) * FD_DURATION_MULT[dur[2]];
    supported(Number.isSafeInteger(delta));
    return now - delta;
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2}))?$/.exec(raw);
  if (iso) {
    const y = Number(iso[1]),
      mo = Number(iso[2]),
      day = Number(iso[3]),
      hh = iso[4] ? Number(iso[4]) : 0,
      mm = iso[5] ? Number(iso[5]) : 0,
      ss = iso[6] ? Number(iso[6]) : 0;
    supported(mo >= 1 && mo <= 12 && day >= 1 && day <= 31 && hh <= 23 && mm <= 59 && ss <= 59);
    const d = new Date(0);
    d.setFullYear(y, mo - 1, day);
    d.setHours(hh, mm, ss, 0);
    supported(d.getFullYear() === y && d.getMonth() === mo - 1 && d.getDate() === day);
    return d.getTime();
  }
  supported(false);
}
function fd(cmd: string, args: string[], p: Platform, cwd: string, now = Date.now()) {
  const opts: TreeQueryOptions = {
    respect_gitignore: true,
    require_git: true,
    skip_dotfiles: true,
    skip_win_hidden: true,
  };
  const rawTerms: string[] = [],
    excludes: string[] = [],
    searchPaths: string[] = [],
    kinds = new Set<string>();
  let cs: boolean | undefined,
    globMode = false,
    fixed = false,
    absolute = false,
    full = false,
    emptyOnly = false,
    hasSize = false,
    impossible = false,
    positional = false,
    minDepth: number | undefined,
    maxDepth: number | undefined,
    exactDepth: number | undefined,
    maxResults: number | undefined,
    strictAfterMs: number | undefined,
    stripCwd: "always" | "auto" | "never" | undefined;
  const applyType = (rawVal: string) => {
    if (rawVal === "e" || rawVal === "empty") {
      emptyOnly = true;
      return;
    }
    const k = (
      {
        f: "files",
        file: "files",
        d: "dirs",
        dir: "dirs",
        directory: "dirs",
        l: "symlinks",
        symlink: "symlinks",
      } as Record<string, string>
    )[rawVal];
    supported(k);
    kinds.add(k);
  };
  const applySize = (rawVal: string) => {
    const m = /^([+-]?)(\d+)(ki|mi|gi|ti|b|k|m|g|t)$/i.exec(rawVal);
    supported(m);
    const bytes = Number(m[2]) * FD_SIZE_MULT[m[3].toLowerCase()];
    supported(Number.isSafeInteger(bytes));
    hasSize = true;
    if (m[1] === "+") opts.min_size = Math.max(opts.min_size ?? 0, bytes);
    else if (m[1] === "-") opts.max_size = Math.min(opts.max_size ?? Number.MAX_SAFE_INTEGER, bytes);
    else {
      opts.min_size = Math.max(opts.min_size ?? 0, bytes);
      opts.max_size = Math.min(opts.max_size ?? Number.MAX_SAFE_INTEGER, bytes);
    }
  };
  const applyColor = (rawVal: string) => {
    supported(rawVal === "never" || rawVal === "auto");
  };
  const applyMaxResults = (rawVal: string) => {
    const n = numberArg(rawVal);
    maxResults = n === 0 ? undefined : n;
  };
  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    const v = positional ? "" : word(raw, p, false);
    if (!positional && v === "--") {
      positional = true;
      continue;
    }
    if (!positional && v.startsWith("--")) {
      const eq = v.indexOf("=");
      const flag = eq >= 0 ? v.slice(0, eq) : v;
      const eqVal = eq >= 0 ? v.slice(eq + 1) : undefined;
      if (flag === "--strip-cwd-prefix") {
        const mode = eqVal ?? "always";
        supported(mode === "always" || mode === "auto" || mode === "never");
        stripCwd = mode;
        continue;
      }
      const val = (isPath = false) =>
        eqVal !== undefined
          ? isPath && !/^['"]/.test(raw)
            ? word(raw.slice(raw.indexOf("=") + 1), p, true)
            : eqVal
          : word(args[++i], p, isPath);
      const noVal = () => supported(eqVal === undefined);
      switch (flag) {
        case "--extension":
          (opts.extensions ??= []).push(val());
          break;
        case "--exclude":
          excludes.push(val());
          break;
        case "--max-depth":
          maxDepth = numberArg(val());
          break;
        case "--min-depth":
          minDepth = numberArg(val());
          break;
        case "--exact-depth":
          exactDepth = numberArg(val());
          break;
        case "--type":
          applyType(val());
          break;
        case "--size":
          applySize(val());
          break;
        case "--changed-within":
        case "--newer":
        case "--changed-after":
        case "--change-newer-than": {
          const t = parseFdTime(val(), now);
          opts.min_mtime_ms = opts.min_mtime_ms !== undefined ? Math.max(opts.min_mtime_ms, t) : t;
          strictAfterMs = strictAfterMs !== undefined ? Math.max(strictAfterMs, t) : t;
          break;
        }
        case "--changed-before":
        case "--older":
        case "--change-older-than": {
          const t = parseFdTime(val(), now) - 1;
          opts.max_mtime_ms = opts.max_mtime_ms !== undefined ? Math.min(opts.max_mtime_ms, t) : t;
          break;
        }
        case "--max-results":
          applyMaxResults(val());
          break;
        case "--search-path":
          searchPaths.push(val(true));
          break;
        case "--color":
          applyColor(val());
          break;
        case "--hidden":
          noVal();
          externalIgnore(opts, "--hidden");
          break;
        case "--no-ignore":
          noVal();
          externalIgnore(opts, "--no-ignore");
          break;
        case "--unrestricted":
          noVal();
          externalIgnore(opts, "-u");
          break;
        case "--ignore-case":
          noVal();
          cs = false;
          break;
        case "--case-sensitive":
          noVal();
          cs = true;
          break;
        case "--glob":
          noVal();
          globMode = true;
          break;
        case "--fixed-strings":
          noVal();
          fixed = true;
          break;
        case "--absolute-path":
          noVal();
          absolute = true;
          break;
        case "--full-path":
          noVal();
          full = true;
          break;
        default:
          supported(false);
      }
      continue;
    }
    if (!positional && v.startsWith("-") && v.length > 1) {
      const flags = v.slice(1);
      for (let j = 0; j < flags.length; j++) {
        const f = flags[j];
        const value = () => {
          const rest = flags.slice(j + 1);
          j = flags.length;
          return rest || word(args[++i], p, false);
        };
        switch (f) {
          case "H":
            externalIgnore(opts, "--hidden");
            break;
          case "I":
            externalIgnore(opts, "--no-ignore");
            break;
          case "u":
            externalIgnore(opts, "-u");
            break;
          case "i":
            cs = false;
            break;
          case "s":
            cs = true;
            break;
          case "g":
            globMode = true;
            break;
          case "F":
            fixed = true;
            break;
          case "a":
            absolute = true;
            break;
          case "p":
            full = true;
            break;
          case "1":
            maxResults = 1;
            break;
          case "t":
            applyType(value());
            break;
          case "e":
            (opts.extensions ??= []).push(value());
            break;
          case "d":
            maxDepth = numberArg(value());
            break;
          case "E":
            excludes.push(value());
            break;
          case "S":
            applySize(value());
            break;
          case "c":
            applyColor(value());
            break;
          default:
            supported(false);
        }
      }
      continue;
    }
    rawTerms.push(raw);
  }
  const pattern = rawTerms.length ? word(rawTerms[0], p, false) : undefined;
  const pathArgs = rawTerms.slice(1).map((r) => word(r, p, true));
  supported(!(fixed && globMode));
  supported(exactDepth === undefined || (minDepth === undefined && maxDepth === undefined));
  supported(!(searchPaths.length > 0 && pathArgs.length > 0));
  supported(!(stripCwd !== undefined && (searchPaths.length > 0 || pathArgs.length > 0)));
  if (exactDepth !== undefined) {
    opts.min_depth = Math.max(1, exactDepth);
    opts.max_depth = exactDepth;
  } else {
    if (minDepth !== undefined) opts.min_depth = Math.max(1, minDepth);
    if (maxDepth !== undefined) opts.max_depth = maxDepth;
  }
  if (hasSize) {
    if (kinds.size === 0) kinds.add("files");
    else if (kinds.has("files")) {
      kinds.clear();
      kinds.add("files");
    } else impossible = true;
  }
  if (opts.min_size !== undefined && opts.max_size !== undefined && opts.min_size > opts.max_size)
    impossible = true;
  if (
    opts.min_mtime_ms !== undefined &&
    opts.max_mtime_ms !== undefined &&
    opts.min_mtime_ms > opts.max_mtime_ms
  )
    impossible = true;
  if (emptyOnly) opts.empty_only = true;
  if (kinds.size === 1) opts.entry_kind = [...kinds][0];
  else if (kinds.size > 1) {
    opts.entry_kind = "all";
    opts.predicate = and(
      opts.predicate,
      combine(
        "any",
        [...kinds].map((value) => ({ op: "kind", value })),
      ),
    );
  }
  if (pattern) {
    const pat = fixed ? escaped(pattern) : pattern;
    const f = glob(pat, cs ?? pattern !== pattern.toLowerCase());
    if (full)
      opts.predicate = and(opts.predicate, { op: "text", field: "fullname", filter: f, regex: !globMode });
    else if (globMode) opts.name_globs = [f];
    else opts.name_regex = f;
  }
  opts.exclude_dir_globs = excludes.map((v) => glob(v.replace(/\/\*\*$/, "")));
  opts.all_name_globs = excludes.filter((v) => !v.includes("/")).map((v) => glob(v, true, true));
  opts.path_globs = excludes.filter((v) => v.includes("/")).map((v) => glob(v, true, true));
  const explicitPaths = searchPaths.length ? searchPaths : pathArgs;
  const source: Source = {
    op: "tree",
    style: "fd",
    options: opts,
    absolute,
    ...(impossible ? { impossible: true } : {}),
    ...(maxResults !== undefined ? { maxResults } : {}),
    ...(strictAfterMs !== undefined ? { strictAfterMs } : {}),
  };
  return {
    source,
    targets: explicitPaths.length
      ? explicitPaths.map((v) => target(v, cwd, p))
      : [{ ...target(".", cwd, p), implicit: stripCwd !== "never" }],
    binary: cmd,
  };
}

export function planFastPath(
  command: string,
  cwd: string,
  platform: Platform = process.platform,
): ShellPlan | null {
  try {
    const u = unwrap(command, cwd, platform);
    const [first, ...pipelines] = u.pipeline;
    const name = first[0].toLowerCase(),
      args = first.slice(1);
    cwd = u.cwd;
    let parsed: { source: Source; targets: Target[]; binary?: string };
    if (
      platform === "win32" &&
      ((name === "dir" && args.some((a) => /^\/[sb]$/i.test(a))) ||
        (/^where(?:\.exe)?$/.test(name) && /^\/r$/i.test(args[0])))
    )
      parsed = cmdListing(args, name !== "dir", platform, cwd);
    else if (["gci", "get-childitem"].includes(name) || (platform === "win32" && ["dir", "ls"].includes(name)))
      parsed = readGci(args, platform, cwd, u.silent);
    else if (name === "find") parsed = find(args, platform, cwd);
    else if (name === "du") parsed = du(args, platform, cwd);
    else if (["grep", "egrep", "fgrep", "rg"].includes(name)) parsed = grep(name, args, platform, cwd);
    else if (name === "fd" || name === "fdfind") parsed = fd(name, args, platform, cwd);
    else if (name === "sls" || name === "select-string") {
      const s = selectString(args, platform, false);
      parsed = {
        source: { op: "grep", style: "sls", options: s.options, pattern: s.pattern, numbers: true },
        targets: s.paths.map((v) => target(v, cwd, platform, !s.literal, Boolean(s.literal))),
      };
    } else return null;
    const ps = parsed.source.style === "gci" || parsed.source.style === "sls";
    supported(!u.cmd || ["dir", "where"].includes(parsed.source.style));
    if (u.silent && parsed.source.op !== "du") parsed.source.options.ignore_errors = true;
    let projected: string[] = [];
    const stages = pipelines.map((a) => {
      const stage = parseStage(a, platform, ps, projected);
      if (stage.op === "select" && stage.columns) projected = stage.columns.map((c) => c.name);
      else if (stage.op === "rollup") projected = stage.spec.columns.map((c) => c.name);
      else if (!["sort", "select", "where"].includes(stage.op)) projected = [];
      return stage;
    });
    supported(!u.member || parsed.source.style === "gci" || parsed.source.style === "sls");
    supported(!stages.some((s) => s.op === "rollup" || s.op === "sls") || parsed.source.style === "gci");
    // External line slicers (head/tail) operate on rendered text lines, never PowerShell objects or multi-line stages.
    supported(!ps || !stages.some((s) => s.op === "select" && s.binary));
    const isLineSort = (s: Stage) =>
      s.op === "sort" && (Boolean(s.external) || (!s.key && !s.keys?.length));
    for (let idx = 0; idx < stages.length; idx++) {
      const st = stages[idx];
      if (st.op === "select" && st.binary) {
        supported(
          stages.slice(0, idx).every(
            (prev) =>
              (prev.op === "select" && Boolean(prev.binary)) ||
              isLineSort(prev) ||
              prev.op === "linegrep",
          ),
        );
        supported(
          stages.slice(idx + 1).every(
            (next) =>
              (next.op === "select" && Boolean(next.binary)) ||
              isLineSort(next) ||
              next.op === "linegrep" ||
              next.op === "wc",
          ),
        );
      }
    }
    const shellGlobs =
      platform !== "win32" && !ps
        ? args
            .filter((t) => hasShellGlob(t) && !(parsed.source.op === "du" && !t.startsWith("-")))
            .map((t) => word(t, platform))
        : [];
    const binaries = new Set<string>();
    if (parsed.binary) binaries.add(parsed.binary);
    for (const st of stages) {
      if (st.op === "select" && st.binary) binaries.add(st.binary);
    }
    return {
      cwd,
      locations: u.locations,
      platform,
      ...parsed,
      ...(binaries.size ? { binaries: [...binaries] } : {}),
      stages,
      lastExit: u.lastExit,
      member: u.member,
      silent: u.silent,
      shellGlobs,
    };
  } catch {
    return null;
  }
}
