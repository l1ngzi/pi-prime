import type { DuOptions, ShellGrepOptions, TreeQueryOptions } from "./fs-types.ts";
import {
  commaWords,
  hasShellGlob,
  numberArg,
  paths,
  type Platform,
  supported,
  unwrap,
  wildcard,
  word,
} from "./shell-lexer.ts";
import { and, basicRegex, findExpression, glob } from "./shell-predicates.ts";
import { parseStage, selectString, type Stage } from "./shell-stages.ts";

export interface Target {
  path: string;
  display: string;
  wildcard?: string;
  literal?: boolean;
  implicit?: boolean;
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
function readGci(raw: string[], p: Platform, cwd: string, silent: boolean) {
  const o: TreeQueryOptions = {
    entry_kind: "all",
    max_depth: 1,
    skip_win_hidden: true,
    powershell_order: true,
    ignore_errors: silent,
  };
  const inputs: string[] = [];
  let names = false,
    literal = false,
    recurse = false,
    depth: number | undefined;
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i].toLowerCase();
    const arg = () => word(raw[++i], p, true);
    const values = () => {
      const args = [raw[++i]];
      supported(args[0] !== undefined);
      while (args.at(-1)!.endsWith(",")) {
        supported(i + 1 < raw.length);
        args.push(raw[++i]);
      }
      return commaWords(args, p);
    };
    switch (t) {
      case "-r":
      case "-s":
      case "-recurse":
        recurse = true;
        break;
      case "-file":
      case "-af":
        supported(o.entry_kind === "all");
        o.entry_kind = "ps_files";
        break;
      case "-directory":
      case "-ad":
        supported(o.entry_kind === "all");
        o.entry_kind = "ps_dirs";
        break;
      case "-depth":
        depth = numberArg(arg()) + 1;
        break;
      case "-force":
        o.skip_win_hidden = false;
        break;
      case "-name":
        names = true;
        break;
      case "-ea":
      case "-erroraction":
        supported(/^(silentlycontinue|ignore|0)$/i.test(arg()));
        o.ignore_errors = true;
        break;
      case "-filter":
        (o.all_name_globs ??= []).push(glob(arg(), false));
        break;
      case "-include":
        o.name_globs = values().map((g) => glob(g, false));
        break;
      case "-exclude":
        (o.all_name_globs ??= []).push(...values().map((g) => glob(g, false, true)));
        break;
      case "-literalpath":
        literal = true;
      case "-path": {
        if (raw[i + 1]?.includes(",")) inputs.push(...values());
        else inputs.push(arg());
        break;
      }
      default:
        supported(!t.startsWith("-"));
        if (raw[i].includes(",")) inputs.push(...commaWords([raw[i]], p));
        else inputs.push(word(raw[i], p, true));
    }
  }
  o.max_depth = depth ?? (recurse ? undefined : 1);
  const targets = (inputs.length ? inputs : ["."]).map((v) => target(v, cwd, p, !literal, literal));
  const source: Source = {
    op: "tree",
    style: "gci",
    options: o,
    names,
    plainChildren: !recurse && depth === undefined,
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
    else if (!positional && v.startsWith("--exclude=")) (opts.exclude_globs ??= []).push(v.slice(10));
    else if (!positional && v === "--exclude") (opts.exclude_globs ??= []).push(word(a[++i], p));
    else if (!positional && (v.startsWith("--max-depth=") || v === "-d" || /^-d\d+$/.test(v))) {
      depth = true;
      opts.max_depth = numberArg(v === "-d" ? a[++i] : v.replace(/^(--max-depth=|-d)/, ""));
    } else if (!positional && v.startsWith("-")) {
      const long: Record<string, string> = {
        "--summarize": "s",
        "--human-readable": "h",
        "--bytes": "b",
        "--all": "a",
        "--total": "c",
        "--apparent-size": "B",
      };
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
            unit = 1;
            opts.apparent_size = true;
            break;
          case "B":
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
    basic = cmd === "grep";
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
      if (rg && ["--no-ignore", "--hidden"].includes(v)) {
        externalIgnore(files ? q : o, v);
        continue;
      }
      if (rg && /^--max-depth(=|$)/.test(v)) {
        (files ? q : o).max_depth = numberArg(v.includes("=") ? v.slice(12) : next());
        continue;
      }
      if (rg && /^--iglob(=|$)/.test(v)) {
        rgGlob(files ? q : o, v.includes("=") ? v.slice(8) : next(), false, files);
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
            rgGlob(files ? q : o, value(), true, files);
            break;
          case "u":
            externalIgnore(files ? q : o, "--no-ignore");
            if (flags.indexOf("u") !== j) externalIgnore(files ? q : o, "--hidden");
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
    ? { op: "tree", style: "rg-files", options: q }
    : { op: "grep", style: rg ? "rg" : "grep", options: o, pattern: pattern!, numbers, filename };
  return {
    source,
    targets: targets.length ? targets : [{ ...target(".", cwd, p), implicit: true }],
    binary: rg ? "rg" : undefined,
  };
}
function fd(cmd: string, args: string[], p: Platform, cwd: string) {
  const a = args.flatMap((arg) => {
    if (/^-[HIsigapu]{2,}$/.test(arg)) return [...arg.slice(1)].map((f) => "-" + f);
    const attached = /^(-[tedE])(.+)$/.exec(arg) ?? /^(--(?:type|extension|max-depth|exclude))=(.+)$/.exec(arg);
    return attached ? [attached[1], attached[2]] : [arg];
  });
  const opts: TreeQueryOptions = {
    respect_gitignore: true,
    require_git: true,
    skip_dotfiles: true,
    skip_win_hidden: true,
  };
  const terms: string[] = [],
    excludes: string[] = [];
  let cs: boolean | undefined,
    globMode = false,
    absolute = false,
    full = false;
  for (let i = 0; i < a.length; i++) {
    const v = word(a[i], p, true);
    const next = () => word(a[++i], p);
    if (v === "-e" || v === "--extension") (opts.extensions ??= []).push(next());
    else if (v === "-E" || v === "--exclude") excludes.push(next());
    else if (v === "-d" || v === "--max-depth") opts.max_depth = numberArg(next());
    else if (v === "-t" || v === "--type") {
      const k = (
        {
          f: "files",
          file: "files",
          d: "dirs",
          directory: "dirs",
          l: "symlinks",
          symlink: "symlinks",
        } as Record<string, string>
      )[next()];
      supported(k && !opts.entry_kind);
      opts.entry_kind = k;
    } else if (v === "--hidden" || v === "-H") externalIgnore(opts, "--hidden");
    else if (v === "--no-ignore" || v === "-I") externalIgnore(opts, "--no-ignore");
    else if (v === "-u" || v === "--unrestricted") externalIgnore(opts, "-u");
    else if (v === "-i" || v === "--ignore-case") cs = false;
    else if (v === "-s" || v === "--case-sensitive") cs = true;
    else if (v === "-g" || v === "--glob") globMode = true;
    else if (v === "-a" || v === "--absolute-path") absolute = true;
    else if (v === "-p" || v === "--full-path") full = true;
    else {
      supported(!v.startsWith("-"));
      terms.push(v);
    }
  }
  const pattern = terms.shift();
  if (pattern) {
    const f = glob(pattern, cs ?? pattern !== pattern.toLowerCase());
    if (full)
      opts.predicate = and(opts.predicate, { op: "text", field: "fullname", filter: f, regex: !globMode });
    else if (globMode) opts.name_globs = [f];
    else opts.name_regex = f;
  }
  opts.exclude_dir_globs = excludes.map((v) => glob(v.replace(/\/\*\*$/, "")));
  opts.all_name_globs = excludes.filter((v) => !v.includes("/")).map((v) => glob(v, true, true));
  opts.path_globs = excludes.filter((v) => v.includes("/")).map((v) => glob(v, true, true));
  const source: Source = { op: "tree", style: "fd", options: opts, absolute };
  return {
    source,
    targets: terms.length ? terms.map((v) => target(v, cwd, p)) : [{ ...target(".", cwd, p), implicit: true }],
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
        targets: s.paths.map((v) => target(v, cwd, platform, true)),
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
    const shellGlobs =
      platform !== "win32" && !ps
        ? args
            .filter((t) => hasShellGlob(t) && !(parsed.source.op === "du" && !t.startsWith("-")))
            .map((t) => word(t, platform))
        : [];
    return {
      cwd,
      locations: u.locations,
      platform,
      ...parsed,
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
