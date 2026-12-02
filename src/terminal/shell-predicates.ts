import type { GlobFilter, Predicate } from "./fs-types.ts";
import {
  commaWords,
  numberArg,
  type Platform,
  psSwitchValue,
  splitPsParam,
  supported,
  tokenize,
  word,
} from "./shell-lexer.ts";

export const glob = (pattern: string, case_sensitive = true, negate = false): GlobFilter => ({
  pattern,
  case_sensitive,
  negate,
});
const text = (field: string, filter: GlobFilter, regex = false, exact?: string): Predicate =>
  exact !== undefined ? { op: "text", field, filter, regex, exact } : { op: "text", field, filter, regex };
const negate = (term: Predicate): Predicate => ({ op: "not", term });
export function combine(op: "all" | "any", terms: Predicate[]): Predicate {
  return terms.length === 1 ? terms[0] : { op, terms };
}
export function and(a: Predicate | undefined, b: Predicate) {
  return a ? combine("all", [a, b]) : b;
}
export const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export function sizeValue(raw: string): number {
  const m = /^(\d+(?:\.\d+)?)(B|KB|MB|GB|TB)?$/i.exec(raw);
  supported(m);
  const power = ["B", "KB", "MB", "GB", "TB"].indexOf(m[2]?.toUpperCase() ?? "B");
  const n = Number(m[1]) * 1024 ** power;
  supported(Number.isSafeInteger(n));
  return n;
}
function numeric(field: string, op: string, n: number, script?: boolean): Predicate {
  const p: Predicate = { op: "range", field, ...(script !== undefined ? { script } : {}) };
  if (["gt", "ge", "eq", "ne"].includes(op)) p.min = n + Number(op === "gt");
  if (["lt", "le", "eq", "ne"].includes(op)) p.max = n - Number(op === "lt");
  return op === "ne" ? negate(p) : p;
}
export function addDotNetMonths(baseMs: number, months: number): number {
  const d = new Date(baseMs);
  const totalMonths = d.getFullYear() * 12 + d.getMonth() + months;
  const year = Math.floor(totalMonths / 12);
  const month = ((totalMonths % 12) + 12) % 12;
  supported(year >= 1 && year <= 9999);
  const maxDayProbe = new Date(0);
  maxDayProbe.setFullYear(year, month + 1, 0);
  const day = Math.min(d.getDate(), maxDayProbe.getDate());
  const out = new Date(0);
  out.setFullYear(year, month, day);
  out.setHours(d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds());
  supported(!Number.isNaN(out.getTime()));
  return out.getTime();
}

const rustTextFields = new Set(["name", "extension", "fullname", "path", "shell_path"]);
export function canPushPredicate(p: Predicate, entryKind?: string): boolean {
  switch (p.op) {
    case "all":
    case "any":
      return p.terms.every((t) => canPushPredicate(t, entryKind));
    case "not":
      return canPushPredicate(p.term, entryKind);
    case "kind":
    case "empty":
      return true;
    case "range":
      if (p.field === "mtime") return true;
      if (p.field === "length") {
        // DirectoryInfo has no Length: in scriptblock ($_.Length) PowerShell evaluates scalar length 1;
        // in simplified Where-Object Length it evaluates $null ($null -lt/-le N is True). Rust skips dirs.
        if (entryKind === "ps_files") return true;
        return p.script ? p.min !== undefined && p.min > 1 : p.min !== undefined && p.min > 0;
      }
      return false;
    case "text":
      if (rustTextFields.has(p.field)) return true;
      if (p.field === "directoryname") return entryKind === "ps_files";
      return false;
  }
}

export function stripPredicateForRust(p: Predicate): Predicate {
  switch (p.op) {
    case "all":
    case "any":
      return { op: p.op, terms: p.terms.map(stripPredicateForRust) };
    case "not":
      return { op: "not", term: stripPredicateForRust(p.term) };
    case "text":
      return { op: "text", field: p.field, filter: p.filter, regex: p.regex };
    case "range":
      return {
        op: "range",
        field: p.field,
        ...(p.min !== undefined ? { min: p.min } : {}),
        ...(p.max !== undefined ? { max: p.max } : {}),
      };
    default:
      return p;
  }
}

