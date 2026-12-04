import { spawn } from "node:child_process";
import { readlink } from "node:fs/promises";
import { EOL } from "node:os";
import { basename, isAbsolute, relative, sep } from "node:path";
import type { MeasureStats, ShellCulture, ShellGrepRow } from "./fs-types.ts";
import type { Column, Stage } from "./shell-stages.ts";
import { supported } from "./shell-lexer.ts";

export type DirInfoValue = { kind: "dirinfo"; path: string };
export type Value = string | number | boolean | Date | DirInfoValue | null;
export function isDirInfo(v: Value | undefined): v is DirInfoValue {
  return typeof v === "object" && v !== null && !(v instanceof Date) && v.kind === "dirinfo";
}
type ObjectRow = { kind: "object"; props: Record<string, Value>; doubles?: string[] };
export type Row =
  | { kind: "text"; value: string | number | boolean; double?: boolean }
  | {
      kind: "entry";
      path: string;
      name: string;
      dir: boolean;
      length: number;
      mtime: number;
      extension: string;
      parent: string;
      attributes?: number;
      link?: boolean;
      linkTarget?: string;
    }
  | ObjectRow
  | { kind: "measure"; stats: MeasureStats; fields: string[]; property?: string; line?: boolean }
  | { kind: "group"; name: string; count: number; value?: Value }
  | {
      kind: "match";
      path: string;
      pattern: string;
      ignoreCase: boolean;
      row: ShellGrepRow;
      before?: string[];
      after?: string[];
      displayBefore?: string[];
      displayAfter?: string[];
    };
export const scalar = (value: string | number | boolean): Row => ({ kind: "text", value });

export function entryMode(
  r: Pick<Extract<Row, { kind: "entry" }>, "dir" | "link" | "attributes">,
): string | undefined {
  if (r.attributes === undefined) return undefined;
  const attr = r.attributes;
  return (
    (r.link || attr & 1024 ? "l" : r.dir ? "d" : "-") +
    (attr & 32 ? "a" : "-") +
    (attr & 1 ? "r" : "-") +
    (attr & 2 ? "h" : "-") +
    (attr & 4 ? "s" : "-")
  );
}

function measureProps(row: Extract<Row, { kind: "measure" }>): Record<string, Value> {
  const property = row.property ?? null;
  if (row.line) return { Lines: row.stats.count, Words: null, Characters: null, Property: property };
  return {
    Count: row.stats.count,
    Average: row.fields.includes("Average") ? row.stats.avg : null,
    Sum: row.fields.includes("Sum") ? row.stats.sum : null,
    Maximum: row.fields.includes("Maximum") ? row.stats.max : null,
    Minimum: row.fields.includes("Minimum") ? row.stats.min : null,
    StandardDeviation: null,
    Property: property,
  };
}

export function field(row: Row, key: string): Value | undefined {
  switch (row.kind) {
    case "entry":
      switch (key) {
        case "Name":
          return row.name;
        case "FullName":
          return row.path;
        case "Length":
          return row.dir ? null : row.length;
        case "DirectoryName":
          return row.dir ? null : row.parent || null;
        case "Directory":
          return row.dir ? null : row.parent ? { kind: "dirinfo", path: row.parent } : null;
        case "Parent":
          return row.dir
            ? row.parent && row.parent !== row.path
              ? { kind: "dirinfo", path: row.parent }
              : null
            : null;
        case "Extension":
          return row.extension;
        case "BaseName":
          return row.dir ? row.name : row.extension ? row.name.slice(0, -row.extension.length) : row.name;
        case "PSIsContainer":
          return row.dir;
        case "LastWriteTime":
          return new Date(row.mtime);
      }
      break;
    case "text":
      if (key === "Length" && typeof row.value === "string") return row.value.length;
      break;
    case "match":
      switch (key) {
        case "Path":
          return row.path;
        case "Filename":
          return basename(row.path);
        case "Line":
          return row.row.text;
        case "LineNumber":
          return row.row.line_number;
        case "Pattern":
          return row.pattern;
      }
      break;
    case "group":
      return key === "Name" ? row.name : key === "Count" ? row.count : undefined;
    case "object":
      if (Object.hasOwn(row.props, key)) return row.props[key];
      key = Object.keys(row.props).find((k) => k.toLowerCase() === key.toLowerCase()) ?? key;
      return Object.hasOwn(row.props, key) ? row.props[key] : undefined;
    case "measure":
      return measureProps(row)[key];
  }
}

export function doubleField(row: Row, key: string): boolean {
  if (row.kind === "object") return !!row.doubles?.some((k) => k.toLowerCase() === key.toLowerCase());
  return row.kind === "measure" && row.fields.includes(key);
}

