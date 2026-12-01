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
export function tokenize(source: string, platform: Platform): string[] {
  supported(!/[\0-\x08\x0b\x0c\x0e-\x1f]/.test(source));
  const win = platform === "win32";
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
      } else if (quote === '"' && (win ? c === tick : c === "\\")) i++;
      continue;
    }
    if (c === "'" || c === '"') {
      if (start < 0) start = i;
      quote = c;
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
      if (start < 0) start = i;
      stack.push(c === "{" ? "}" : ")");
      continue;
    }
    if (c === "}" || c === ")") {
      supported(stack.pop() === c);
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
    }
    supported(!"<>".includes(c) && c !== "#" && !(c === "|" && /[|&]/.test(source[i + 1] ?? " ")));
    if ("|;&".includes(c)) {
      end(i);
      if (c === "&") {
        supported(source[++i] === "&");
        tokens.push("&&");
      } else tokens.push(c);
    } else if (start < 0) start = i;
  }
  supported(!quote && !stack.length);
  end(source.length);
  return tokens;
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
          !(c === "%" && /^%\w+%/.test(raw.slice(i))),
      );
      if (c === tick) {
        supported(win && i + 1 < raw.length && !/[a-z0-9\r\n]/i.test(raw[i + 1]));
        value += raw[++i];
        continue;
      }
      if (!win && c === "\\" && (!quote || /["\\$]/.test(raw[i + 1] ?? " "))) {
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
export function commaWords(raw: string[], platform: Platform): string[] {
  return raw.flatMap((token) => {
    let q = "",
      start = 0;
    const items: string[] = [];
    for (let i = 0; i < token.length; i++) {
      const c = token[i];
      if (q) {
        if (c === q) q = "";
      } else if (c === "'" || c === '"') q = c;
      else if (c === ",") {
        if (i > start) items.push(word(token.slice(start, i), platform));
        start = i + 1;
      }
    }
    if (start < token.length) items.push(word(token.slice(start), platform));
    return items;
  });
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
  for (const t of tokens) {
    supported(!["&&", ";", "\n"].includes(t));
    if (t === "|") {
      supported(pipeline.at(-1)!.length);
      pipeline.push([]);
    } else pipeline.at(-1)!.push(t);
  }
  supported(pipeline.at(-1)!.length);
  return { cwd, locations, pipeline, silent, lastExit, member, cmd };
}
