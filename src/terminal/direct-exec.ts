import { paths, type Platform } from "./shell-lexer.ts";

export interface DirectExecPlan {
  program: string;
  args: string[];
  cwd: string;
  oldpwd?: string;
  locations: string[];
  env?: Record<string, string | null>;
  discard_stderr?: boolean;
  normalize_exit_code?: boolean;
}

const WIN_SCRIPT_THRESHOLD = 8_192;
const UNIX_SCRIPT_THRESHOLD = 64_000;
const TICK = String.fromCharCode(96);

// Built-in keywords, PowerShell 7 `-NoProfile` aliases, and non-Verb-Noun functions
// that take precedence over external executables on PATH.
const PS_RESERVED_COMMANDS = new Set([
  // Language keywords
  "begin", "break", "catch", "class", "continue", "data", "do", "dynamicparam",
  "else", "elseif", "end", "enum", "exit", "filter", "finally", "for", "foreach",
  "function", "if", "in", "inlinescript", "parallel", "param", "process", "return",
  "sequence", "switch", "throw", "trap", "try", "until", "using", "while", "workflow",
  // PowerShell 7 built-in aliases (Get-Alias under -NoProfile)
  "?", "%", "ac", "cat", "cd", "chdir", "clc", "clear", "clhy", "cli", "clp", "cls",
  "clv", "cnsn", "compare", "copy", "cp", "cpi", "cpp", "cvpa", "dbp", "del", "diff",
  "dir", "dnsn", "ebp", "echo", "epal", "epcsv", "erase", "etsn", "exsn", "fc", "fhx",
  "fl", "ft", "fw", "gal", "gbp", "gc", "gci", "gcm", "gcs", "gdr", "gerr", "ghy",
  "gi", "gjb", "gl", "gm", "gmo", "gp", "gps", "gpv", "group", "gsn", "gsv", "gu",
  "gv", "h", "history", "icm", "iex", "ihy", "ii", "ipal", "ipcsv", "ipmo", "irm",
  "iwr", "kill", "ls", "man", "md", "measure", "mi", "mount", "move", "mp", "mv",
  "nal", "ndr", "ni", "nmo", "nsn", "nv", "ogv", "oh", "popd", "ps", "pushd", "pwd",
  "r", "rbp", "rcjb", "rcsn", "rd", "rdr", "ren", "ri", "rjb", "rm", "rmdir", "rmo",
  "rni", "rnp", "rp", "rsn", "rv", "rvpa", "sajb", "sal", "saps", "sasv", "sbp",
  "select", "set", "shcm", "si", "sl", "sleep", "sls", "sort", "sp", "spjb", "spps",
  "spsv", "start", "sv", "tee", "type", "where", "wjb", "write",
  // Standard PowerShell & Windows module non-Verb-Noun functions
  "afterall", "aftereach", "beforeall", "beforeeach", "cd..", "cd\\", "cd~",
  "configuration", "context", "describe", "help", "inmodulescope", "it", "mkdir",
  "mock", "oss", "pause", "prompt", "psconsolehostreadline", "safegetcommand",
  "setup", "should", "tabexpansion2",
]);

// PowerShell approved verbs (Get-Verb). Bare `<verb>-<noun>` names defer to pwsh
// so cmdlets and auto-loaded module functions are never bypassed.
const PS_APPROVED_VERBS = new Set([
  "add", "approve", "assert", "backup", "block", "build", "checkpoint", "clear",
  "close", "compare", "complete", "compress", "confirm", "connect", "convert",
  "convertfrom", "convertto", "copy", "debug", "deny", "deploy", "disable",
  "disconnect", "dismount", "edit", "enable", "enter", "exit", "expand", "export",
  "find", "format", "get", "grant", "group", "hide", "import", "initialize",
  "install", "invoke", "join", "limit", "lock", "measure", "merge", "mount",
  "move", "new", "open", "optimize", "out", "ping", "pop", "protect", "publish",
  "push", "read", "receive", "redo", "register", "remove", "rename", "repair",
  "request", "reset", "resize", "resolve", "restart", "restore", "resume",
  "revoke", "save", "search", "select", "send", "set", "show", "skip", "split",
  "start", "step", "stop", "submit", "suspend", "switch", "sync", "test", "trace",
  "unblock", "undo", "uninstall", "unprotect", "unpublish", "unregister", "update",
  "use", "wait", "watch", "write",
]);

