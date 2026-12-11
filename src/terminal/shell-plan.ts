import type { DuOptions, ShellGrepOptions, TreeQueryOptions } from "./fs-types.ts";
import {
  collectCommaTokens,
  commaWords,
  createSeenTracker,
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
import { parseDu, parseFd, parseFind, parseGrep } from "./shell-plan-posix.ts";
import { glob } from "./shell-predicates.ts";
import { parseStage, selectString, type Stage } from "./shell-stages.ts";

export interface Target {
  path: string;
  display: string;
  wildcard?: string;
  literal?: boolean;
  implicit?: boolean;
}
interface AttrClause {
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
export function target(raw: string, cwd: string, p: Platform, expand = false, literal = false): Target {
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
  const mark = createSeenTracker();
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

export function planFastPath(
  command: string,
  cwd: string,
  platform: Platform = process.platform,
): ShellPlan | null {
  try {
    const u = unwrap(command, cwd, platform);
    const [first, ...pipelines] = u.pipeline;
    const name = first![0]!.toLowerCase();
    const args = first!.slice(1);
    cwd = u.cwd;
    let parsed: { source: Source; targets: Target[]; binary?: string };
    if (
      platform === "win32" &&
      ((name === "dir" && args.some((a) => /^\/[sb]$/i.test(a))) ||
        (/^where(?:\.exe)?$/.test(name) && /^\/r$/i.test(args[0]!)))
    ) {
      parsed = cmdListing(args, name !== "dir", platform, cwd);
    } else if (["gci", "get-childitem"].includes(name) || (platform === "win32" && ["dir", "ls"].includes(name))) {
      parsed = readGci(args, platform, cwd, u.silent);
    } else if (name === "find") {
      parsed = parseFind(args, platform, cwd);
    } else if (name === "du") {
      parsed = parseDu(args, platform, cwd);
    } else if (["grep", "egrep", "fgrep", "rg"].includes(name)) {
      parsed = parseGrep(name, args, platform, cwd);
    } else if (name === "fd" || name === "fdfind") {
      parsed = parseFd(name, args, platform, cwd);
    } else if (name === "sls" || name === "select-string") {
      const s = selectString(args, platform, false);
      parsed = {
        source: { op: "grep", style: "sls", options: s.options, pattern: s.pattern, numbers: true },
        targets: s.paths.map((v) => target(v, cwd, platform, !s.literal, Boolean(s.literal))),
      };
    } else {
      return null;
    }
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