// Math.Round(double, digits, ToEven) scales the binary double before testing the midpoint.
function roundEven(n: number, digits: number): number {
  if (Math.abs(n) >= 1e16) return n;
  const scale = 10 ** digits;
  const scaled = Math.abs(n) * scale;
  const lower = Math.floor(scaled);
  const rounded = scaled - lower === 0.5 ? lower + (lower % 2) : Math.round(scaled);
  return (Math.sign(n) * rounded) / scale;
}

export function project(row: Row, columns: Column[], measuredLength?: number | null): ObjectRow | undefined {
  const object: ObjectRow = { kind: "object", props: Object.create(null) };
  for (const c of columns) {
    const fromSum = measuredLength !== undefined && c.field === "Length";
    let value = fromSum ? measuredLength : field(row, c.field);
    if (value === undefined || Object.hasOwn(object.props, c.name)) return undefined;
    let double = fromSum ? value !== null : doubleField(row, c.field);
    if (c.divisor !== undefined) {
      // A directory has no Length property, but PowerShell's scalar .Length accessor returns 1.
      if (!fromSum && row.kind === "entry" && row.dir) value = 1;
      if (value !== null && typeof value !== "number") return undefined;
      if (c.divisor !== null) {
        value = (value ?? 0) / c.divisor;
        double ||= !Number.isInteger(value);
      }
      if (c.digits !== undefined) {
        value = roundEven(value ?? 0, c.digits);
        double = true;
      }
    }
    object.props[c.name] = value;
    if (double && typeof value === "number") (object.doubles ??= []).push(c.name);
  }
  return object;
}