// Executables that PowerShell 7.3+ (`PSNativeCommandArgumentPassing = Windows`)
// quotes with legacy rules instead of standard Win32 CommandLineToArgvW rules.
const PS_LEGACY_QUOTING_STEMS = new Set([
  "cmd", "cscript", "wscript", "find", "sqlcmd", "msiexec",
]);

const WIN_BLOCKED_ENV_NAMES = new Set([
  "path", "pathext", "systemroot", "comspec", "windir", "home", "userprofile",
  "psmodulepath", "tmp", "temp", "appdata", "localappdata",
]);

const BASH_BUILTINS = new Set([
  ":", ".", "[", "[[", "alias", "bg", "bind", "break", "builtin", "caller", "case",
  "cd", "command", "compgen", "complete", "compopt", "continue", "coproc",
  "declare", "dirs", "disown", "do", "done", "echo", "elif", "else", "enable",
  "esac", "eval", "exec", "exit", "export", "false", "fc", "fg", "fi", "for",
  "function", "getopts", "hash", "help", "history", "if", "in", "jobs", "kill",
  "let", "local", "logout", "mapfile", "popd", "printf", "pushd", "pwd", "read",
  "readarray", "readonly", "return", "select", "set", "shift", "shopt", "source",
  "suspend", "test", "then", "time", "times", "trap", "true", "type", "typeset",
  "ulimit", "umask", "unalias", "unset", "until", "wait", "while",
]);

// Bash read-only, dynamic, integer, array, and command-resolution variables.
const UNIX_BLOCKED_ENV_NAMES = new Set([
  "UID", "EUID", "PPID", "GROUPS", "OPTIND", "OPTARG", "RANDOM", "SRANDOM",
  "SECONDS", "LINENO", "EPOCHSECONDS", "EPOCHREALTIME", "DIRSTACK", "FUNCNAME",
  "PIPESTATUS", "HISTCMD", "HISTFILESIZE", "HISTSIZE", "HISTCONTROL",
  "HISTIGNORE", "HISTTIMEFORMAT", "MAILCHECK", "TMOUT", "LINES", "COLUMNS",
  "COMPREPLY", "MAPFILE", "COPROC", "BASHPID", "BASHOPTS", "SHELLOPTS",
  "BASH_VERSINFO", "PATH", "BASH_ENV", "CDPATH", "EXECIGNORE", "IFS", "ENV",
  "HOME", "PWD", "OLDPWD", "SHLVL", "GLOBIGNORE", "FIGNORE", "HISTFILE",
  "TMPDIR", "POSIXLY_CORRECT", "PROMPT_COMMAND", "HOSTFILE", "INPUTRC",
  "TIMEFORMAT", "IGNOREEOF", "FUNCNEST", "CHILD_MAX", "_",
]);

type LexToken =
  | { kind: "op"; value: ";" | "&&" | "\n" | "&" }
  | { kind: "stderr_null" }
  | { kind: "word"; raw: string; startsQuoted: boolean; hasQuote: boolean };