export function wherePredicate(args: string[], platform: Platform, now = Date.now()): Predicate {
  const script = args.length === 1 && args[0].startsWith("{") && args[0].endsWith("}");
  const parse = (tokens: string[]): Predicate => {
    supported(tokens.length);
    if (script) {
      // PowerShell -and and -or share equal precedence and associate left-to-right.
      for (let i = tokens.length - 1; i >= 0; i--) {
        const op = tokens[i].toLowerCase();
        if (op === "-or" || op === "-and") {
          return combine(op === "-or" ? "any" : "all", [
            parse(tokens.slice(0, i)),
            parse(tokens.slice(i + 1)),
          ]);
        }
      }
      // PowerShell unary -not / ! binds tighter than binary comparison operators (-not $a -eq $b is (-not $a) -eq $b).
      if (/^(?:-not|!)$/i.test(tokens[0])) {
        const rest = tokens.slice(1);
        supported(rest.length === 1);
        return negate(parse(rest));
      }
      if (tokens[0].startsWith("!")) {
        supported(tokens.length === 1);
        return negate(parse([tokens[0].slice(1)]));
      }
      if (tokens.length === 1 && /^\([\s\S]*\)$/.test(tokens[0]))
        return parse(tokenize(tokens[0].slice(1, -1), platform));
    } else {
      // Simplified Where-Object syntax: optional -Not (unary only), optional -Property / -Property:<name>
      const first = splitPsParam(tokens[0]);
      if (first.name === "-not") {
        const neg = psSwitchValue(first.value);
        let targetTokens = tokens.slice(1);
        if (targetTokens.length) {
          const next = splitPsParam(targetTokens[0]);
          if (next.name === "-property") {
            const propToken = next.value !== undefined ? next.value : targetTokens[1];
            supported(propToken !== undefined);
            targetTokens = [propToken, ...(next.value !== undefined ? targetTokens.slice(1) : targetTokens.slice(2))];
          }
        }
        supported(targetTokens.length === 1);
        const rest = parse(targetTokens);
        return neg ? negate(rest) : rest;
      }
      if (first.name === "-property") {
        const propToken = first.value !== undefined ? first.value : tokens[1];
        supported(propToken !== undefined);
        const rest = first.value !== undefined ? tokens.slice(1) : tokens.slice(2);
        return parse([propToken, ...rest]);
      }
    }
    const key = script ? /^\$(?:_|PSItem)\.(\w+)$/i.exec(tokens[0])?.[1] : word(tokens[0], platform);
    supported(key && /^\w+$/.test(key));
    const field = key.toLowerCase();
    if (field === "psiscontainer") {
      if (tokens.length === 1) return { op: "kind", value: "ps_dirs" };
      supported(tokens.length === 3 && /^-[a-z]+$/i.test(tokens[1]));
      const op = tokens[1].slice(1).toLowerCase();
      const m = /^(?:c|i)?(eq|ne)$/.exec(op);
      supported(m);
      const boolVal = /^\$true$/i.test(tokens[2]) ? true : /^\$false$/i.test(tokens[2]) ? false : undefined;
      supported(boolVal !== undefined);
      const wantDir = m[1] === "eq" ? boolVal : !boolVal;
      return wantDir ? { op: "kind", value: "ps_dirs" } : negate({ op: "kind", value: "ps_dirs" });
    }
    supported(tokens.length >= 3 && /^-[a-z]+$/i.test(tokens[1]));
    const op = tokens[1].slice(1).toLowerCase();
    if (field === "length" || field === "lastwritetime") {
      const cmp = /^(?:c|i)?(gt|ge|lt|le|eq|ne)$/.exec(op)?.[1];
      supported(tokens.length === 3 && cmp);
      if (field === "length") return numeric("length", cmp, sizeValue(word(tokens[2], platform)), script);
      const date =
        /^\(\s*Get-Date\s*\)\.Add(Days|Hours|Minutes|Seconds|Months|Years)\(\s*(-?\d+(?:\.\d+)?)\s*\)$/i.exec(
          tokens[2],
        );
      supported(date);
      const unit = date[1].toLowerCase();
      const amount = date[2];
      let targetMs: number;
      if (unit === "months" || unit === "years") {
        supported(/^-?\d+$/.test(amount));
        const n = Number(amount);
        supported(Number.isSafeInteger(n));
        targetMs = addDotNetMonths(now, unit === "years" ? n * 12 : n);
      } else {
        const mult = { days: 86_400_000, hours: 3_600_000, minutes: 60_000, seconds: 1_000 }[unit]!;
        targetMs = Math.floor(now + Number(amount) * mult);
        supported(Number.isSafeInteger(targetMs));
      }
      return numeric("mtime", cmp, targetMs);
    }
    supported(
      ["fullname", "name", "directoryname", "directory", "parent", "basename", "extension"].includes(field),
    );
    const match = /^(c|i)?(notlike|like|notmatch|match|eq|ne|in|notin)$/.exec(op);
    supported(match);
    const operator = match[2],
      cs = match[1] === "c";
    let rhs = tokens.slice(2);
    if (operator.endsWith("in") && rhs.length === 1 && /^@\([\s\S]*\)$/.test(rhs[0]))
      rhs = tokenize(rhs[0].slice(2, -1), platform);
    const values = commaWords(rhs, platform);
    supported(values.length && (operator.endsWith("in") || (values.length === 1 && tokens.length === 3)));
    const negative = /^(not|ne$)/.test(operator);
    const exact = operator === "eq" || operator === "ne" || operator === "in" || operator === "notin";
    const preds = values.map((v) =>
      operator.endsWith("like")
        ? text(field, glob(v, cs))
        : text(field, glob(operator.endsWith("match") ? v : "^" + escaped(v) + "$", cs), true, exact ? v : undefined),
    );
    const p = combine("any", preds);
    return negative ? negate(p) : p;
  };
  return parse(script ? tokenize(args[0].slice(1, -1), platform) : args);
}