// PowerShell's DisplayCells measures UTF-16 code units, including each half of a surrogate pair.
const wideCell =
  /[\u1100-\u115f\u2329\u232a\u2e80-\u303e\u3040-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/;
function cells(s: string): number {
  let width = s.length;
  if (wideCell.test(s)) for (let i = 0; i < s.length; i++) if (wideCell.test(s[i])) width++;
  return width;
}

function fit(s: string, width: number, fromEnd = false): string {
  let n = 0;
  for (; n < s.length; n++) {
    width -= wideCell.test(s[fromEnd ? s.length - 1 - n : n]) ? 2 : 1;
    if (width < 0) break;
  }
  return fromEnd ? s.slice(s.length - n) : s.slice(0, n);
}

const wordWrap = /^(en|fr|de|it|pt|es)(-|$)/i.test(new Intl.DateTimeFormat().resolvedOptions().locale);
function wrap(s: string, width: number): string[] {
  if (cells(s) <= width) return [s];
  const parts: string[] = [];
  let line = "",
    used = 0;
  // In these cultures spaces and tabs travel with the preceding word. Longer words
  // (including paths), and all text in East Asian locales, break at display cells.
  const words = wordWrap
    ? s.match(/[^\t \u00ad\u00a0\u2011]*[\t \u00ad\u00a0\u2011]|[^\t \u00ad\u00a0\u2011]+$/g)!
    : [s];
  for (let word of words) {
    if (wordWrap && /[\u00ad\u00a0\u2011]$/.test(word)) {
      const hyphen = word.endsWith("\u00ad") && used + cells(word) === width;
      word = word.slice(0, -1) + (hyphen ? "-" : "");
    }
    const size = cells(word);
    if (size <= width) {
      if (used + size > width) {
        parts.push(line);
        line = "";
        used = 0;
      }
      line += word;
      used += size;
    } else {
      for (let i = 0; i < word.length; i++) {
        const ch = width === 1 && wideCell.test(word[i]) ? "?" : word[i];
        const n = wideCell.test(ch) ? 2 : 1;
        if (used + n > width) {
          parts.push(line);
          line = "";
          used = 0;
        }
        line += ch;
        used += n;
      }
    }
  }
  parts.push(line);
  return parts;
}

// Round the exact binary value to decimal digits. JS toFixed/toPrecision choose the
// larger magnitude at a tie, and rounding a scaled double first can create a false tie.
const bits = new DataView(new ArrayBuffer(8));
function decimalInteger(n: number, places: number): bigint {
  bits.setFloat64(0, n);
  const raw = bits.getBigUint64(0);
  const exponent = Number(raw >> 52n);
  const mantissa = (raw & 0xfffffffffffffn) + (exponent ? 1n << 52n : 0n);
  const shift = Math.max(1, exponent) - 1075;
  const numerator = (mantissa << BigInt(Math.max(0, shift))) * 10n ** BigInt(Math.max(0, places));
  const denominator = (1n << BigInt(Math.max(0, -shift))) * 10n ** BigInt(Math.max(0, -places));
  const whole = numerator / denominator;
  const twiceRemainder = (numerator % denominator) * 2n;
  return (
    whole + BigInt(twiceRemainder > denominator || (twiceRemainder === denominator && whole % 2n === 1n))
  );
}

const decimalSeparator =
  new Intl.NumberFormat().formatToParts(1.1).find((p) => p.type === "decimal")?.value ?? ".";
// Tables use the culture's fixed-point precision. Lists and scalar output use G15.
function numberText(n: number, fixed: boolean, culture?: ShellCulture): string {
  const point = culture?.decimalSeparator ?? decimalSeparator;
  const sign = n < 0 || Object.is(n, -0) ? "-" : "";
  const abs = Math.abs(n);
  if (fixed) {
    const places = culture?.decimalDigits ?? (process.platform === "win32" ? 2 : 3);
    const digits = decimalInteger(abs, places)
      .toString()
      .padStart(places + 1, "0");
    return sign + (places ? digits.slice(0, -places) + point + digits.slice(-places) : digits);
  }
  if (Number.isInteger(abs) && abs < 1e15) return sign + abs;
  const exponent = Number(abs.toExponential(14).split("e")[1]);
  const digits = decimalInteger(abs, 14 - exponent)
    .toString()
    .replace(/0+$/, "");
  if (exponent < -4 || exponent >= 15) {
    const fraction = digits.length > 1 ? point + digits.slice(1) : "";
    return (
      sign +
      digits[0] +
      fraction +
      "E" +
      (exponent < 0 ? "-" : "+") +
      String(Math.abs(exponent)).padStart(2, "0")
    );
  }
  if (exponent < 0) return sign + "0" + point + "0".repeat(-1 - exponent) + digits;
  const whole = digits.slice(0, exponent + 1).padEnd(exponent + 1, "0");
  const fraction = digits.slice(exponent + 1);
  return sign + whole + (fraction ? point + fraction : "");
}

export function formatDateTimePattern(
  d: Date,
  format: string,
  culture: ShellCulture,
): string | undefined {
  let out = "";
  for (let i = 0; i < format.length; ) {
    const c = format[i];
    if (c === "'" || c === '"') {
      const q = c;
      i++;
      let closed = false;
      while (i < format.length) {
        if (format[i] === q) {
          i++;
          closed = true;
          break;
        }
        out += format[i++];
      }
      if (!closed) return undefined;
      continue;
    }
    if (c === "\\") {
      if (i + 1 >= format.length) return undefined;
      out += format[i + 1];
      i += 2;
      continue;
    }
    if (c === "%") return undefined;
    if ((c >= "A" && c <= "Z") || (c >= "a" && c <= "z")) {
      let end = i + 1;
      while (end < format.length && format[end] === c) end++;
      const n = end - i;
      i = end;
      switch (c) {
        case "y":
          if (n === 4) out += String(d.getFullYear()).padStart(4, "0");
          else if (n === 2) out += String(d.getFullYear() % 100).padStart(2, "0");
          else return undefined;
          break;
        case "M":
          if (n === 1 || n === 2) out += String(d.getMonth() + 1).padStart(n, "0");
          else return undefined;
          break;
        case "d":
          if (n === 1 || n === 2) out += String(d.getDate()).padStart(n, "0");
          else return undefined;
          break;
        case "H":
          if (n === 1 || n === 2) out += String(d.getHours()).padStart(n, "0");
          else return undefined;
          break;
        case "h":
          if (n === 1 || n === 2) out += String(d.getHours() % 12 || 12).padStart(n, "0");
          else return undefined;
          break;
        case "m":
          if (n === 1 || n === 2) out += String(d.getMinutes()).padStart(n, "0");
          else return undefined;
          break;
        case "s":
          if (n === 1 || n === 2) out += String(d.getSeconds()).padStart(n, "0");
          else return undefined;
          break;
        case "t":
          if (n === 1 || n === 2) {
            const period = d.getHours() < 12 ? culture.am : culture.pm;
            out += n === 1 ? period.slice(0, 1) : period;
          } else return undefined;
          break;
        default:
          return undefined;
      }
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

const gregorianLocaleCache = new Map<string, boolean>();
function isGregorianLocale(uiLocale: string): boolean {
  let ok = gregorianLocaleCache.get(uiLocale);
  if (ok !== undefined) return ok;
  try {
    const dtf = new Intl.DateTimeFormat(uiLocale, { year: "numeric" });
    const opts = dtf.resolvedOptions();
    ok =
      opts.calendar === "gregory" &&
      opts.numberingSystem === "latn" &&
      dtf.format(new Date(2026, 5, 15)).includes("2026");
  } catch {
    ok = false;
  }
  gregorianLocaleCache.set(uiLocale, ok);
  return ok;
}

export function formatDateValue(d: Date, culture?: ShellCulture): string | undefined {
  if (!culture?.shortDate || !culture.longTime) return undefined;
  if (culture.gregorian === false) return undefined;
  const locale = culture.formatLocale ?? culture.uiLocale;
  if (!locale) return undefined;
  if (culture.gregorian === undefined) {
    if (!isGregorianLocale(locale)) return undefined;
  } else {
    try {
      if (new Intl.DateTimeFormat(locale).resolvedOptions().numberingSystem !== "latn") return undefined;
    } catch {
      return undefined;
    }
  }
  const date = formatDateTimePattern(d, culture.shortDate, culture);
  const time = formatDateTimePattern(d, culture.longTime, culture);
  return date !== undefined && time !== undefined ? date + " " + time : undefined;
}

export function valueText(
  value: Value,
  double: boolean,
  table: boolean,
  culture?: ShellCulture,
): string | undefined {
  if (value === null) return "";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (value instanceof Date) return formatDateValue(value, culture);
  if (isDirInfo(value)) return value.path;
  if (typeof value !== "number") return value;
  return double || !Number.isInteger(value) ? numberText(value, table, culture) : String(value);
}

function cellText(s: string, width: number, right: boolean, padEnd: boolean): string {
  if (cells(s) > width) {
    const mark = width > 1 ? "…" : "";
    const visible = fit(s, width - mark.length, right);
    s = right ? mark + visible : visible + mark;
  }
  const spaces = " ".repeat(width - cells(s));
  return right ? spaces + s : padEnd ? s + spaces : s;
}

interface TableColumn {
  label: string;
  right: boolean;
  width?: number;
}
function tableLines(
  columns: TableColumn[],
  data: string[][],
  width: number,
  hide = false,
  multiline = false,
): string[] {
  const widths = columns.map((c) => c.width ?? cells(c.label));
  for (const row of data)
    for (let i = 0; i < columns.length; i++) {
      if (columns[i].width === undefined) widths[i] = Math.max(widths[i], cells(row[i]));
    }
  let remaining = width;
  for (let i = 0; i < widths.length; i++) {
    widths[i] = Math.max(0, Math.min(remaining, widths[i]));
    remaining -= widths[i] + 1;
  }
  const visible = widths.filter((w) => w > 0).length;
  const line = (row: string[], last: number, padLast: boolean) =>
    row
      .slice(0, last + 1)
      .map((v, i) => cellText(v, widths[i], columns[i].right, i < last || padLast))
      .join(" ");
  function wrapped(row: string[]) {
    const pieces = row.slice(0, visible).map((s, i) => wrap(s, widths[i]));
    const height = Math.max(...pieces.map((c) => c.length));
    return Array.from({ length: height }, (_, j) => {
      let last = pieces.length - 1;
      while (j >= pieces[last].length) last--;
      const s = line(
        pieces.map((p) => p[j] ?? ""),
        last,
        false,
      );
      return height > 1 ? s.trimEnd() : s;
    });
  }
  const lines: string[] = [];
  const padLast = visible < columns.length;
  if (!hide) {
    lines.push(...wrapped(columns.map((c) => c.label)));
    lines.push(
      line(
        columns.map((c, i) => "-".repeat(Math.min(widths[i], cells(c.label)))),
        visible - 1,
        padLast,
      ),
    );
  }
  for (const row of data) {
    if (multiline) lines.push(...wrapped(row));
    else lines.push(line(row, visible - 1, padLast));
  }
  return lines;
}

type Format = Extract<Stage, { op: "format" }>;
function propertyLines(
  rows: ObjectRow[],
  list: boolean,
  format: Format | undefined,
  out: boolean,
  culture?: ShellCulture,
  outWidth?: number,
): string[] | undefined {
  if (outWidth !== undefined && (list || outWidth < 16)) return undefined;
  const width = outWidth ?? (out ? 120 : 119); // Redirected ConsoleHost reserves its final screen cell.
  if (list) {
    const lines: string[] = [];
    for (const [index, row] of rows.entries()) {
      if (index) lines.push("");
      const keys = Object.keys(row.props);
      if (!keys.length) return undefined;
      const labelWidth = Math.min(out ? Infinity : width - 4, Math.max(...keys.map(cells)));
      for (const key of keys) {
        const padding = Math.max(0, labelWidth - cells(key));
        const label = fit(key, labelWidth) + " ".repeat(padding) + " : ";
        let prefix = label;
        const value = valueText(row.props[key], row.doubles?.includes(key) ?? false, false, culture);
        if (value === undefined) return undefined;
        for (const part of value.split(/\r?\n/))
          for (const s of wrap(part, out ? Infinity : Math.max(1, width - labelWidth - 3))) {
            lines.push(prefix + s);
            prefix = " ".repeat(labelWidth + 3);
          }
      }
    }
    return lines;
  }
  const keys = Object.keys(rows[0].props);
  if (!keys.length) return undefined;
  const data: string[][] = [];
  for (const row of rows) {
    const cellsRow: string[] = [];
    for (const k of keys) {
      const text = valueText(row.props[k] ?? null, row.doubles?.includes(k) ?? false, true, culture);
      if (text === undefined) return undefined;
      cellsRow.push(text);
    }
    data.push(cellsRow);
  }
  const cols = keys.map((label) => ({
    label,
    right: typeof rows[0].props[label] === "number" || typeof rows[0].props[label] === "boolean",
  }));
  return tableLines(cols, data, width, format?.hide, Boolean(format?.wrap));
}

function matchLines(row: Extract<Row, { kind: "match" }>, cwd: string): string[] {
  const rel = relative(cwd, row.path);
  const path = rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) ? row.path : rel;
  const n = row.row.line_number;
  const hit = path + ":" + n + ":" + row.row.text;
  if (!row.before) return [hit];
  const before = row.displayBefore ?? [],
    after = row.displayAfter ?? [];
  return [
    ...before.map((s, i) => "  " + path + ":" + (n - before.length + i) + ":" + s),
    "> " + hit,
    ...after.map((s, i) => "  " + path + ":" + (n + i + 1) + ":" + s),
  ];
}

const directoryLabels: Record<string, string> = {
  cs: "Adresář: ",
  de: "Verzeichnis: ",
  es: "Directorio: ",
  fr: "Répertoire : ",
  ja: "ディレクトリ:",
  ko: "디렉터리: ",
  pl: "Katalog: ",
  "pt-BR": "Diretório: ",
  ru: "Каталог: ",
  tr: "Dizin: ",
  Hans: "目录:",
  Hant: "目錄:",
};
const defaultLocale = new Intl.DateTimeFormat().resolvedOptions().locale;
const localDate = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "numeric", day: "numeric" });
const localTime = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

// Windows short patterns and AM/PM strings come from the existing filesystem bridge.
function timestamp(ms: number, culture?: ShellCulture): string {
  const d = new Date(ms);
  function pattern(format: string): string {
    return format.replace(/'([^']|'')*'|y+|M+|d+|H+|h+|m+|s+|t+/g, (token) => {
      const n = token.length;
      switch (token[0]) {
        case "'":
          return token.slice(1, -1).replaceAll("''", "'");
        case "y":
          return String(n <= 2 ? d.getFullYear() % 100 : d.getFullYear()).padStart(n, "0");
        case "M":
          return String(d.getMonth() + 1).padStart(n, "0");
        case "d":
          return String(d.getDate()).padStart(n, "0");
        case "H":
          return String(d.getHours()).padStart(n, "0");
        case "h":
          return String(d.getHours() % 12 || 12).padStart(n, "0");
        case "m":
          return String(d.getMinutes()).padStart(n, "0");
        case "s":
          return String(d.getSeconds()).padStart(n, "0");
        default: {
          const period = d.getHours() < 12 ? culture!.am : culture!.pm;
          return n === 1 ? period.slice(0, 1) : period;
        }
      }
    });
  }
  const date = culture ? pattern(culture.shortDate) : localDate.format(d);
  const time = culture ? pattern(culture.shortTime) : localTime.format(d);
  return date.padStart(10) + " " + time.padStart(8);
}