function lexDirect(source: string, win: boolean): LexToken[] | null {
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(source)) return null;
  if (win && /[\u2013-\u2015\u2018-\u201F]/.test(source)) return null;

  const tokens: LexToken[] = [];
  let start = -1;
  let quote = "";
  let startsQuoted = false;
  let hasQuote = false;
  let closedLeadingQuote = false;

  const flush = (end: number) => {
    if (start >= 0) {
      tokens.push({ kind: "word", raw: source.slice(start, end), startsQuoted, hasQuote });
      start = -1;
      startsQuoted = false;
      hasQuote = false;
      closedLeadingQuote = false;
    }
  };

  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (quote) {
      if (c === quote) {
        if (win && source[i + 1] === quote) {
          i++;
        } else {
          quote = "";
          if (startsQuoted) closedLeadingQuote = true;
        }
      } else if (quote === '"') {
        if (win) {
          if (c === "$" || c === TICK) return null;
        } else {
          if (c === "\\") {
            if (i + 1 >= source.length || source[i + 1] === "\n") return null;
            i++;
          } else if (c === "$" || c === TICK) {
            return null;
          }
        }
      }
      continue;
    }

    // PowerShell splits unquoted Unicode whitespace (such as U+00A0 NBSP or U+3000) as separators;
    // fail closed rather than gluing tokens together.
    if (win && c !== " " && c !== "\t" && c !== "\r" && c !== "\n" && /[\s\u0085\uFEFF]/.test(c)) {
      return null;
    }

    // PowerShell splits tokens that begin with a quote and continue after closing it (`"a"b` -> `a`, `b`).
    if (win && closedLeadingQuote && !/[\s;&\r\n]/.test(c)) return null;

    if (c === "'" || c === '"') {
      if (start < 0) {
        start = i;
        startsQuoted = true;
      }
      hasQuote = true;
      quote = c;
      continue;
    }

    if (c === "\r" || c === "\n") {
      flush(i);
      if (c === "\r" && source[i + 1] === "\n") i++;
      tokens.push({ kind: "op", value: "\n" });
      continue;
    }

    if (c === " " || c === "\t") {
      flush(i);
      continue;
    }

    // Standalone stderr discard: `2>$null` (Windows) or `2>/dev/null` (Unix).
    if (start < 0 && c === "2") {
      const pattern = win ? /^2>[ \t]*\$null(?=$|[ \t;&\r\n])/i : /^2>[ \t]*\/dev\/null(?=$|[ \t;&\r\n])/;
      const match = pattern.exec(source.slice(i));
      if (match) {
        tokens.push({ kind: "stderr_null" });
        i += match[0].length - 1;
        continue;
      }
    }

    if (win) {
      if ("<>|#(){}".includes(c)) return null;
      if (c === TICK) return null;
      if (c === ";") {
        flush(i);
        tokens.push({ kind: "op", value: ";" });
        continue;
      }
      if (c === "&") {
        if (source[i + 1] === "&") {
          flush(i);
          tokens.push({ kind: "op", value: "&&" });
          i++;
          continue;
        }
        // Only allow standalone call operator `& <target>` followed by horizontal ASCII space.
        if (start < 0 && (source[i + 1] === " " || source[i + 1] === "\t")) {
          tokens.push({ kind: "op", value: "&" });
          continue;
        }
        return null;
      }
      if (start < 0) start = i;
      continue;
    }

    // Unix (Bash)
    if (c === "\\") {
      if (i + 1 >= source.length || source[i + 1] === "\n" || source[i + 1] === "\r") return null;
      if (start < 0) start = i;
      i++;
      continue;
    }
    if ("<>|#(){}*?[`".includes(c)) {
      // Allow literal `$?` token on Unix strictly so trailing `; exit $?` can be recognized;
      // decodeUnixWord still rejects `$` everywhere in command names, args, and env values.
      if (
        c === "?" &&
        start >= 0 &&
        i === start + 1 &&
        source[start] === "$" &&
        (i + 1 === source.length || /[ \t;&\r\n]/.test(source[i + 1]))
      ) {
        continue;
      }
      return null;
    }
    if (c === ";") {
      flush(i);
      tokens.push({ kind: "op", value: ";" });
      continue;
    }
    if (c === "&") {
      if (source[i + 1] === "&") {
        flush(i);
        tokens.push({ kind: "op", value: "&&" });
        i++;
        continue;
      }
      return null;
    }
    if (start < 0) start = i;
  }

  if (quote) return null;
  flush(source.length);
  return tokens;
}

function decodePsWord(token: Extract<LexToken, { kind: "word" }>): string | null {
  const { raw, startsQuoted } = token;
  if (!startsQuoted) {
    if (raw === "--%") return null;
    if (raw.startsWith(",") || raw.startsWith("@")) return null;
    if (/^~(?:$|[\\/])/.test(raw)) return null;
  }
  let out = "";
  let quote = "";
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quote) {
      if (c === quote) {
        if (raw[i + 1] === quote) {
          out += c;
          i++;
        } else {
          quote = "";
        }
      } else {
        if (quote === '"' && (c === "$" || c === TICK)) return null;
        out += c;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === "$" || c === TICK) return null;
    out += c;
  }
  if (quote || out.includes("\0")) return null;
  return out;
}

