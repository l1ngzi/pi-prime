import type { DuOptions, ShellGrepOptions, TreeQueryOptions } from "./fs-types.ts";
import { numberArg, type Platform, supported, wildcard, word } from "./shell-lexer.ts";
import { target, type Source, type Target } from "./shell-plan.ts";
import { and, basicRegex, combine, escaped, findExpression, glob } from "./shell-predicates.ts";

export function parseFind(
  a: string[],
  p: Platform,
  cwd: string,
): { source: Source; targets: Target[] } {
  let i = 0;
  const targets: Target[] = [];
  while (i < a.length && !/^[-!(]|^\\\(|^['"][-!(]/.test(a[i]!)) {
    const s = word(a[i++]!, p, true);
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

export function parseDu(
  a: string[],
  p: Platform,
  cwd: string,
): { source: Source; targets: Target[] } {
  const opts: DuOptions = { include_files: false, shell_order: true, max_depth: 2147483647, limit: 100001 };
  let unit: number | "human" = p === "darwin" ? 512 : 1024;
  let total = false;
  let summary = false;
  const targets: Target[] = [];
  let positional = false;
  let depth = false;
  for (let i = 0; i < a.length; i++) {
    const v = word(a[i]!, p, true);
    if (!positional && v === "--") {
      positional = true;
    } else if (!positional && v.startsWith("--exclude=")) {
      supported(p !== "darwin");
      (opts.exclude_globs ??= []).push(v.slice(10));
    } else if (!positional && v === "--exclude") {
      supported(p !== "darwin");
      (opts.exclude_globs ??= []).push(word(a[++i]!, p));
    } else if (
      !positional &&
      (v.startsWith("--max-depth=") || v === "--max-depth" || v === "-d" || /^-d\d+$/.test(v))
    ) {
      if (v.startsWith("--max-depth")) supported(p !== "darwin");
      depth = true;
      opts.max_depth = numberArg(
        v === "-d" || v === "--max-depth" ? word(a[++i]!, p) : v.replace(/^(--max-depth=|-d)/, ""),
      );
    } else if (
      !positional &&
      (v === "-B1" || v === "-B" || v.startsWith("--block-size=") || v === "--block-size")
    ) {
      supported(p !== "darwin");
      let bs: string;
      if (v === "-B1") {
        bs = "1";
      } else if (v === "-B" || v === "--block-size") {
        i++;
        bs = word(a[i]!, p);
      } else {
        bs = v.slice(13);
      }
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
    } else {
      targets.push(target(v, cwd, p, !/^['"]/.test(a[i]!)));
    }
  }
  supported(!summary || (!opts.include_files && (!depth || opts.max_depth === 0)));
  if (summary) opts.max_depth = 0;
  if (opts.apparent_size) opts.files_only_size = true;
  const source: Source = { op: "du", style: "du", options: opts, unit, total, summary };
  return { source, targets: targets.length ? targets : [target(".", cwd, p)] };
}

function externalIgnore(o: TreeQueryOptions | ShellGrepOptions, flag: string): void {
  if ("include_hidden" in o) {
    if (flag !== "--no-ignore") o.include_hidden = true;
  } else if (flag !== "--no-ignore") {
    (o as TreeQueryOptions).skip_dotfiles = false;
    (o as TreeQueryOptions).skip_win_hidden = false;
  }
  if (flag !== "--hidden") o.respect_gitignore = false;
}

function rgGlob(o: TreeQueryOptions | ShellGrepOptions, v: string, cs: boolean, tree: boolean): void {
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

export function parseGrep(
  cmd: string,
  a: string[],
  p: Platform,
  cwd: string,
): { source: Source; targets: Target[]; binary?: string } {
  const rg = cmd === "rg";
  const files = rg && a.includes("--files");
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
  let recurse = rg;
  let pattern: string | undefined;
  let numbers = false;
  let filename: boolean | undefined;
  let smart = false;
  let positional = false;
  let basic = cmd === "grep";
  let unrestricted = 0;
  let sortPath = false;
  let posGlobCount = 0;
  let hasPosPathGlob = false;
  let hasNegGlob = false;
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
    const v = word(a[i]!, p, files || pattern !== undefined);
    const next = () => word(a[++i]!, p);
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
        const f = flags[j]!;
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
            } else {
              o.ignore_errors = true;
            }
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
    } else if (!files && pattern === undefined) {
      pattern = v;
    } else {
      targets.push(target(v, cwd, p));
    }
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
    const delta = Number(dur[1]) * FD_DURATION_MULT[dur[2]!];
    supported(Number.isSafeInteger(delta));
    return now - delta;
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2}))?$/.exec(raw);
  if (iso) {
    const y = Number(iso[1]);
    const mo = Number(iso[2]);
    const day = Number(iso[3]);
    const hh = iso[4] ? Number(iso[4]) : 0;
    const mm = iso[5] ? Number(iso[5]) : 0;
    const ss = iso[6] ? Number(iso[6]) : 0;
    supported(mo >= 1 && mo <= 12 && day >= 1 && day <= 31 && hh <= 23 && mm <= 59 && ss <= 59);
    const d = new Date(0);
    d.setFullYear(y, mo - 1, day);
    d.setHours(hh, mm, ss, 0);
    supported(d.getFullYear() === y && d.getMonth() === mo - 1 && d.getDate() === day);
    return d.getTime();
  }
  supported(false);
}

export function parseFd(
  cmd: string,
  args: string[],
  p: Platform,
  cwd: string,
  now = Date.now(),
): { source: Source; targets: Target[]; binary: string } {
  const opts: TreeQueryOptions = {
    respect_gitignore: true,
    require_git: true,
    skip_dotfiles: true,
    skip_win_hidden: true,
  };
  const rawTerms: string[] = [];
  const excludes: string[] = [];
  const searchPaths: string[] = [];
  const kinds = new Set<string>();
  let cs: boolean | undefined;
  let globMode = false;
  let fixed = false;
  let absolute = false;
  let full = false;
  let emptyOnly = false;
  let hasSize = false;
  let impossible = false;
  let positional = false;
  let minDepth: number | undefined;
  let maxDepth: number | undefined;
  let exactDepth: number | undefined;
  let maxResults: number | undefined;
  let strictAfterMs: number | undefined;
  let stripCwd: "always" | "auto" | "never" | undefined;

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
    const bytes = Number(m[2]) * FD_SIZE_MULT[m[3]!.toLowerCase()]!;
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
    const raw = args[i]!;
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
      const val = (isPath = false) => {
        if (eqVal === undefined) {
          i++;
          return word(args[i]!, p, isPath);
        }
        if (isPath && !/^['"]/.test(raw)) {
          return word(raw.slice(raw.indexOf("=") + 1), p, true);
        }
        return eqVal;
      };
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
        const f = flags[j]!;
        const value = () => {
          const rest = flags.slice(j + 1);
          j = flags.length;
          return rest || word(args[++i]!, p, false);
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

  const pattern = rawTerms.length ? word(rawTerms[0]!, p, false) : undefined;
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
    } else {
      impossible = true;
    }
  }
  if (opts.min_size !== undefined && opts.max_size !== undefined && opts.min_size > opts.max_size) {
    impossible = true;
  }
  if (
    opts.min_mtime_ms !== undefined &&
    opts.max_mtime_ms !== undefined &&
    opts.min_mtime_ms > opts.max_mtime_ms
  ) {
    impossible = true;
  }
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
    if (full) {
      opts.predicate = and(opts.predicate, { op: "text", field: "fullname", filter: f, regex: !globMode });
    } else if (globMode) {
      opts.name_globs = [f];
    } else {
      opts.name_regex = f;
    }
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