function entryLines(
  rows: Extract<Row, { kind: "entry" }>[],
  format: Format | undefined,
  out: boolean,
  culture?: ShellCulture,
  outWidth?: number,
): string[] | undefined {
  if (outWidth !== undefined && outWidth < 51) return undefined;
  const width = outWidth ?? (out ? 120 : 119);
  const locale = new Intl.Locale(culture?.uiLocale ?? defaultLocale);
  const title =
    directoryLabels[locale.baseName] ??
    directoryLabels[locale.maximize().script ?? ""] ??
    directoryLabels[locale.language] ??
    "Directory: ";
  const cols = [
    { label: "Mode", right: false, width: 7 },
    { label: "LastWriteTime", right: true, width: 26 },
    { label: "Length", right: true, width: 14 },
    { label: "Name", right: false, width: width - 50 },
  ];
  const lines: string[] = [];
  for (let start = 0; start < rows.length; ) {
    const parent = rows[start].parent;
    if (start) lines.push("");
    const heading = "    " + title + parent;
    if (outWidth !== undefined && cells(heading) >= outWidth) return undefined;
    lines.push(...wrap(heading, out ? Infinity : width), "");
    const data: string[][] = [];
    do {
      const r = rows[start++];
      const attr = r.attributes ?? (r.dir || r.link ? 0 : 32);
      const mode = entryMode({ dir: r.dir, link: r.link, attributes: attr })!;
      const size = r.dir ? "" : attr & 4096 ? "(" + r.length + ")" : String(r.length);
      data.push([
        mode,
        timestamp(r.mtime, culture),
        size,
        r.linkTarget !== undefined ? r.name + " -> " + r.linkTarget : r.name,
      ]);
    } while (start < rows.length && rows[start].parent === parent);
    const headers = format?.auto ? cols.map(({ label, right }) => ({ label, right })) : cols;
    for (const line of tableLines(headers, data, width, format?.hide, true)) lines.push(line);
  }
  return lines;
}