function decodeUnixWord(token: Extract<LexToken, { kind: "word" }>): string | null {
  const { raw } = token;
  let out = "";
  let quote = "";
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quote === "'") {
      if (c === "'") quote = "";
      else out += c;
      continue;
    }
    if (quote === '"') {
      if (c === '"') {
        quote = "";
      } else if (c === "\\") {
        const next = raw[i + 1];
        if (next === undefined || next === "\n") return null;
        if (next === '"' || next === "\\" || next === "$" || next === TICK) {
          out += next;
          i++;
        } else {
          out += "\\";
        }
      } else if (c === "$" || c === TICK) {
        return null;
      } else {
        out += c;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === "\\") {
      const next = raw[i + 1];
      if (next === undefined || next === "\n" || next === "\r") return null;
      out += next;
      i++;
      continue;
    }
    if (c === "$" || c === TICK) return null;
    // Reject unquoted tilde expansion at start of token or right after `=` / `:`.
    if (c === "~" && (i === 0 || raw[i - 1] === "=" || raw[i - 1] === ":")) return null;
    out += c;
  }
  if (quote || out.includes("\0")) return null;
  return out;
}

function isSafeEnvKey(name: string, win: boolean): boolean {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return false;
  if (win) {
    const low = name.toLowerCase();
    return !WIN_BLOCKED_ENV_NAMES.has(low) && !low.startsWith("pi_prime_");
  }
  return (
    !UNIX_BLOCKED_ENV_NAMES.has(name) &&
    !name.startsWith("BASH_") &&
    !name.startsWith("COMP_") &&
    !name.startsWith("READLINE_") &&
    !name.startsWith("LD_") &&
    !name.startsWith("DYLD_") &&
    !name.startsWith("PI_PRIME_")
  );
}

function setEnv(env: Record<string, string | null>, key: string, value: string | null, win: boolean): void {
  if (win) {
    const low = key.toLowerCase();
    for (const existing of Object.keys(env)) {
      if (existing.toLowerCase() === low && existing !== key) delete env[existing];
    }
  }
  env[key] = value;
}

function parsePsEnvStatement(
  stmt: LexToken[],
  env: Record<string, string | null>,
): boolean {
  if (stmt.some((t) => t.kind !== "word")) return false;
  const words = stmt as Extract<LexToken, { kind: "word" }>[];
  if (words.length === 0 || words.length > 3) return false;
  const first = words[0];
  if (first.startsQuoted) return false;

  let name: string;
  let valRaw: string;
  let valStartsQuoted: boolean;
  let valHasQuote: boolean;

  if (words.length === 1) {
    const m = /^\$env:([A-Za-z_][A-Za-z0-9_]*)=([\s\S]+)$/i.exec(first.raw);
    if (!m) return false;
    name = m[1];
    valRaw = m[2];
    valStartsQuoted = valRaw.startsWith("'") || valRaw.startsWith('"');
    valHasQuote = valRaw.includes("'") || valRaw.includes('"');
  } else if (words.length === 2) {
    const mLeft = /^\$env:([A-Za-z_][A-Za-z0-9_]*)=$/i.exec(first.raw);
    const mRight = /^\$env:([A-Za-z_][A-Za-z0-9_]*)$/i.exec(first.raw);
    if (mLeft) {
      name = mLeft[1];
      valRaw = words[1].raw;
      valStartsQuoted = words[1].startsQuoted;
      valHasQuote = words[1].hasQuote;
    } else if (mRight && !words[1].startsQuoted && words[1].raw.startsWith("=") && words[1].raw.length > 1) {
      name = mRight[1];
      valRaw = words[1].raw.slice(1);
      valStartsQuoted = valRaw.startsWith("'") || valRaw.startsWith('"');
      valHasQuote = valRaw.includes("'") || valRaw.includes('"');
    } else {
      return false;
    }
  } else {
    const m = /^\$env:([A-Za-z_][A-Za-z0-9_]*)$/i.exec(first.raw);
    if (!m || words[1].hasQuote || words[1].raw !== "=") return false;
    name = m[1];
    valRaw = words[2].raw;
    valStartsQuoted = words[2].startsQuoted;
    valHasQuote = words[2].hasQuote;
  }

  if (!isSafeEnvKey(name, true)) return false;
  if (!valHasQuote && /^\$null$/i.test(valRaw)) {
    setEnv(env, name, null, true);
    return true;
  }
  // Only canonical non-overflowing decimal integers preserve exact spelling after PowerShell
  // evaluates them as numbers and converts back to string (rejects leading zeros like `007`).
  if (!valHasQuote && /^(?:0|[1-9]\d{0,8})$/.test(valRaw)) {
    setEnv(env, name, valRaw, true);
    return true;
  }
  if (!valStartsQuoted) return false;
  // Require a single complete quoted literal (`'...'` or `"..."`), never `'a'b`.
  const quote = valRaw[0];
  let closedAt = -1;
  for (let i = 1; i < valRaw.length; i++) {
    if (valRaw[i] === quote) {
      if (valRaw[i + 1] === quote) i++;
      else {
        closedAt = i;
        break;
      }
    }
  }
  if (closedAt !== valRaw.length - 1) return false;
  const decoded = decodePsWord({ kind: "word", raw: valRaw, startsQuoted: true, hasQuote: true });
  if (decoded === null) return false;
  setEnv(env, name, decoded, true);
  return true;
}

