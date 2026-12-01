import type { GlobFilter, Predicate } from "./fs-types.ts";
import { commaWords, numberArg, type Platform, supported, tokenize, word } from "./shell-lexer.ts";

export const glob = (pattern: string, case_sensitive = true, negate = false): GlobFilter => ({
  pattern,
  case_sensitive,
  negate,
});
const text = (field: string, filter: GlobFilter, regex = false): Predicate => ({
  op: "text",
  field,
  filter,
  regex,
});
const negate = (term: Predicate): Predicate => ({ op: "not", term });
export function combine(op: "all" | "any", terms: Predicate[]): Predicate {
  return terms.length === 1 ? terms[0] : { op, terms };
}
export function and(a: Predicate | undefined, b: Predicate) {
  return a ? combine("all", [a, b]) : b;
}
const escaped = (s: string) => s.replace(/[.*+?^\${}()|[\]\\]/g, "\\$&");
export function sizeValue(raw: string): number {
  const m = /^(\d+(?:\.\d+)?)(B|KB|MB|GB|TB)?$/i.exec(raw);
  supported(m);
  const power = ["B", "KB", "MB", "GB", "TB"].indexOf(m[2]?.toUpperCase() ?? "B");
  const n = Number(m[1]) * 1024 ** power;
  supported(Number.isSafeInteger(n));
  return n;
}
function numeric(field: string, op: string, n: number): Predicate {
  const p: Predicate = { op: "range", field };
  if (["gt", "ge", "eq", "ne"].includes(op)) p.min = n + Number(op === "gt");
  if (["lt", "le", "eq", "ne"].includes(op)) p.max = n - Number(op === "lt");
  return op === "ne" ? negate(p) : p;
}

export function wherePredicate(args: string[], platform: Platform, now = Date.now()): Predicate {
  const script = args.length === 1 && args[0].startsWith("{") && args[0].endsWith("}");
  const parse = (tokens: string[]): Predicate => {
    supported(tokens.length);
    for (const [op, key] of [
      ["-or", "any"],
      ["-and", "all"],
    ] as const) {
      const i = tokens.findIndex((t) => t.toLowerCase() === op);
      if (i >= 0) return combine(key, [parse(tokens.slice(0, i)), parse(tokens.slice(i + 1))]);
    }
    if (/^(?:-not|!)$/i.test(tokens[0])) return negate(parse(tokens.slice(1)));
    if (tokens[0].startsWith("!")) return negate(parse([tokens[0].slice(1), ...tokens.slice(1)]));
    if (tokens.length === 1 && /^\([\s\S]*\)$/.test(tokens[0]))
      return parse(tokenize(tokens[0].slice(1, -1), platform));
    const key = script ? /^\$(?:_|PSItem)\.(\w+)$/i.exec(tokens[0])?.[1] : tokens[0];
    supported(key);
    const field = key.toLowerCase();
    if (field === "psiscontainer" && tokens.length === 1) return { op: "kind", value: "ps_dirs" };
    supported(tokens.length >= 3 && /^-[a-z]+$/i.test(tokens[1]));
    const op = tokens[1].slice(1).toLowerCase();
    if (field === "length" || field === "lastwritetime") {
      supported(tokens.length === 3 && /^(gt|ge|lt|le|eq|ne)$/.test(op));
      if (field === "length") return numeric("length", op, sizeValue(word(tokens[2], platform)));
      const date = /^\(\s*Get-Date\s*\)\.Add(Days|Hours)\(\s*(-?\d+(?:\.\d+)?)\s*\)$/i.exec(tokens[2]);
      supported(date);
      return numeric(
        "mtime",
        op,
        Math.floor(now + Number(date[2]) * (date[1].toLowerCase() === "days" ? 86400000 : 3600000)),
      );
    }
    supported(["fullname", "name", "directoryname", "extension"].includes(field));
    const match = /^(c|i)?(notlike|like|notmatch|match|eq|ne|in|notin)$/.exec(op);
    supported(match);
    const operator = match[2],
      cs = match[1] === "c";
    let args = tokens.slice(2);
    if (operator.endsWith("in") && args.length === 1 && /^@\([\s\S]*\)$/.test(args[0]))
      args = tokenize(args[0].slice(2, -1), platform);
    supported(args.every((t, i) => !i || t.startsWith(",") || args[i - 1].endsWith(",")));
    const values = commaWords(args, platform);
    supported(values.length && (operator.endsWith("in") || (values.length === 1 && tokens.length === 3)));
    const negative = /^(not|ne$)/.test(operator);
    const preds = values.map((v) =>
      operator.endsWith("like")
        ? text(field, glob(v, cs))
        : text(field, glob(operator.endsWith("match") ? v : "^" + escaped(v) + "$", cs), true),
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
export function findExpression(raw: string[], platform: Platform): FindExpression {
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
    if (t === "!" || t === "-not") return negate(atom());
    if (t === "(") {
      const inner = or();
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
  function or(): Predicate {
    const group = [both()];
    while (["-o", "-or"].includes(tokens[index])) {
      index++;
      group.push(both());
    }
    return combine("any", group);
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
  if (index < tokens.length && !["-ls", "-print"].includes(tokens[index])) {
    let p = or();
    if (tokens[index] === "-prune") {
      index++;
      supported(["-o", "-or"].includes(tokens[index++]));
      prune(p);
      p = index < tokens.length && !["-ls", "-print"].includes(tokens[index]) ? or() : { op: "all", terms: [] };
    }
    out.predicate = p;
  }
  if (tokens[index] === "-print" || tokens[index] === "-ls") {
    out.listing = tokens[index++] === "-ls";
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