/** Returns undefined if the remaining stages need live PowerShell objects or formatting records. */
export function renderFastObjects(
  rows: Row[],
  stages: Stage[],
  cwd: string,
  culture?: ShellCulture,
): string | undefined {
  let format: Format | undefined;
  let outStrings = 0;
  let outWidth: number | undefined;
  for (const s of stages) {
    if (s.op === "out") {
      if (s.string) {
        if (s.width !== undefined) {
          if (outStrings > 0) return undefined;
          outWidth = s.width;
        }
        outStrings++;
      }
    } else if (s.op === "format" && !format && !outStrings && !(s.list && (s.auto || s.hide || s.wrap)))
      format = s;
    else return undefined;
  }
  const suffix = EOL.repeat(outStrings);
  if (!rows.length) return suffix;
  const out = outStrings > 0;
  let lines: string[] | undefined;
  if (format?.columns.length) {
    const objects: ObjectRow[] = [];
    for (const row of rows) {
      const columns =
        format.list && row.kind === "entry"
          ? format.columns.filter(
              (c) =>
                c.divisor !== undefined ||
                (row.dir
                  ? c.field !== "Length" && c.field !== "DirectoryName" && c.field !== "Directory"
                  : c.field !== "Parent"),
            )
          : format.columns;
      const obj = project(row, columns);
      if (!obj) return undefined;
      objects.push(obj);
    }
    lines = propertyLines(objects, format.list, format, out, culture, outWidth);
  } else if (rows.every((r) => r.kind === "object")) {
    lines = propertyLines(rows, format?.list ?? Object.keys(rows[0].props).length > 4, format, out, culture, outWidth);
  } else if (rows.every((r) => r.kind === "measure")) {
    const objects = rows.map(
      (r): ObjectRow => ({ kind: "object", props: measureProps(r), doubles: r.fields }),
    );
    lines = propertyLines(objects, format?.list ?? !rows[0].line, format, out, culture, outWidth);
  } else if (rows.every((r) => r.kind === "group")) {
    if (format?.list) {
      const objects = rows.map(
        (r): ObjectRow => ({
          kind: "object",
          props: { Name: r.name, Count: r.count, Values: "{" + (r.value === null ? "$null" : r.name) + "}" },
        }),
      );
      lines = propertyLines(objects, true, format, out, culture, outWidth);
    } else {
      if (outWidth !== undefined && outWidth < 31) return undefined;
      const cols = [
        { label: "Count", right: true, width: format?.auto ? undefined : 5 },
        { label: "Name", right: false, width: format?.auto ? undefined : 25 },
      ];
      lines = tableLines(
        cols,
        rows.map((r) => [String(r.count), r.name]),
        outWidth ?? (out ? 120 : 119),
        format?.hide,
        Boolean(format?.wrap),
      );
    }
  } else if (rows.every((r) => r.kind === "match") && !format) {
    if (outWidth !== undefined && rows.some((r) => matchLines(r, cwd).some((s) => cells(s) >= outWidth!)))
      return undefined;
    lines = rows.flatMap((r) => matchLines(r, cwd).flatMap((s) => wrap(s, out ? Infinity : 119)));
  } else if (rows.every((r) => r.kind === "entry") && !format?.list) {
    // The Unix filesystem view has different columns (UnixMode, User, Group and Size).
    if (process.platform !== "win32" && rows[0].attributes === undefined) return undefined;
    lines = entryLines(rows, format, out, culture, outWidth);
  } else if (rows.every((r) => r.kind === "text") && !format) {
    const rendered = rows.map((r) => valueText(r.value, r.double ?? false, false, culture));
    if (rendered.some((s) => s === undefined)) return undefined;
    if (outWidth !== undefined && rendered.some((s) => cells(s!) > outWidth!)) return undefined;
    return rendered.map((s) => s! + EOL).join("") + suffix;
  } else return undefined;
  if (!lines) return undefined;
  return EOL + (lines.length ? lines.join(EOL) + EOL : "") + EOL + suffix;
}