// Reject `..` appearing after any non-`..` segment (e.g. `file/..`, `missing/..`, `a/b/../c`)
// so lexical path resolution never folds away a non-directory or missing intermediate component.
function hasMidPathParentTraversal(target: string, win: boolean): boolean {
  const segs = target.split(win ? /[\\/]/ : /\//);
  let sawNonParent = false;
  for (const seg of segs) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (sawNonParent) return true;
    } else {
      sawNonParent = true;
    }
  }
  return false;
}

function parseCdStatement(
  stmt: LexToken[],
  cwd: string,
  platform: Platform,
  processEnv: NodeJS.ProcessEnv,
): string | null {
  const win = platform === "win32";
  if (stmt.some((t) => t.kind !== "word")) return null;
  const words = stmt as Extract<LexToken, { kind: "word" }>[];
  if (words.length < 2 || words.length > 3) return null;
  if (words[0].hasQuote) return null;

  let literalPath = false;
  let targetToken: Extract<LexToken, { kind: "word" }>;

  if (win) {
    const cmd = words[0].raw.toLowerCase();
    if (!["cd", "sl", "set-location", "push-location"].includes(cmd)) return null;
    if (words.length === 3) {
      if (words[1].hasQuote) return null;
      const flag = words[1].raw.toLowerCase();
      if (flag === "-literalpath") literalPath = true;
      else if (flag !== "-path") return null;
      targetToken = words[2];
    } else {
      targetToken = words[1];
    }
  } else {
    if (words[0].raw !== "cd") return null;
    if (processEnv.CDPATH) return null;
    if (words.length === 3) {
      if (words[1].hasQuote || words[1].raw !== "--") return null;
      targetToken = words[2];
    } else {
      targetToken = words[1];
    }
  }

  const target = win ? decodePsWord(targetToken) : decodeUnixWord(targetToken);
  if (!target) return null;
  if (!literalPath && (target.startsWith("-") || target.startsWith("+"))) return null;
  if (!literalPath && /[*?[]/.test(target)) return null;
  if (/^~(?:$|[\\/])/.test(target)) return null;
  if (hasMidPathParentTraversal(target, win)) return null;
  if (win) {
    // Reject drive-relative (`C:foo`), PowerShell provider (`HKLM:\`, `FileSystem::`), and verbatim (`\\?\`) paths.
    if (/^[A-Za-z]:(?![\\/])/.test(target) || /^[A-Za-z]{2,}:/.test(target) || /^\\\\[.?]\\/.test(target)) {
      return null;
    }
  }
  return paths(platform).resolve(cwd, target);
}

function parseUnixExportStatement(stmt: LexToken[], env: Record<string, string | null>): boolean {
  if (stmt.length < 2 || stmt.some((t) => t.kind !== "word")) return false;
  const words = stmt as Extract<LexToken, { kind: "word" }>[];
  if (words[0].hasQuote || words[0].raw !== "export") return false;
  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    if (w.startsQuoted) return false;
    const eq = w.raw.indexOf("=");
    if (eq <= 0) return false;
    const name = w.raw.slice(0, eq);
    if (!isSafeEnvKey(name, false)) return false;
    const valueRaw = w.raw.slice(eq + 1);
    const decoded = decodeUnixWord({
      kind: "word",
      raw: valueRaw,
      startsQuoted: valueRaw.startsWith("'") || valueRaw.startsWith('"'),
      hasQuote: valueRaw.includes("'") || valueRaw.includes('"'),
    });
    if (decoded === null) return false;
    setEnv(env, name, decoded, false);
  }
  return true;
}

function hasPathSep(program: string, win: boolean): boolean {
  return win ? program.includes("/") || program.includes("\\") : program.includes("/");
}

function windowsStem(program: string): string {
  const base = program.replace(/^.*[\\/]/, "").toLowerCase();
  return base.replace(/\.(?:exe|com)$/, "");
}

