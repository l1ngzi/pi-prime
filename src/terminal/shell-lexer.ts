import { homedir } from "node:os";
import { posix, win32 } from "node:path";

export function supported(value: unknown): asserts value {
  if (!value) throw new SyntaxError("Unsupported shell syntax");
}
export type Platform = NodeJS.Platform;
export const paths = (platform: Platform) => (platform === "win32" ? win32 : posix);
export const wildcard = (s: string) => /[*?[]/.test(s);
const tick = String.fromCharCode(96);

export function numberArg(s: string | undefined): number {
  supported(s !== undefined && /^\d+$/.test(s) && Number.isSafeInteger(Number(s)));
  return Number(s);
}

// Preserve spelling and quoting until the command grammar assigns each word a role.
// Groups remain opaque to the outer pipeline; only their own grammar can open them.
function scanTokens(source: string, platform: Platform, mode: "strict" | "inspect"): string[] {
  const inspect = mode === "inspect";
  supported(!/[\0-\x08\x0b\x0c\x0e-\x1f]/.test(source));
  const win = platform === "win32";
  // PowerShell treats Unicode curly quotes as interchangeable string delimiters even inside ASCII quotes.
  if (win) supported(!/[\u2018\u2019\u201A\u201B\u201C\u201D\u201E\u201F]/.test(source));
  const tokens: string[] = [],
    stack: string[] = [];
  let start = -1,
    quote = "";
  const end = (i: number) => {
    if (start >= 0) tokens.push(source.slice(start, i));
    start = -1;
  };
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (quote) {
      if (c === quote) {
        if (win && source[i + 1] === c) i++;
        else quote = "";
      } else if (quote === '"') {
        if (inspect && !win && c === "\\" && source[i + 1] === "\r") {
          supported(false);
        } else if (inspect && !win && c === "\\" && source[i + 1] === "\n") {
          i++;
        } else if (win ? c === tick : c === "\\") {
          i++;
        } else if (inspect) {
          supported(
            !(c === "$" && (source[i + 1] === "(" || (!win && /^(?:\\\n)+\(/.test(source.slice(i + 1))))) &&
              (win || c !== tick),
          );
        }
      }
      continue;
    }
    if (
      inspect &&
      c === "@" &&
      (source[i + 1] === "'" || source[i + 1] === '"') &&
      /^[ \t]*(?:\r?\n|$)/.test(source.slice(i + 2))
    ) {
      supported(false);
    }
    if (inspect && c === "#" && (stack.length ? /[\s{(|;&]/.test(source[i - 1]!) : start < 0)) {
      while (i + 1 < source.length && source[i + 1] !== "\n" && source[i + 1] !== "\r") i++;
      continue;
    }
    if (c === "'" || c === '"') {
      if (start < 0) start = i;
      quote = c;
      continue;
    }
    // PowerShell accepts Unicode dashes (–/—/―) as parameter prefixes; fail closed to pwsh.
    if (win && /[\u2013\u2014\u2015]/.test(c)) {
      if (!stack.length) supported(start >= 0);
      else supported(i > 0 && !/[\s{(|;,&]/.test(source[i - 1]));
    }
    if (win && c === tick && (source[i + 1] === "\n" || (source[i + 1] === "\r" && source[i + 2] === "\n"))) {
      // PowerShell treats backtick-newline attached to a bareword as an escaped literal newline inside that token, not a line continuation.
      if (!stack.length) supported(start < 0);
      else supported(i === 0 || /[\s{(|;,&]/.test(source[i - 1]));
      i += source[i + 1] === "\r" ? 2 : 1;
      continue;
    }
    if (inspect && !win && c === "\\" && source[i + 1] === "\r") {
      supported(false);
    }
    if (inspect && !win && c === "\\" && source[i + 1] === "\n") {
      if (!stack.length) supported(start < 0);
      else supported(i === 0 || /[\s{(|;&]/.test(source[i - 1]!));
      i++;
      continue;
    }
    if (
      (win && c === tick) ||
      (!win && c === "\\") ||
      (win && c === "\\" && /[()]/.test(source[i + 1] ?? " "))
    ) {
      if (start < 0) start = i;
      supported(++i < source.length);
      continue;
    }
    supported(c !== tick && !(c === "$" && source[i + 1] === "("));
    if (c === "{" || c === "(") {
      if (inspect && !stack.length) {
        end(i);
        start = i;
      } else if (start < 0) {
        start = i;
      }
      stack.push(c === "{" ? "}" : ")");
      continue;
    }
    if (c === "}" || c === ")") {
      supported(stack.pop() === c);
      if (inspect && !stack.length) end(i + 1);
      continue;
    }
    if (stack.length) continue;
    if (/\s/.test(c)) {
      end(i);
      if (c === "\n" || (c === "\r" && source[i + 1] !== "\n")) tokens.push("\n");
      continue;
    }
    if (start < 0 && c === "2") {
      const discard = /^2>[ \t]*(?:\/dev\/null|\$null)(?=$|[\s|;&])/i.exec(source.slice(i));
      if (discard) {
        tokens.push(discard[0]);
        i += discard[0].length - 1;
        continue;
      }
      if (inspect && /^2>&1(?=$|[\s|;&])/.test(source.slice(i))) {
        tokens.push("2>&1");
        i += 3;
        continue;
      }
    }
    supported(
      !"<>".includes(c) &&
        c !== "#" &&
        !(c === "|" && (inspect ? source[i + 1] === "&" : /[|&]/.test(source[i + 1] ?? " "))),
    );
    if ("|;&".includes(c)) {
      if (c === "&") {
        if (source[i + 1] === "&") {
          end(i);
          i++;
          tokens.push("&&");
        } else {
          const prev = tokens.at(-1);
          supported(
            inspect &&
              start < 0 &&
              (source[i + 1] === " " || source[i + 1] === "\t") &&
              (prev === undefined || prev === ";" || prev === "&&" || prev === "||" || prev === "\n" || prev === "|"),
          );
          tokens.push("&");
        }
      } else if (inspect && c === "|" && source[i + 1] === "|") {
        end(i);
        i++;
        tokens.push("||");
      } else {
        end(i);
        tokens.push(c);
      }
    } else if (start < 0) start = i;
  }
  supported(!quote && !stack.length);
  end(source.length);
  return tokens;
}

export function tokenize(source: string, platform: Platform): string[] {
  return scanTokens(source, platform, "strict");
}

export function tokenizeForInspection(source: string, platform: Platform): string[] | null {
  try {
    return scanTokens(source, platform, "inspect");
  } catch {
    return null;
  }
}

// Decode a literal argument without invoking the shell. Callers explicitly opt into
// home expansion only for paths. Quoted dollars in single quotes stay literal.
export function word(raw: string, platform: Platform, path = false): string {
  supported(raw !== undefined);
  const win = platform === "win32";
  let value = "",
    quote = "",
    home = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quote && c === quote) {
      if (win && raw[i + 1] === quote) {
        value += c;
        i++;
      } else quote = "";
      continue;
    }
    if (!quote && (c === "'" || c === '"')) {
      quote = c;
      continue;
    }
    if (quote !== "'") {
      if (c === "$" && path && !value) {
        const prefix = /^(?:\$env:USERPROFILE|\$HOME)(?=["'\\/]|$)/i.exec(raw.slice(i));
        if (prefix) {
          home = true;
          value += homedir();
          i += prefix[0].length - 1;
          continue;
        }
      }
      supported(
        !(c === "$" && /[\w$@*?!#({:\-]/.test(raw[i + 1] ?? " ")) &&
          !(c === "%" && /^%\w+%/.test(raw.slice(i))) &&
          !(win && !quote && i === 0 && c === "@" && /\w/.test(raw[1] ?? "")),
      );
      if (c === tick) {
        supported(win && i + 1 < raw.length && !/[a-z0-9\r\n]/i.test(raw[i + 1]));
        value += raw[++i];
        continue;
      }
      if (!win && c === "\\" && (!quote || /["\\$\n]/.test(raw[i + 1] ?? " "))) {
        supported(i + 1 < raw.length && raw[i + 1] !== "\n");
        value += raw[++i];
        continue;
      }
    }
    if (!quote) supported(!/[{}();|&<>#\r\n]/.test(c));
    value += c;
  }
  supported(!quote && !value.includes("\0"));
  if (path && !home && raw[0] === "~") {
    supported(/^~(?:[\\/]|$)/.test(value));
    value = homedir() + value.slice(1);
  }
  return value;
}
export function expandPsHome(value: string): string {
  if (!value.startsWith("~")) return value;
  supported(/^~(?:[\\/]|$)/.test(value));
  return homedir() + value.slice(1);
}
export function splitPsParam(token: string): { name: string; value?: string } {
  const m = /^(-[A-Za-z][A-Za-z0-9]*):([\s\S]*)$/.exec(token);
  if (!m) return { name: token.toLowerCase() };
  supported(m[2].length > 0);
  return { name: m[1].toLowerCase(), value: m[2] };
}
export interface PsParamSpec {
  all: readonly string[];
  aliases?: Record<string, string>;
}
export const PS_COMMON_PARAMS = [
  "debug",
  "erroraction",
  "errorvariable",
  "informationaction",
  "informationvariable",
  "outbuffer",
  "outvariable",
  "pipelinevariable",
  "progressaction",
  "verbose",
  "warningaction",
  "warningvariable",
] as const;
export const PS_COMMON_ALIASES: Record<string, string> = {
  db: "debug",
  ea: "erroraction",
  ev: "errorvariable",
  infa: "informationaction",
  iv: "informationvariable",
  ob: "outbuffer",
  ov: "outvariable",
  proga: "progressaction",
  pv: "pipelinevariable",
  vb: "verbose",
  wa: "warningaction",
  wv: "warningvariable",
};
export function resolvePsParam(raw: string, spec: PsParamSpec): string {
  if (!raw.startsWith("-")) return raw;
  const body = raw.slice(1);
  if (!body) return raw;
  if (spec.all.includes(body)) return raw;
  const alias = spec.aliases?.[body];
  if (alias !== undefined) return "-" + alias;
  const hits = new Set<string>();
  for (const p of spec.all) {
    if (p.startsWith(body)) hits.add(p);
  }
  if (spec.aliases) {
    for (const [k, target] of Object.entries(spec.aliases)) {
      if (k.startsWith(body)) hits.add(target);
    }
  }
  return hits.size === 1 ? "-" + hits.values().next().value : raw;
}
export function createSeenTracker(): (key: string) => void {
  const seen = new Set<string>();
  return (key: string) => {
    supported(!seen.has(key));
    seen.add(key);
  };
}

export function psSwitchValue(value: string | undefined): boolean {
  if (value === undefined || /^\$true$/i.test(value)) return true;
  if (/^\$false$/i.test(value)) return false;
  supported(false);
}
function splitUnquotedCommas(
  token: string,
  platform: Platform,
  options?: { topLevelBraces?: boolean },
): string[] {
  const win = platform === "win32";
  const topLevelBraces = Boolean(options?.topLevelBraces);
  if (win) supported(!/[\u2018\u2019\u201A\u201B\u201C\u201D\u201E\u201F]/.test(token));
  let q = "";
  let depth = 0;
  let start = 0;
  const segs: string[] = [];
  for (let i = 0; i < token.length; i++) {
    const c = token[i]!;
    if (q) {
      if (c === q) {
        if (win && token[i + 1] === q) i++;
        else q = "";
      } else if (q === '"' && (win ? c === tick : c === "\\")) {
        i++;
      }
    } else if (c === "'" || c === '"') {
      q = c;
    } else if ((win && c === tick) || (!win && c === "\\")) {
      i++;
    } else if (topLevelBraces && c === "{") {
      depth++;
    } else if (topLevelBraces && c === "}") {
      depth--;
    } else if (depth === 0 && c === ",") {
      segs.push(token.slice(start, i));
      start = i + 1;
    }
  }
  segs.push(token.slice(start));
  return segs;
}
function endsWithUnquotedComma(
  token: string,
  platform: Platform,
  options?: { topLevelBraces?: boolean },
): boolean {
  const segs = splitUnquotedCommas(token, platform, options);
  return segs.length > 1 && segs.at(-1) === "";
}
export function collectCommaTokens(
  raw: string[],
  start: number,
  platform: Platform,
  first?: string,
  options?: { topLevelBraces?: boolean },
): { tokens: string[]; end: number } {
  const tokens = [first !== undefined ? first : raw[start]!];
  supported(tokens[0] !== undefined);
  let i = start;
  while (
    endsWithUnquotedComma(tokens.at(-1)!, platform, options) ||
    (i + 1 < raw.length && raw[i + 1]!.startsWith(","))
  ) {
    supported(i + 1 < raw.length && !raw[i + 1]!.startsWith("-"));
    tokens.push(raw[++i]!);
  }
  return { tokens, end: i };
}
export function hasShellGlob(token: string): boolean {
  let quote = "";
  for (let i = 0; i < token.length; i++) {
    const c = token[i];
    if (c === "\\" && quote !== "'") {
      i++;
      continue;
    }
    if (quote) {
      if (c === quote) quote = "";
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if ("*?[".includes(c)) return true;
  }
  return false;
}
export function commaItems(
  raw: string[],
  platform: Platform,
  options?: { topLevelBraces?: boolean },
): string[] {
  const items: string[] = [];
  let needItem = false;
  for (const token of raw) {
    const segs = splitUnquotedCommas(token, platform, options);
    for (let j = 0; j < segs.length; j++) {
      const seg = segs[j]!;
      if (j === 0) {
        if (seg === "") {
          // Token starts with a comma; valid only immediately after a completed item.
          supported(segs.length > 1 && !needItem && items.length > 0);
          needItem = true;
          continue;
        }
        supported(items.length === 0 || needItem);
        items.push(seg);
        needItem = false;
      } else if (seg === "") {
        // Trailing comma at end of token (or standalone "," token) -> next token supplies next item.
        supported(j === segs.length - 1 && (!needItem || segs.length === 2));
        needItem = true;
      } else {
        items.push(seg);
        needItem = false;
      }
    }
  }
  supported(!needItem && items.length > 0);
  return items;
}
export function commaWords(raw: string[], platform: Platform, path = false): string[] {
  return commaItems(raw, platform).map((seg) => word(seg, platform, path));
}

export function unwrap(
  source: string,
  cwd: string,
  platform: Platform,
): {
  cwd: string;
  locations: string[];
  pipeline: string[][];
  silent: boolean;
  lastExit: boolean;
  member?: string;
  cmd: boolean;
} {
  let tokens = tokenize(source.trim(), platform);
  const locations: string[] = [];
  let silent = false,
    lastExit = false,
    member: string | undefined,
    cmd = false;
  tokens = tokens.filter((t) => {
    if (/^2>[ \t]*(?:\/dev\/null|\$null)$/i.test(t)) {
      silent = true;
      return false;
    }
    return true;
  });
  while (true) {
    const split = tokens.findIndex((t) => ["&&", ";", "\n"].includes(t));
    if (split < 0) break;
    const prefix = tokens.slice(0, split);
    if (
      tokens[split] !== "&&" &&
      /^\$ErrorActionPreference\s*=\s*(['"])(SilentlyContinue|Ignore)\1$/i.test(prefix.join(" "))
    )
      silent = true;
    else if (/^(cd|sl|set-location|push-location)$/i.test(prefix[0]) && prefix.length >= 2) {
      if (prefix.length === 3) supported(/^(\/d|-path|-literalpath)$/i.test(prefix[1]));
      else supported(prefix.length === 2);
      const p = word(prefix.at(-1)!, platform, true);
      supported(p && !wildcard(p) && !p.startsWith("-"));
      cwd = paths(platform).resolve(cwd, p);
      locations.push(cwd);
    } else break;
    tokens = tokens.slice(split + 1);
    while (tokens[0] === "\n") tokens.shift();
  }
  if (
    tokens.length >= 3 &&
    tokens.at(-3) === ";" &&
    /^exit$/i.test(tokens.at(-2)!) &&
    /^\$LASTEXITCODE$/i.test(tokens.at(-1)!)
  ) {
    tokens.splice(-3);
    lastExit = true;
  }
  if (tokens.length === 1) {
    const property = /^@?\(([\s\S]+)\)\.(Count|Sum)$/i.exec(tokens[0]);
    if (property) {
      member =
        tokens[0].startsWith("@(") && property[2].toLowerCase() === "count"
          ? "array_count"
          : property[2].toLowerCase();
      const nested = unwrap(property[1], cwd, platform);
      supported(!nested.member && !nested.cmd && !nested.lastExit && nested.cwd === cwd);
      return {
        ...nested,
        locations: [...locations, ...nested.locations],
        member,
        silent: silent || nested.silent,
        lastExit,
      };
    }
  }
  if (platform === "win32" && /^cmd(?:\.exe)?$/i.test(tokens[0]) && /^\/c$/i.test(tokens[1])) {
    tokens.splice(0, 2);
    cmd = true;
    if (tokens.length === 1 && tokens[0].startsWith('"'))
      tokens = tokenize(word(tokens[0], platform), platform);
    supported(/^(dir|where(?:\.exe)?)$/i.test(tokens[0]));
  }
  const pipeline: string[][] = [[]];
  let afterPipe = false;
  for (const t of tokens) {
    if (t === "\n" && afterPipe) continue;
    supported(!["&&", ";", "\n"].includes(t));
    if (t === "|") {
      supported(pipeline.at(-1)!.length);
      pipeline.push([]);
      afterPipe = true;
    } else {
      pipeline.at(-1)!.push(t);
      afterPipe = false;
    }
  }
  supported(pipeline.at(-1)!.length);
  return { cwd, locations, pipeline, silent, lastExit, member, cmd };
}