export async function filterProcess(
  binary: string,
  args: string[],
  cwd: string,
  input: string,
  signal?: AbortSignal,
): Promise<Buffer> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      cwd,
      stdio: [input ? "pipe" : "ignore", "pipe", "pipe"],
      windowsHide: true,
      signal,
      env: { ...process.env, NO_COLOR: "1", TERM: "dumb" },
    });
    const stdout: Buffer[] = [];
    let bytes = 0,
      stderr = false;
    child.stdout!.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= 32 * 1024 * 1024) stdout.push(chunk);
      else child.kill();
    });
    child.stderr!.on("data", () => {
      stderr = true;
    });
    const fail = (err: Error) => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      reject(err);
    };
    child.on("error", fail);
    child.stdout!.on("error", fail);
    child.stderr!.on("error", fail);
    child.stdin?.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code !== "EPIPE") fail(err);
    });
    child.on("close", (code) => {
      if (code === 0 && !stderr && bytes <= 32 * 1024 * 1024) resolve(Buffer.concat(stdout));
      else reject(new Error("Shell formatting failed"));
    });
    if (input) child.stdin!.end(input);
  });
}

// Use the shell for operations requiring live properties, group members, or formatting records.
// The formatter receives data over stdin. Its command contains only fixed templates
// and numeric parameter slots; filenames, patterns and property labels are never code.
const preamble = String.raw`
$ErrorActionPreference='Stop'
$u=[System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding=$u
Import-Module Microsoft.PowerShell.Utility
$d=ConvertFrom-Json -AsHashtable -InputObject ([System.IO.StreamReader]::new([Console]::OpenStandardInput(),$u).ReadToEnd())
function Rows {
  foreach($r in $d.rows){
    switch($r.kind){
      text { if($r.double){[double]$r.value}else{$r.value} }
      entry { Get-Item -LiteralPath $r.path -Force }
      object { foreach($p in $r.doubles){$r.props[$p]=[double]$r.props[$p]}; foreach($p in $r.dates){if($null -ne $r.props[$p]){$r.props[$p]=[DateTimeOffset]::FromUnixTimeMilliseconds([int64]$r.props[$p]).LocalDateTime}}; foreach($p in $r.dirInfos){if($null -ne $r.props[$p]){$r.props[$p]=[System.IO.DirectoryInfo]::new([string]$r.props[$p])}}; [pscustomobject]$r.props }
      measure {
        if($r.line){ $m=[Microsoft.PowerShell.Commands.TextMeasureInfo]::new();$m.Lines=$r.stats.count }
        else {
          $m=[Microsoft.PowerShell.Commands.GenericMeasureInfo]::new()
          $m.Count=$r.stats.count
          foreach($k in $r.fields){
            $v=switch($k){Sum{$r.stats.sum} Average{$r.stats.avg} Minimum{$r.stats.min} Maximum{$r.stats.max}}
            $m.$k=$v
          }
        }
        if($r.property){$m.Property=$r.property};$m
      }
      group {
        $g=[pscustomobject]@{Count=$r.count;Name=$r.name;Group=@()}
        $g.PSObject.TypeNames.Insert(0,'Microsoft.PowerShell.Commands.GroupInfoNoElement');$g
      }
      match {
        $m=[Microsoft.PowerShell.Commands.MatchInfo]::new()
        $m.Path=$r.path;$m.Pattern=$r.pattern;$m.IgnoreCase=$r.ignoreCase;$m.LineNumber=$r.row.line_number;$m.Line=$r.row.text
        if($r.Contains('before')){
          $c=('x' | Select-String -SimpleMatch x -Context 1).Context
          $c.PreContext=[string[]]$r.before;$c.PostContext=[string[]]$r.after
          $c.DisplayPreContext=[string[]]$r.displayBefore;$c.DisplayPostContext=[string[]]$r.displayAfter;$m.Context=$c
        };$m
      }
    }
  }
}
function Columns($cols) {
  foreach($col in $cols){
    if($col.Contains('divisor')){
      $divisor=$col.divisor;$digits=$col.digits
      $f={$v=$_.Length;if($null -ne $divisor){$v=$v/$divisor};if($null -ne $digits){[math]::Round($v,$digits)}else{$v}}.GetNewClosure()
      @{Name=$col.name;Expression=$f}
    }else{$col.field}
  }
}
function TestWhere($obj,$p){
  switch($p.op){
    all {foreach($term in $p.terms){if(!(TestWhere $obj $term)){return $false}};return $true}
    any {foreach($term in $p.terms){if(TestWhere $obj $term){return $true}};return $false}
    not {return !(TestWhere $obj $p.term)}
    kind {return [bool]$obj.PSIsContainer}
    range {
      $v=if($p.field -eq 'mtime'){([DateTimeOffset]$obj.LastWriteTime).ToUnixTimeMilliseconds()}elseif($p.script){$obj.Length}else{$obj.PSObject.Properties['Length'].Value}
      return ($null -eq $p.min -or $v -ge $p.min) -and ($null -eq $p.max -or $v -le $p.max)
    }
    text {
      $v=$obj.($p.field);$pattern=$p.filter.pattern
      $hit=if($null -ne $p.exact){if($p.filter.case_sensitive){$v -ceq $p.exact}else{$v -ieq $p.exact}}
        elseif($p.regex){if($p.filter.case_sensitive){$v -cmatch $pattern}else{$v -imatch $pattern}}
        else{if($p.filter.case_sensitive){$v -clike $pattern}else{$v -ilike $pattern}}
      return $hit -ne [bool]$p.filter.negate
    }
  }
}
`;
export async function renderObjects(
  rows: Row[],
  stages: Stage[],
  member: string | undefined,
  cwd: string,
  signal?: AbortSignal,
  filePaths = false,
  culture?: ShellCulture,
): Promise<string> {
  signal?.throwIfAborted();
  if (!member && !filePaths) {
    if (
      rows[0]?.kind === "entry" &&
      stages.every((s) => s.op === "out" || (s.op === "format" && !s.list && !s.columns.length))
    ) {
      for (const row of rows) {
        if (row.kind === "entry" && row.link && row.linkTarget === undefined)
          row.linkTarget = await readlink(row.path).catch(() => "");
      }
    }
    const fast = renderFastObjects(rows, stages, cwd, culture);
    if (fast !== undefined) return fast;
  }
  const paths = rows.length && rows.every((r) => r.kind === "entry") ? rows.map((r) => r.path) : undefined;
  let setup = "",
    cmd = paths ? "Get-Item -LiteralPath $d.paths -Force" : "Rows";
  for (const [i, s] of stages.entries()) {
    const v = "$d.stages[" + i + "]",
      cols = "$cols" + i;
    switch (s.op) {
      case "where":
        cmd += " | Where-Object {TestWhere $_ " + v + ".predicate}";
        break;
      case "select": {
        cmd += " | Select-Object";
        if (s.columns) {
          setup += cols + "=@(Columns " + v + ".columns)\n";
          cmd += " -Property " + cols;
        }
        if (s.expand) cmd += " -ExpandProperty " + v + ".expand";
        if (s.first !== undefined) cmd += " -First " + s.first;
        if (s.last !== undefined) cmd += " -Last " + s.last;
        if (s.skip !== undefined) cmd += " -Skip " + s.skip;
        if (s.skipLast !== undefined) cmd += " -SkipLast " + s.skipLast;
        if (s.unique) cmd += " -Unique";
        break;
      }
      case "sort":
        cmd +=
          " | Sort-Object" +
          (s.external || !(s.keys?.length || s.key)
            ? ""
            : " -Property " + (s.keys?.length ? v + ".keys" : v + ".key")) +
          (s.desc ? " -Descending" : "") +
          (s.unique ? " -Unique" : "") +
          (s.caseSensitive ? " -CaseSensitive" : "") +
          (s.top !== undefined ? " -Top " + s.top : "") +
          (s.bottom !== undefined ? " -Bottom " + s.bottom : "");
        break;
      case "measure":
        cmd +=
          " | Measure-Object" +
          (s.line ? " -Line" : "") +
          (s.field ? " -Property " + v + ".field" : "") +
          s.stats.map((k) => " -" + k).join("");
        break;
      case "group":
        cmd += " | Group-Object -Property " + v + ".field" + (s.noElement ? " -NoElement" : "");
        break;
      case "format":
        cmd +=
          " | " +
          (s.list ? "Format-List" : "Format-Table") +
          (s.hide ? " -HideTableHeaders" : "") +
          (s.auto ? " -AutoSize" : "") +
          (s.wrap ? " -Wrap" : "") +
          (s.force ? " -Force" : "");
        if (s.columns.length) {
          setup += cols + "=@(Columns " + v + ".columns)\n";
          cmd += " -Property " + cols;
        }
        break;
      case "out":
        cmd += s.string
          ? " | Out-String" + (s.width !== undefined ? " -Width " + s.width : "")
          : " | Write-Output";
        break;
      default:
        supported(false);
    }
  }
  if (member)
    cmd = (member === "array_count" ? "@(" : "(") + cmd + ")." + (member === "sum" ? "Sum" : "Count");
  if (filePaths) {
    cmd =
      "ConvertTo-Json -Compress -InputObject @(" +
      cmd +
      " | ForEach-Object { if ($_ -isnot [System.IO.FileSystemInfo]) { throw 'Expected filesystem item' }; $_.FullName })";
  }
  const program = preamble + "\n" + setup + cmd;
  const serializedRows = paths
    ? undefined
    : rows.map((row) => {
        if (row.kind !== "object") return row;
        const props: Record<string, unknown> = {};
        const dates: string[] = [];
        const dirInfos: string[] = [];
        for (const [k, val] of Object.entries(row.props)) {
          if (val instanceof Date) {
            props[k] = val.getTime();
            dates.push(k);
          } else if (isDirInfo(val)) {
            props[k] = val.path;
            dirInfos.push(k);
          } else props[k] = val;
        }
        return dates.length || dirInfos.length
          ? {
              ...row,
              props,
              ...(dates.length ? { dates } : {}),
              ...(dirInfos.length ? { dirInfos } : {}),
            }
          : row;
      });
  const bytes = await filterProcess(
    process.platform === "win32" ? "pwsh.exe" : "pwsh",
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(program, "utf16le").toString("base64"),
    ],
    cwd,
    JSON.stringify(paths ? { paths, stages } : { rows: serializedRows, stages }),
    signal,
  );
  return bytes.toString("utf8");
}