function isPsReservedOrCmdlet(program: string): boolean {
  const low = program.toLowerCase();
  if (PS_RESERVED_COMMANDS.has(low)) return true;
  if (/^[a-z]:$/.test(low)) return true;
  const dash = low.indexOf("-");
  if (dash > 0 && dash < low.length - 1 && PS_APPROVED_VERBS.has(low.slice(0, dash))) {
    return true;
  }
  return false;
}

export function planDirectExec(
  cmd: string,
  cwd: string,
  platform: Platform = process.platform,
  processEnv: NodeJS.ProcessEnv = process.env,
): DirectExecPlan | null {
  const win = platform === "win32";
  if (!win && processEnv.EXECIGNORE) return null;
  if (cmd.length > (win ? WIN_SCRIPT_THRESHOLD : UNIX_SCRIPT_THRESHOLD)) return null;
  // Strip ONLY ASCII whitespace so leading/trailing Unicode chars (e.g. U+FEFF, U+00A0)
  // reach lexDirect intact instead of being silently dropped by String.prototype.trim().
  const trimmed = cmd.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
  if (!trimmed) return null;

  const lexed = lexDirect(trimmed, win);
  if (!lexed || lexed.length === 0) return null;
  let tokens = lexed;

  const stripLeadingNewlines = () => {
    while (tokens.length > 0) {
      const head = tokens[0];
      if (head.kind === "op" && head.value === "\n") tokens.shift();
      else break;
    }
  };
  const stripTrailingNewlines = () => {
    while (tokens.length > 0) {
      const tail = tokens[tokens.length - 1];
      if (tail.kind === "op" && tail.value === "\n") tokens.pop();
      else break;
    }
  };

  stripLeadingNewlines();
  stripTrailingNewlines();

  let currentCwd = cwd;
  let previousCwd: string | undefined;
  let prevSep: ";" | "&&" | "\n" | null = null;
  const locations: string[] = [];
  // Use a null-prototype dictionary so env keys like `__proto__` become own data properties.
  const env: Record<string, string | null> = Object.create(null);

  // Strip leading transparent `cd` and env-assignment statements.
  while (true) {
    const split = tokens.findIndex((t) => t.kind === "op" && (t.value === ";" || t.value === "&&" || t.value === "\n"));
    if (split < 0) break;
    const sep = tokens[split];
    const sepVal = sep.kind === "op" && sep.value !== "&" ? sep.value : null;
    const prefix = tokens.slice(0, split);
    if (prefix.length === 0) return null;

    const nextCwd = parseCdStatement(prefix, currentCwd, platform, processEnv);
    if (nextCwd !== null) {
      previousCwd = currentCwd;
      currentCwd = nextCwd;
      locations.push(nextCwd);
      prevSep = sepVal;
      tokens = tokens.slice(split + 1);
      stripLeadingNewlines();
      continue;
    }
    // PowerShell parses `&&` tighter than `=` on BOTH sides (`cd a && $env:X='1'; cmd` is a
    // ParserError and `$env:X='1' && cmd` puts `cmd` in the RHS); require `;` or newline on both sides.
    if (win && prevSep !== "&&" && sepVal !== "&&" && parsePsEnvStatement(prefix, env)) {
      prevSep = sepVal;
      tokens = tokens.slice(split + 1);
      stripLeadingNewlines();
      continue;
    }
    if (!win && parseUnixExportStatement(prefix, env)) {
      prevSep = sepVal;
      tokens = tokens.slice(split + 1);
      stripLeadingNewlines();
      continue;
    }
    break;
  }

  // Strip optional trailing `; exit $LASTEXITCODE` (Windows) or `; exit $?` (Unix).
  let normalizeExitCode = win;
  if (tokens.length >= 3) {
    const sep = tokens.at(-3)!;
    const exitTok = tokens.at(-2)!;
    const codeTok = tokens.at(-1)!;
    if (
      sep.kind === "op" &&
      (sep.value === ";" || sep.value === "\n") &&
      exitTok.kind === "word" &&
      !exitTok.hasQuote &&
      codeTok.kind === "word" &&
      !codeTok.hasQuote &&
      (win
        ? /^exit$/i.test(exitTok.raw) && /^\$LASTEXITCODE$/i.test(codeTok.raw)
        : exitTok.raw === "exit" && codeTok.raw === "$?")
    ) {
      tokens.splice(-3);
      stripTrailingNewlines();
      if (win) normalizeExitCode = false;
    }
  }

  if (tokens.length === 0) return null;

  // Reject any remaining statement separators (`;`, `&&`, `\n`).
  if (tokens.some((t) => t.kind === "op" && t.value !== "&")) return null;

  // Handle optional leading `&` call operator on Windows BEFORE extracting redirections,
  // so `2>$null cmd` and `& 2>$null cmd` both fail closed (invalid in PowerShell).
  let hasCallOp = false;
  let bodyTokens = tokens;
  if (bodyTokens[0].kind === "op" && bodyTokens[0].value === "&") {
    if (!win) return null;
    hasCallOp = true;
    bodyTokens = bodyTokens.slice(1);
  }
  if (bodyTokens.length === 0) return null;
  if (win && bodyTokens[0].kind !== "word") return null;

  // Extract standalone `2>$null` / `2>/dev/null` tokens.
  let discardStderr = false;
  const cmdTokens: LexToken[] = [];
  for (let i = 0; i < bodyTokens.length; i++) {
    const tok = bodyTokens[i];
    if (tok.kind === "stderr_null") {
      // PowerShell rejects duplicate redirections of the same stream at parse time.
      if (win && discardStderr) return null;
      discardStderr = true;
      continue;
    }
    cmdTokens.push(tok);
  }
  if (cmdTokens.length === 0 || cmdTokens.some((t) => t.kind !== "word")) return null;
  let words = cmdTokens as Extract<LexToken, { kind: "word" }>[];

  // Handle leading inline `NAME=VALUE` assignments on Unix (`RUST_BACKTRACE=1 cargo test`).
  if (!win) {
    let idx = 0;
    while (idx < words.length) {
      const w = words[idx];
      if (w.startsQuoted) break;
      const eq = w.raw.indexOf("=");
      if (eq <= 0) break;
      const name = w.raw.slice(0, eq);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) break;
      if (!isSafeEnvKey(name, false)) return null;
      const valueRaw = w.raw.slice(eq + 1);
      const decoded = decodeUnixWord({
        kind: "word",
        raw: valueRaw,
        startsQuoted: valueRaw.startsWith("'") || valueRaw.startsWith('"'),
        hasQuote: valueRaw.includes("'") || valueRaw.includes('"'),
      });
      if (decoded === null) return null;
      setEnv(env, name, decoded, false);
      idx++;
    }
    words = words.slice(idx);
    if (words.length === 0) return null;
  }

  const progToken = words[0];
  if (win && progToken.startsQuoted && !hasCallOp) {
    // In PowerShell, `"git"` without `&` evaluates to a string literal rather than invoking `git`.
    return null;
  }
  if (!win && !progToken.hasQuote && progToken.raw === "!") {
    // Bash pipeline negation (`! cmd`).
    return null;
  }

  const program = win ? decodePsWord(progToken) : decodeUnixWord(progToken);
  if (!program) return null;

  if (win) {
    if (program.startsWith("-") || /^~(?:$|[\\/])/.test(program) || /[*?[]/.test(program)) return null;
    if (
      program === "." ||
      program === ".." ||
      program.endsWith(".") ||
      program.endsWith(" ") ||
      program.endsWith("/") ||
      program.endsWith("\\")
    ) {
      return null;
    }
    if (/^[A-Za-z]:(?![\\/])/.test(program) || /^[A-Za-z]{2,}:/.test(program) || /^\\\\[.?]\\/.test(program)) {
      return null;
    }
    if (!hasPathSep(program, true) && isPsReservedOrCmdlet(program)) return null;
    if (PS_LEGACY_QUOTING_STEMS.has(windowsStem(program))) return null;
  } else {
    if (!hasPathSep(program, false)) {
      if (BASH_BUILTINS.has(program)) return null;
      if (processEnv[`BASH_FUNC_${program}%%`] !== undefined) return null;
    }
  }

  const args: string[] = [];
  for (let i = 1; i < words.length; i++) {
    const decoded = win ? decodePsWord(words[i]) : decodeUnixWord(words[i]);
    if (decoded === null) return null;
    args.push(decoded);
  }

  const hasEnv = Object.keys(env).length > 0;
  return {
    program,
    args,
    cwd: currentCwd,
    ...(!win && previousCwd !== undefined ? { oldpwd: previousCwd } : {}),
    locations,
    ...(hasEnv ? { env } : {}),
    ...(discardStderr ? { discard_stderr: true } : {}),
    ...(normalizeExitCode ? { normalize_exit_code: true } : {}),
  };
}
