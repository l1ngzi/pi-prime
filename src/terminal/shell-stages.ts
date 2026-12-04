import type { Predicate, ShellGrepOptions } from "./fs-types.ts";
import {
  collectCommaTokens,
  commaWords,
  expandPsHome,
  numberArg,
  type Platform,
  PS_COMMON_ALIASES,
  PS_COMMON_PARAMS,
  type PsParamSpec,
  psSwitchValue,
  resolvePsParam,
  splitPsParam,
  supported,
  tokenize,
  word,
} from "./shell-lexer.ts";
import { basicRegex, sizeValue, wherePredicate } from "./shell-predicates.ts";

export interface Column {
  name: string;
  field: string;
  // null is a calculated expression with no division (e.g. the raw rollup sum).
  divisor?: number | null;
  digits?: number;
}
export interface Rollup {
  columns: Column[];
  force: boolean;
  silent: boolean;
}
export interface Search {
  pattern: string;
  options: ShellGrepOptions;
  paths: string[];
  literal?: boolean;
}
export type Stage =
  | { op: "where"; predicate: Predicate }
  | {
      op: "sort";
      key: string;
      keys?: string[];
      desc: boolean;
      top?: number;
      bottom?: number;
      caseSensitive?: boolean;
      external?: boolean;
      unique?: boolean;
      numeric?: boolean;
      human?: boolean;
    }
  | {
      op: "select";
      first?: number;
      last?: number;
      skip?: number;
      skipLast?: number;
      unique?: boolean;
      columns?: Column[];
      expand?: string;
      binary?: "head" | "tail";
    }
  | { op: "measure"; field?: string; stats: string[]; line: boolean }
  | { op: "group"; field: string; noElement: boolean }
  | { op: "rollup"; spec: Rollup }
  | { op: "sls"; search: Search }
  | { op: "format"; list: boolean; hide: boolean; auto: boolean; wrap?: boolean; force?: boolean; columns: Column[] }
  | { op: "out"; string: boolean; width?: number }
  | { op: "wc" }
  | { op: "linegrep"; pattern: string; insensitive: boolean; invert: boolean; literal: boolean };
const fields =
  "FullName Name Length Extension DirectoryName Directory Parent BaseName PSIsContainer LastWriteTime Mode Count Sum Size SizeMB SizeGB MB GB SizeBytes Bytes Average Maximum Minimum StandardDeviation Property Lines Words Characters Path Filename Line LineNumber Pattern Matches Group".split(
    " ",
  );