export interface FindExpression {
  predicate?: Predicate;
  prune: GlobFilter[];
  listing: boolean;
  min?: number;
  max?: number;
}
export function findExpression(raw: string[], platform: Platform, now = Date.now()): FindExpression {
  const tokens = raw.flatMap(function expand(t): string[] {
    if (t === "\\(" || t === "\\)") return [t[1]];
    if (t.startsWith("(") && t.endsWith(")"))
      return ["(", ...tokenize(t.slice(1, -1), platform).flatMap(expand), ")"];
    return [word(t, platform)];
  });
  const out: FindExpression = { prune: [], listing: false };
  let index = 0;
  function atom(): Predicate {
    const t = tokens[index++];
    if (t === "!" || t === "-not") {
      supported(tokens[index] !== "-maxdepth" && tokens[index] !== "-mindepth");
      return negate(atom());
    }
    if (t === "(") {
      const inner = or().predicate;
      supported(tokens[index++] === ")");
      return inner;
    }
    if (t === "-type") {
      const k = ({ f: "files", d: "dirs", l: "symlinks" } as Record<string, string>)[tokens[index++]];
      supported(k);
      return { op: "kind", value: k };
    }
    if (t === "-empty") return { op: "empty" };
    const field = /^-(i)?(name|path|wholename|regex)$/.exec(t);
    if (field) {
      const pat = tokens[index++];
      supported(pat !== undefined);
      const re = field[2] === "regex";
      return text(
        field[2] === "name" ? "name" : "shell_path",
        glob(re ? "^(?:" + basicRegex(pat, "|(){}") + ")$" : pat, !field[1]),
        re,
      );
    }
    if (t === "-size") {
      const n = /^([+-]?)(\d+)([cbkMG]?)$/.exec(tokens[index++]);
      supported(n);
      const unit = { c: 1, b: 512, "": 512, k: 1024, M: 1024 ** 2, G: 1024 ** 3 }[n[3]]!;
      const target = numberArg(n[2]) * unit;
      supported(Number.isSafeInteger(target));
      if (n[1] === "+") return { op: "range", field: "size", min: target + 1 };
      if (n[1] === "-") return { op: "range", field: "size", max: target - unit };
      return { op: "range", field: "size", min: Math.max(0, target - unit + 1), max: target };
    }
    if (t === "-mmin") {
      const m = /^([+-]?)(\d+)$/.exec(tokens[index++] ?? "");
      supported(m);
      const n = numberArg(m[2]);
      const ms = n * 60_000;
      supported(Number.isSafeInteger(ms));
      if (m[1] === "+") return { op: "range", field: "mtime", max: now - ms - 1 };
      if (m[1] === "-") return { op: "range", field: "mtime", min: now - ms + 1 };
      return { op: "range", field: "mtime", min: now - ms, max: now - (n - 1) * 60_000 };
    }
    if (t === "-maxdepth" || t === "-mindepth") {
      out[t === "-maxdepth" ? "max" : "min"] = numberArg(tokens[index++]);
      return { op: "all", terms: [] };
    }
    supported(false);
  }
  function both(): Predicate {
    const group = [atom()];
    while (index < tokens.length && ![")", "-o", "-or", "-prune", "-print", "-ls"].includes(tokens[index])) {
      if (["-a", "-and"].includes(tokens[index])) index++;
      group.push(atom());
    }
    return combine("all", group);
  }
  function or(): { predicate: Predicate; hasOr: boolean } {
    const group = [both()];
    while (["-o", "-or"].includes(tokens[index])) {
      index++;
      group.push(both());
    }
    return { predicate: combine("any", group), hasOr: group.length > 1 };
  }
  function prune(p: Predicate): void {
    if (p.op === "any") return p.terms.forEach(prune);
    if (p.op === "all") {
      const predicates = p.terms.filter(
        (t) => !(t.op === "kind" && t.value === "dirs") && !(t.op === "all" && !t.terms.length),
      );
      supported(predicates.length === 1);
      return prune(predicates[0]);
    }
    supported(p.op === "text" && !p.regex && ["name", "shell_path"].includes(p.field));
    out.prune.push({ ...p.filter, pattern: p.filter.pattern.replace(/^\.\//, "") });
  }
  let topHasOr = false;
  if (index < tokens.length && !["-ls", "-print"].includes(tokens[index])) {
    let parsed = or();
    let p = parsed.predicate;
    topHasOr = parsed.hasOr;
    if (tokens[index] === "-prune") {
      index++;
      supported(["-o", "-or"].includes(tokens[index++]));
      prune(p);
      if (index < tokens.length && !["-ls", "-print"].includes(tokens[index])) {
        const after = or();
        p = after.predicate;
        topHasOr = after.hasOr;
      } else {
        p = { op: "all", terms: [] };
        topHasOr = false;
      }
    }
    out.predicate = p;
  }
  if (tokens[index] === "-print" || tokens[index] === "-ls") {
    // Unparenthesized top-level `-o` binds looser than explicit `-print`/`-ls` in GNU find.
    supported(!topHasOr);
    out.listing = tokens[index++] === "-ls";
  }
  while (tokens[index] === "-maxdepth" || tokens[index] === "-mindepth") {
    const opt = tokens[index++];
    out[opt === "-maxdepth" ? "max" : "min"] = numberArg(tokens[index++]);
  }
  supported(index === tokens.length);
  return out;
}

// Translate the BRE operators whose escaping is reversed in ERE/Rust regex.
export function basicRegex(s: string, reversed = "+?|(){}") {
  let out = "",
    inClass = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\\") {
      const n = s[++i];
      supported(n !== undefined && !/[1-9]/.test(n));
      out += !inClass && reversed.includes(n) ? n : "\\" + n;
    } else if (c === "[") {
      inClass = true;
      out += c;
    } else if (c === "]") {
      inClass = false;
      out += c;
    } else out += !inClass && reversed.includes(c) ? "\\" + c : c;
  }
  return out;
}
