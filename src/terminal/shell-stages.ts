import type { Predicate, ShellGrepOptions } from "./fs-types.ts";
import { commaWords, numberArg, type Platform, supported, tokenize, word } from "./shell-lexer.ts";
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
}
export type Stage =
  | { op: "where"; predicate: Predicate }
  | {
      op: "sort";
      key: string;
      desc: boolean;
      external?: boolean;
      unique?: boolean;
      numeric?: boolean;
      human?: boolean;
    }
  | { op: "select"; first?: number; last?: number; skip?: number; columns?: Column[]; expand?: string }
  | { op: "measure"; field?: string; stats: string[]; line: boolean }
  | { op: "group"; field: string; noElement: boolean }
  | { op: "rollup"; spec: Rollup }
  | { op: "sls"; search: Search }
  | { op: "format"; list: boolean; hide: boolean; auto: boolean; columns: Column[] }
  | { op: "out"; string: boolean }
  | { op: "wc" }
  | { op: "linegrep"; pattern: string; insensitive: boolean; invert: boolean; literal: boolean };
const fields =
  "FullName Name Length Extension DirectoryName LastWriteTime Mode Count Sum Size SizeMB SizeGB MB GB SizeBytes Bytes Average Maximum Minimum StandardDeviation Property Lines Words Characters Path Filename Line LineNumber Pattern Matches Group".split(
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
function columns(raw: string[], p: Platform, projected: string[]): Column[] {
  return raw.flatMap((t) => {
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
        if (i > start) parts.push(t.slice(start, i));
        start = i + 1;
      }
    }
    if (start < t.length) parts.push(t.slice(start));
    return parts.map((x) => column(x, p, projected));
  });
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
    const t = source[i].toLowerCase();
    if (/^2>[ \t]*(?:\/dev\/null|\$null)$/i.test(t)) {
      silent = true;
      continue;
    }
    if (/^\$(?:_|psitem)\.fullname$/.test(t)) {
      supported(!path);
      path = true;
    } else if (["-path", "-literalpath"].includes(t))
      supported(/^\$(?:_|psitem)\.fullname$/i.test(source[i + 1]));
    else if (["-r", "-recurse"].includes(t)) recurse = true;
    else if (["-file", "-af"].includes(t)) continue;
    else if (t === "-force") force = true;
    else if (["-ea", "-erroraction"].includes(t)) {
      supported(/^(0|silentlycontinue|ignore)$/i.test(word(source[++i], p)));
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
  const paths: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const t = word(raw[i], p, true);
    switch (t.toLowerCase()) {
      case "-pattern":
        supported(pattern === undefined);
        pattern = word(raw[++i], p);
        break;
      case "-path":
      case "-literalpath":
        supported(!inPipe);
        paths.push(...commaWords([raw[++i]], p));
        break;
      case "-simplematch":
        options.literal = true;
        break;
      case "-casesensitive":
        options.ignore_case = false;
        break;
      case "-list":
        options.max_per_file = 1;
        break;
      case "-notmatch":
        options.invert_match = true;
        break;
      case "-context": {
        const n = commaWords([raw[++i]], p).map(numberArg);
        supported(n.length === 1 || n.length === 2);
        options.before_context = n[0];
        options.after_context = n.at(-1);
        break;
      }
      case "-exclude":
        options.exclude_globs = commaWords([raw[++i]], p);
        break;
      case "-ea":
      case "-erroraction":
        supported(/^(silentlycontinue|ignore|0)$/i.test(word(raw[++i], p)));
        options.ignore_errors = true;
        break;
      default:
        supported(!t.startsWith("-"));
        if (pattern === undefined) pattern = t;
        else {
          supported(!inPipe);
          paths.push(t);
        }
    }
  }
  supported(pattern !== undefined && (inPipe || paths.length));
  return { pattern, paths, options };
}
export function parseStage(words: string[], p: Platform, ps: boolean, projected: string[] = []): Stage {
  const cmd = words[0].toLowerCase(),
    a = words.slice(1),
    literal = (i: number) => word(a[i], p);
  if (!["grep", "head", "tail", "wc", "select-string", "sls"].includes(cmd) && (ps || cmd.includes("-"))) {
    for (let i = a.length - 1; i >= 0; i--)
      if (/^(?:-ea|-erroraction)$/i.test(a[i])) {
        supported(/^(?:silentlycontinue|ignore|0)$/i.test(word(a[i + 1], p)));
        a.splice(i, 2);
      }
  }
  if (cmd === "head" || cmd === "tail") {
    const n =
      a.length === 0
        ? 10
        : a.length === 2 && a[0] === "-n"
          ? numberArg(a[1])
          : (supported(a.length === 1), numberArg(a[0].replace(/^-/, "")));
    return cmd === "head" ? { op: "select", first: n } : { op: "select", last: n };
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
  if (cmd === "sort" && (!ps || a.some((t) => /^-[rnu h]+$/.test(t)))) {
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
    let key = "",
      desc = false;
    for (let i = 0; i < a.length; i++) {
      const v = literal(i).toLowerCase();
      if (v === "-descending" || v === "-desc") desc = true;
      else if (v === "-property") {
        supported(!key);
        key = property(literal(++i), projected);
      } else {
        supported(!key);
        key = property(v, projected);
      }
    }
    return { op: "sort", key, desc };
  }
  if (["select-object", "select"].includes(cmd)) {
    const stage: Extract<Stage, { op: "select" }> = { op: "select" };
    const cols = [];
    for (let i = 0; i < a.length; i++) {
      const v = a[i].toLowerCase();
      if (v === "-first" || v === "-last" || v === "-skip")
        stage[v.slice(1) as "first" | "last" | "skip"] = numberArg(literal(++i));
      else if (v === "-expandproperty") stage.expand = property(literal(++i), projected);
      else if (v === "-property") supported(i + 1 < a.length);
      else cols.push(a[i]);
    }
    if (cols.length) stage.columns = columns(cols, p, projected);
    supported(!(stage.expand && stage.columns));
    return stage;
  }
  if (["measure-object", "measure"].includes(cmd)) {
    let field: string | undefined,
      line = false;
    const stats: string[] = [];
    for (let i = 0; i < a.length; i++) {
      const v = literal(i).toLowerCase();
      if (v === "-line") line = true;
      else if (["-sum", "-average", "-minimum", "-maximum"].includes(v)) stats.push(property(v.slice(1)));
      else {
        supported(!field);
        field = property(v === "-property" ? literal(++i) : v, projected);
      }
    }
    supported(!line || (!field && !stats.length));
    return { op: "measure", field, stats, line };
  }
  if (["group-object", "group"].includes(cmd)) {
    let field = "",
      noElement = false;
    for (let i = 0; i < a.length; i++) {
      const v = literal(i).toLowerCase();
      if (v === "-noelement") noElement = true;
      else {
        supported(!field);
        field = property(v === "-property" ? literal(++i) : v, projected);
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
    const flags = a.map((t) => t.toLowerCase());
    return {
      op: "format",
      list: ["fl", "format-list"].includes(cmd),
      auto: flags.includes("-autosize"),
      hide: flags.includes("-hidetableheaders"),
      columns: columns(
        a.filter((_, i) => !["-property", "-autosize", "-hidetableheaders"].includes(flags[i])),
        p,
        projected,
      ),
    };
  }
  supported(["out-string", "write-output"].includes(cmd) && !a.length);
  return { op: "out", string: cmd === "out-string" };
}