export function property(raw: string, projected: string[] = []): string {
  const matches = (s: string) => s.toLowerCase() === raw.toLowerCase();
  const name = projected.find(matches) ?? fields.find(matches);
  supported(name);
  return name;
}
function calculated(label: string, formula: string, source: string): Column {
  const round = /^\[math\]::Round\(\s*(.+?)\s*,\s*(\d+)\s*\)$/i.exec(formula);
  const expr = (round?.[1] ?? formula).trim();
  const parts = expr.split(/\s*\/\s*/);
  supported(parts.length <= 2 && parts[0].toLowerCase() === source.toLowerCase());
  const digits = round ? numberArg(round[2]) : undefined;
  supported(digits === undefined || digits <= 15);
  const divisor = parts[1] ? sizeValue(parts[1]) : null;
  supported(divisor === null || divisor > 0);
  return { name: label, field: "Length", divisor, digits };
}
function column(t: string, p: Platform, projected: string[]): Column {
  if (!t.startsWith("@{")) {
    const field = property(word(t, p), projected);
    return { name: field, field };
  }
  const m =
    /^@\{\s*(?:n|name|label|l)\s*=\s*(['"])([\w .-]+)\1\s*;\s*(?:e|expression)\s*=\s*\{\s*(.*?)\s*\}\s*\}$/i.exec(
      t,
    );
  supported(m);
  return calculated(m[2], m[3].replace(/\$PSItem\./gi, "$_."), "$_.Length");
}
// Split property commas outside a calculated property or quoted string.
function splitTopLevelCommas(t: string): string[] {
  const parts: string[] = [];
  let depth = 0,
    q = "",
    start = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) {
      if (c === q) q = "";
      continue;
    }
    if (c === "'" || c === '"') q = c;
    else if (c === "{") depth++;
    else if (c === "}") depth--;
    else if (!depth && c === ",") {
      parts.push(t.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(t.slice(start));
  return parts;
}
function endsWithTopLevelComma(t: string): boolean {
  const segs = splitTopLevelCommas(t);
  return segs.length > 1 && segs.at(-1) === "";
}
function collectPropertyTokens(
  raw: string[],
  start: number,
  first?: string,
): { tokens: string[]; end: number } {
  const tokens = [first !== undefined ? first : raw[start]];
  supported(tokens[0] !== undefined);
  let i = start;
  while (endsWithTopLevelComma(tokens.at(-1)!) || (i + 1 < raw.length && raw[i + 1].startsWith(","))) {
    supported(i + 1 < raw.length && !raw[i + 1].startsWith("-"));
    tokens.push(raw[++i]);
  }
  return { tokens, end: i };
}
function columns(raw: string[], p: Platform, projected: string[]): Column[] {
  const parts: string[] = [];
  let needItem = false;
  for (const t of raw) {
    const segs = splitTopLevelCommas(t);
    for (let j = 0; j < segs.length; j++) {
      const seg = segs[j];
      if (j === 0) {
        if (seg === "") {
          supported(segs.length > 1 && !needItem && parts.length > 0);
          needItem = true;
          continue;
        }
        supported(parts.length === 0 || needItem);
        parts.push(seg);
        needItem = false;
      } else if (seg === "") {
        supported(j === segs.length - 1 && (!needItem || segs.length === 2));
        needItem = true;
      } else {
        parts.push(seg);
        needItem = false;
      }
    }
  }
  supported(!needItem && parts.length > 0);
  return parts.map((x) => column(x, p, projected));
}
function sumQuery(expr: string, p: Platform): { force: boolean; silent: boolean } {
  const m = /^\(\s*(.*?)\s*\)\.Sum$/is.exec(expr);
  supported(m);
  const args = tokenize(m[1], p);
  supported(/^(?:gci|get-childitem|dir|ls)$/i.test(args.shift()!));
  const pipe = args.indexOf("|");
  supported(pipe >= 0);
  const source = args.slice(0, pipe),
    measure = args.slice(pipe + 1).map((t) => t.toLowerCase());
  supported(
    /^(?:measure|measure-object)$/.test(measure.shift()!) &&
      measure.includes("-sum") &&
      measure.includes("length") &&
      measure.every((t) => ["-sum", "length", "-property"].includes(t)),
  );
  let path = false,
    recurse = false,
    force = false,
    silent = false;
  for (let i = 0; i < source.length; i++) {
    const rawTok = source[i];
    if (/^2>[ \t]*(?:\/dev\/null|\$null)$/i.test(rawTok)) {
      silent = true;
      continue;
    }
    const param = splitPsParam(rawTok);
    const t = param.name;
    if (/^\$(?:_|psitem)\.fullname$/.test(t)) {
      supported(!path);
      path = true;
    } else if (["-path", "-literalpath"].includes(t)) {
      const next = param.value !== undefined ? param.value : source[i + 1];
      supported(/^\$(?:_|psitem)\.fullname$/i.test(next ?? ""));
      if (param.value !== undefined) {
        supported(!path);
        path = true;
      }
    } else if (["-r", "-s", "-recurse"].includes(t)) recurse = psSwitchValue(param.value);
    else if (["-file", "-af"].includes(t)) supported(psSwitchValue(param.value));
    else if (t === "-force") force = psSwitchValue(param.value);
    else if (["-ea", "-erroraction"].includes(t)) {
      const val = param.value !== undefined ? word(param.value, p) : word(source[++i], p);
      supported(/^(0|silentlycontinue|ignore)$/i.test(val));
      silent = true;
    } else supported(false);
  }
  supported(path && recurse);
  return { force, silent };
}
export function folderRollup(block: string, p: Platform): Rollup {
  supported(block.startsWith("{") && block.endsWith("}"));
  let body = block.slice(1, -1).trim(),
    variable = "",
    source: ReturnType<typeof sumQuery> | undefined;
  const assignment = /^(\$[a-z]\w*)\s*=\s*(\(.*?\)\.Sum)\s*;\s*/is.exec(body);
  if (assignment) {
    variable = assignment[1];
    supported(
      !/^\$(?:home|psitem|env|lastexitcode|erroractionpreference|input|args|null|true|false)$/i.test(variable),
    );
    source = sumQuery(assignment[2], p);
    body = body.slice(assignment[0].length);
  }
  const hash = /^\[pscustomobject\]\s*@\{([\s\S]+)\}$/i.exec(body);
  supported(hash);
  const entries = hash[1]
    .trim()
    .split(/[;\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  let computed = false;
  const cols = entries.map((entry) => {
    const pair = /^(?:(['"])([A-Za-z][\w .-]*)\1|([A-Za-z]\w*))\s*=\s*([\s\S]+)$/.exec(entry);
    supported(pair);
    const label = pair[2] ?? pair[3];
    const rhs = pair[4].trim();
    const proj = /^\$(?:_|PSItem)\.(FullName|Name)$/i.exec(rhs);
    if (proj) return { name: label, field: property(proj[1]) };
    let expr = rhs;
    let operand = variable;
    if (!operand) {
      const inner = /\(\s*(?:gci|get-childitem|dir|ls)\b.*?\)\.Sum/is.exec(expr);
      supported(inner);
      const innerQuery = sumQuery(inner[0], p);
      supported(!source || (source.force === innerQuery.force && source.silent === innerQuery.silent));
      source = innerQuery;
      operand = "sum";
      expr = expr.replace(inner[0], operand);
    }
    computed = true;
    return calculated(label, expr, operand);
  });
  supported(computed && source);
  return { columns: cols, ...source };
}
export function selectString(raw: string[], p: Platform, inPipe: boolean): Search {
  const options: ShellGrepOptions = {
    ignore_case: true,
    binary_fallback: true,
    require_utf8: true,
    include_hidden: true,
    max_depth: 1,
  };
  let pattern: string | undefined;
  let pathMode: "path" | "literal" | undefined;
  const paths: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const param = splitPsParam(raw[i]);
    const nextRaw = () => (param.value !== undefined ? param.value : raw[++i]);
    switch (param.name) {
      case "-pattern":
        supported(pattern === undefined);
        pattern = word(nextRaw(), p);
        break;
      case "-path":
      case "-literalpath": {
        supported(!inPipe);
        const mode = param.name === "-literalpath" ? "literal" : "path";
        supported(pathMode === undefined || pathMode === mode);
        pathMode = mode;
        const col = collectCommaTokens(raw, param.value !== undefined ? i : ++i, p, param.value);
        i = col.end;
        paths.push(...commaWords(col.tokens, p, true));
        break;
      }
      case "-simplematch":
        options.literal = psSwitchValue(param.value);
        break;
      case "-casesensitive":
        options.ignore_case = !psSwitchValue(param.value);
        break;
      case "-list":
        options.max_per_file = psSwitchValue(param.value) ? 1 : undefined;
        break;
      case "-notmatch":
        options.invert_match = psSwitchValue(param.value);
        break;
      case "-context": {
        const col = collectCommaTokens(raw, param.value !== undefined ? i : ++i, p, param.value);
        i = col.end;
        const n = commaWords(col.tokens, p).map(numberArg);
        supported(n.length === 1 || n.length === 2);
        options.before_context = n[0];
        options.after_context = n.at(-1);
        break;
      }
      case "-exclude": {
        const col = collectCommaTokens(raw, param.value !== undefined ? i : ++i, p, param.value);
        i = col.end;
        options.exclude_globs = commaWords(col.tokens, p);
        break;
      }
      case "-ea":
      case "-erroraction":
        supported(/^(silentlycontinue|ignore|0)$/i.test(word(nextRaw(), p)));
        options.ignore_errors = true;
        break;
      default: {
        const t = word(raw[i], p, pattern !== undefined);
        supported(!raw[i].startsWith("-"));
        if (pattern === undefined) pattern = t;
        else {
          supported(!inPipe && pathMode !== "literal");
          pathMode = "path";
          paths.push(t);
        }
      }
    }
  }
  supported(pattern !== undefined && (inPipe || paths.length));
  return {
    pattern,
    paths: p === "win32" ? paths.map(expandPsHome) : paths,
    options,
    ...(pathMode === "literal" ? { literal: true } : {}),
  };
}
const SELECT_PARAMS: PsParamSpec = {
  all: [
    ...PS_COMMON_PARAMS,
    "caseinsensitive",
    "excludeproperty",
    "expandproperty",
    "first",
    "index",
    "inputobject",
    "last",
    "property",
    "skip",
    "skipindex",
    "skiplast",
    "unique",
    "wait",
  ],
  aliases: PS_COMMON_ALIASES,
};
const SORT_PARAMS: PsParamSpec = {
  all: [
    ...PS_COMMON_PARAMS,
    "bottom",
    "casesensitive",
    "culture",
    "descending",
    "inputobject",
    "property",
    "stable",
    "top",
    "unique",
  ],
  aliases: PS_COMMON_ALIASES,
};
const MEASURE_PARAMS: PsParamSpec = {
  all: [
    ...PS_COMMON_PARAMS,
    "allstats",
    "average",
    "character",
    "ignorewhitespace",
    "inputobject",
    "line",
    "maximum",
    "minimum",
    "property",
    "standarddeviation",
    "sum",
    "word",
  ],
  aliases: PS_COMMON_ALIASES,
};
const GROUP_PARAMS: PsParamSpec = {
  all: [
    ...PS_COMMON_PARAMS,
    "ashashtable",
    "asstring",
    "casesensitive",
    "culture",
    "inputobject",
    "noelement",
    "property",
  ],
  aliases: { ...PS_COMMON_ALIASES, aht: "ashashtable" },
};
const FT_PARAMS: PsParamSpec = {
  all: [
    ...PS_COMMON_PARAMS,
    "autosize",
    "displayerror",
    "expand",
    "force",
    "groupby",
    "hidetableheaders",
    "inputobject",
    "property",
    "repeatheader",
    "showerror",
    "view",
    "wrap",
  ],
  aliases: PS_COMMON_ALIASES,
};
const FL_PARAMS: PsParamSpec = {
  all: [
    ...PS_COMMON_PARAMS,
    "displayerror",
    "expand",
    "force",
    "groupby",
    "inputobject",
    "property",
    "showerror",
    "view",
  ],
  aliases: PS_COMMON_ALIASES,
};
const OUT_STRING_PARAMS: PsParamSpec = {
  all: [...PS_COMMON_PARAMS, "inputobject", "nonewline", "stream", "width"],
  aliases: PS_COMMON_ALIASES,
};
export function parseStage(words: string[], p: Platform, ps: boolean, projected: string[] = []): Stage {
  const cmd = words[0].toLowerCase(),
    a = words.slice(1),
    literal = (i: number) => word(a[i], p);
  if (!["grep", "head", "tail", "wc", "select-string", "sls"].includes(cmd) && (ps || cmd.includes("-"))) {
    let seenEa = false;
    for (let i = a.length - 1; i >= 0; i--) {
      const param = splitPsParam(a[i]);
      if (/^-(?:ea|errora(?:c(?:t(?:i(?:o(?:n)?)?)?)?)?)$/.test(param.name)) {
        supported(!seenEa);
        seenEa = true;
        if (param.value !== undefined) {
          supported(/^(?:silentlycontinue|ignore|0)$/i.test(word(param.value, p)));
          a.splice(i, 1);
        } else {
          supported(/^(?:silentlycontinue|ignore|0)$/i.test(word(a[i + 1], p)));
          a.splice(i, 2);
        }
      }
    }
  }
  if (cmd === "head" || cmd === "tail") {
    let n: number;
    if (a.length === 0) n = 10;
    else if (a.length === 2) {
      const flag = word(a[0], p);
      supported(flag === "-n" || (flag === "--lines" && p !== "darwin"));
      n = numberArg(word(a[1], p));
    } else {
      supported(a.length === 1);
      const v = word(a[0], p);
      if (/^-\d+$/.test(v)) n = numberArg(v.slice(1));
      else if (/^-n\d+$/.test(v)) n = numberArg(v.slice(2));
      else if (/^--lines=\d+$/.test(v) && p !== "darwin") n = numberArg(v.slice(8));
      else supported(false);
    }
    return cmd === "head" ? { op: "select", first: n, binary: "head" } : { op: "select", last: n, binary: "tail" };
  }
  if (cmd === "wc") {
    supported(a.length === 1 && a[0] === "-l");
    return { op: "wc" };
  }
  if (cmd === "grep") {
    let insensitive = false,
      invert = false,
      fixed = false,
      extended = false,
      pattern: string | undefined;
    for (let i = 0; i < a.length; i++) {
      const v = literal(i);
      if (/^-[ivEF]+$/.test(v)) {
        insensitive ||= v.includes("i");
        invert ||= v.includes("v");
        fixed ||= v.includes("F");
        extended ||= v.includes("E");
      } else {
        supported(!v.startsWith("-") && pattern === undefined);
        pattern = v;
      }
    }
    supported(pattern !== undefined);
    return {
      op: "linegrep",
      pattern: extended || fixed ? pattern : basicRegex(pattern),
      insensitive,
      invert,
      literal: fixed,
    };
  }
  if (cmd === "sort" && ((p !== "win32" && !ps) || a.some((t) => /^-[rnu h]+$/.test(t)))) {
    const f = a.join("");
    supported(a.every((t) => /^-[rnuh]+$/.test(t)));
    return {
      op: "sort",
      key: "text",
      external: true,
      desc: f.includes("r"),
      unique: f.includes("u"),
      numeric: f.includes("n"),
      human: f.includes("h"),
    };
  }
  if (["where-object", "where", "?"].includes(cmd)) return { op: "where", predicate: wherePredicate(a, p) };
  if (["sort-object", "sort"].includes(cmd)) {
    let keys: string[] = [],
      desc = false,
      unique = false,
      caseSensitive = false,
      top: number | undefined,
      bottom: number | undefined;
    const seen = new Set<string>();
    const mark = (k: string) => {
      supported(!seen.has(k));
      seen.add(k);
    };
    for (let i = 0; i < a.length; i++) {
      const param = splitPsParam(a[i]);
      const name = resolvePsParam(param.name, SORT_PARAMS);
      const val = () => (param.value !== undefined ? word(param.value, p) : literal(++i));
      if (name === "-descending") {
        mark("desc");
        desc = psSwitchValue(param.value);
      } else if (name === "-unique") {
        mark("unique");
        unique = psSwitchValue(param.value);
      } else if (name === "-casesensitive") {
        mark("cs");
        caseSensitive = psSwitchValue(param.value);
      } else if (name === "-top") {
        mark("top");
        top = numberArg(val());
        supported(top >= 1 && top <= 2_147_483_647);
      } else if (name === "-bottom") {
        mark("bottom");
        bottom = numberArg(val());
        supported(bottom >= 1 && bottom <= 2_147_483_647);
      } else if (name === "-property") {
        mark("property");
        const col = collectCommaTokens(a, param.value !== undefined ? i : ++i, p, param.value);
        i = col.end;
        keys = commaWords(col.tokens, p).map((k) => property(k, projected));
      } else {
        supported(!a[i].startsWith("-"));
        mark("property");
        const col = collectCommaTokens(a, i, p);
        i = col.end;
        keys = commaWords(col.tokens, p).map((k) => property(k, projected));
      }
    }
    supported(top === undefined || bottom === undefined);
    const stage: Extract<Stage, { op: "sort" }> = { op: "sort", key: keys[0] ?? "", desc };
    if (keys.length > 1) stage.keys = keys;
    if (unique) stage.unique = true;
    if (caseSensitive) stage.caseSensitive = true;
    if (top !== undefined) stage.top = top;
    if (bottom !== undefined) stage.bottom = bottom;
    return stage;
  }
  if (["select-object", "select"].includes(cmd)) {
    const stage: Extract<Stage, { op: "select" }> = { op: "select" };
    const seen = new Set<string>();
    const mark = (k: string) => {
      supported(!seen.has(k));
      seen.add(k);
    };
    let colTokens: string[] | undefined;
    for (let i = 0; i < a.length; i++) {
      const param = splitPsParam(a[i]);
      const name = resolvePsParam(param.name, SELECT_PARAMS);
      const val = () => (param.value !== undefined ? word(param.value, p) : literal(++i));
      if (name === "-first" || name === "-last" || name === "-skip") {
        const k = name.slice(1) as "first" | "last" | "skip";
        mark(k);
        const n = numberArg(val());
        supported(n <= 2_147_483_647);
        stage[k] = n;
      } else if (name === "-skiplast") {
        mark("skipLast");
        const n = numberArg(val());
        supported(n <= 2_147_483_647);
        stage.skipLast = n;
      } else if (name === "-unique") {
        mark("unique");
        if (psSwitchValue(param.value)) stage.unique = true;
      } else if (name === "-expandproperty") {
        mark("expand");
        stage.expand = property(val(), projected);
      } else if (name === "-property") {
        mark("property");
        const col = collectPropertyTokens(a, param.value !== undefined ? i : ++i, param.value);
        i = col.end;
        colTokens = col.tokens;
      } else {
        supported(!a[i].startsWith("-"));
        mark("property");
        const col = collectPropertyTokens(a, i);
        i = col.end;
        colTokens = col.tokens;
      }
    }
    if (colTokens) stage.columns = columns(colTokens, p, projected);
    supported(!(stage.expand && stage.columns));
    supported(stage.skipLast === undefined || (stage.first === undefined && stage.last === undefined));
    return stage;
  }
  if (["measure-object", "measure"].includes(cmd)) {
    let field: string | undefined,
      line = false;
    const stats: string[] = [];
    const seen = new Set<string>();
    const mark = (k: string) => {
      supported(!seen.has(k));
      seen.add(k);
    };
    for (let i = 0; i < a.length; i++) {
      const param = splitPsParam(a[i]);
      const v = resolvePsParam(param.name, MEASURE_PARAMS);
      if (v === "-line") {
        mark("line");
        // Explicitly passing -Line:$false still selects TextMeasureInfo in PowerShell; defer to pwsh.
        supported(psSwitchValue(param.value));
        line = true;
      } else if (v === "-sum") {
        mark("sum");
        if (psSwitchValue(param.value)) stats.push("Sum");
      } else if (v === "-maximum") {
        mark("max");
        if (psSwitchValue(param.value)) stats.push("Maximum");
      } else if (v === "-minimum") {
        mark("min");
        if (psSwitchValue(param.value)) stats.push("Minimum");
      } else if (v === "-average") {
        mark("avg");
        if (psSwitchValue(param.value)) stats.push("Average");
      } else if (v === "-property") {
        mark("property");
        field = property(param.value !== undefined ? word(param.value, p) : literal(++i), projected);
      } else {
        supported(!a[i].startsWith("-"));
        mark("property");
        field = property(literal(i), projected);
      }
    }
    supported(!line || (!field && !stats.length));
    return { op: "measure", field, stats, line };
  }
  if (["group-object", "group"].includes(cmd)) {
    let field = "",
      noElement = false;
    const seen = new Set<string>();
    const mark = (k: string) => {
      supported(!seen.has(k));
      seen.add(k);
    };
    for (let i = 0; i < a.length; i++) {
      const param = splitPsParam(a[i]);
      const name = resolvePsParam(param.name, GROUP_PARAMS);
      if (name === "-noelement") {
        mark("noelement");
        noElement = psSwitchValue(param.value);
      } else if (name === "-property") {
        mark("property");
        field = property(param.value !== undefined ? word(param.value, p) : literal(++i), projected);
      } else {
        supported(!a[i].startsWith("-"));
        mark("property");
        field = property(literal(i), projected);
      }
    }
    supported(field);
    return { op: "group", field, noElement };
  }
  if (["foreach-object", "%"].includes(cmd)) {
    supported(a.length === 1);
    const proj = /^\{\s*\$(?:_|PSItem)\.(FullName|Name)\s*\}$/i.exec(a[0]);
    return proj ? { op: "select", expand: property(proj[1]) } : { op: "rollup", spec: folderRollup(a[0], p) };
  }
  if (["select-string", "sls"].includes(cmd)) return { op: "sls", search: selectString(a, p, true) };
  if (["ft", "fl", "format-table", "format-list"].includes(cmd)) {
    const list = ["fl", "format-list"].includes(cmd);
    let auto = false,
      hide = false,
      wrap = false,
      force = false;
    let colTokens: string[] | undefined;
    const seen = new Set<string>();
    const mark = (k: string) => {
      supported(!seen.has(k));
      seen.add(k);
    };
    const spec = list ? FL_PARAMS : FT_PARAMS;
    for (let i = 0; i < a.length; i++) {
      const param = splitPsParam(a[i]);
      const name = resolvePsParam(param.name, spec);
      if (name === "-autosize") {
        supported(!list);
        mark("auto");
        auto = psSwitchValue(param.value);
      } else if (name === "-hidetableheaders") {
        supported(!list);
        mark("hide");
        hide = psSwitchValue(param.value);
      } else if (name === "-wrap") {
        supported(!list);
        mark("wrap");
        wrap = psSwitchValue(param.value);
      } else if (name === "-force") {
        mark("force");
        force = psSwitchValue(param.value);
      } else if (name === "-property") {
        mark("property");
        const col = collectPropertyTokens(a, param.value !== undefined ? i : ++i, param.value);
        i = col.end;
        colTokens = col.tokens;
      } else {
        supported(!a[i].startsWith("-"));
        mark("property");
        const col = collectPropertyTokens(a, i);
        i = col.end;
        colTokens = col.tokens;
      }
    }
    const stage: Extract<Stage, { op: "format" }> = {
      op: "format",
      list,
      auto,
      hide,
      columns: colTokens ? columns(colTokens, p, projected) : [],
    };
    if (wrap) stage.wrap = true;
    if (force) stage.force = true;
    return stage;
  }
  if (cmd === "out-string") {
    let width: number | undefined;
    const seen = new Set<string>();
    for (let i = 0; i < a.length; i++) {
      const param = splitPsParam(a[i]);
      const name = resolvePsParam(param.name, OUT_STRING_PARAMS);
      if (name === "-width") {
        supported(!seen.has("width"));
        seen.add("width");
        const n = numberArg(param.value !== undefined ? word(param.value, p) : literal(++i));
        supported(n >= 2 && n <= 2_147_483_647);
        width = n;
      } else supported(false);
    }
    return width !== undefined ? { op: "out", string: true, width } : { op: "out", string: true };
  }
  supported(cmd === "write-output" && !a.length);
  return { op: "out", string: false };
}
