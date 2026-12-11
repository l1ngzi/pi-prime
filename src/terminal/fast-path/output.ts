import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ShellCulture, SpillResult } from "../fs-types.ts";
import { MAX_OUTPUT_BYTES, OutputBuffer, utf8FloorBoundary } from "../output.ts";
import type { TerminalOutput } from "../runtime.ts";
import { supported } from "../shell-lexer.ts";
import type { ShellPlan } from "../shell-plan.ts";
import { doubleField, field, filterProcess, isDirInfo, project, renderObjects, scalar, valueText, type Row } from "../shell-render.ts";
import type { Stage } from "../shell-stages.ts";
import {
  compareSortVal,
  dedupeSelect,
  eol,
  evalWhere,
  MAX_LOG_BYTES,
  slice,
  sortValue,
  windows,
  type Context,
  type SortVal,
} from "./eval.ts";
import { grepRows, measureRows, noElementGroups, rollup, strings, textSort, wcValue } from "./sources.ts";

export async function outputRows(
  rows: Row[],
  stages: Stage[],
  member: string | undefined,
  plan: ShellPlan,
  ctx: Context,
) {
  let stageCode = 0;
  const culture = ctx.fs().shellCulture;
  const render = (data: Row[], rest: Stage[], property?: string, files = false) =>
    renderObjects(data, rest, property, plan.cwd, ctx.signal, files, culture);
  for (let i = 0; i < stages.length; i++) {
    const s = stages[i];
    ctx.signal?.throwIfAborted();
    stageCode = 0;
    if (s.op === "where") {
      const filtered: Row[] = [];
      let ok = true;
      const locale = culture?.formatLocale ?? culture?.uiLocale;
      for (const row of rows) {
        const keep = evalWhere(row, s.predicate, locale);
        if (keep === undefined) {
          ok = false;
          break;
        }
        if (keep) filtered.push(row);
      }
      if (ok) {
        rows = filtered;
        continue;
      }
    }
    if (s.op === "rollup") {
      rows = await rollup(rows, s, ctx);
      continue;
    }
    if (s.op === "sls") {
      const targets = rows.map((r) => {
        supported(r.kind === "entry" && !r.dir);
        return { path: r.path, display: r.path };
      });
      const result = await grepRows(
        plan,
        { op: "grep", style: "sls", pattern: s.search.pattern, options: s.search.options, numbers: true },
        targets,
        ctx,
        stages.slice(i + 1),
      );
      rows = result.rows;
      continue;
    }
    if (s.op === "select") {
      const selected = slice(rows, s);
      if (s.columns) {
        const projectsLwt = s.columns.some((c) => c.field === "LastWriteTime");
        const needsTickPrecisionLater =
          projectsLwt &&
          stages
            .slice(i + 1)
            .some(
              (n) =>
                n.op === "sort" ||
                n.op === "where" ||
                n.op === "group" ||
                (n.op === "select" && Boolean(n.unique)),
            );
        const hasEntryMtimeTie =
          needsTickPrecisionLater &&
          (() => {
            const seen = new Set<number>();
            for (const row of selected) {
              if (row.kind !== "entry") continue;
              if (seen.has(row.mtime)) return true;
              seen.add(row.mtime);
            }
            return false;
          })();
        if (!hasEntryMtimeTie) {
          const objects = selected.map((row) => project(row, s.columns!));
          if (objects.every((obj) => obj !== undefined)) {
            const out = s.unique ? dedupeSelect(objects, true) : objects;
            if (out) {
              rows = out;
              continue;
            }
          }
        }
      } else if (s.expand) {
        const key = s.expand;
        const expanded = selected.map((row): Row | undefined => {
          if (
            row.kind === "entry" &&
            (key === "Parent" || key === "Directory" || key === "LastWriteTime")
          )
            return undefined;
          const v = field(row, key);
          if (v == null || v instanceof Date || isDirInfo(v)) return undefined;
          return { kind: "text", value: v, double: doubleField(row, key) };
        });
        if (expanded.every((r) => r !== undefined)) {
          const out = s.unique ? dedupeSelect(expanded, false) : expanded;
          if (out) {
            rows = out;
            continue;
          }
        }
      } else {
        const out = s.unique ? dedupeSelect(selected, false) : selected;
        if (out) {
          rows = out;
          continue;
        }
      }
    }
    if (s.op === "measure") {
      const measured = measureRows(rows, s);
      if (measured) {
        rows = measured;
        continue;
      }
    }
    if (s.op === "group" && s.noElement) {
      const groups = noElementGroups(rows, s.field, culture);
      if (groups) {
        rows = groups;
        continue;
      }
    }
    if (s.op === "wc") {
      rows = [scalar(await wcValue(rows.length, plan.cwd, ctx.wcWidthCache))];
      continue;
    }
    if (s.op === "sort" && s.external) {
      if (!windows && rows.length) {
        const flags = [s.desc ? "r" : "", s.human ? "h" : s.numeric ? "n" : "", s.unique ? "u" : ""].join("");
        const sorted = await filterProcess(
          "sort",
          flags ? ["-" + flags] : [],
          plan.cwd,
          strings(rows).join("\n") + "\n",
          ctx.signal,
        );
        rows = sorted.toString("utf8").replace(/\n$/, "").split("\n").map(scalar);
      } else rows = textSort(strings(rows), s);
      continue;
    }
    if (s.op === "sort") {
      const sortKeys = s.keys?.length ? s.keys : s.key ? [s.key] : [];
      const keyed = rows.map((row) => ({
        row,
        vals: sortKeys.length
          ? sortKeys.map((k) => sortValue(row, k))
          : [
              row.kind === "text"
                ? row.value
                : row.kind === "object"
                  ? ""
                  : row.kind === "entry"
                    ? row.name
                    : undefined,
            ],
      }));
      if (keyed.every((item) => item.vals.every((v) => v !== undefined))) {
        let hasDateTie = false;
        const numKeys = keyed[0]?.vals.length ?? 0;
        for (let k = 0; k < numKeys && !hasDateTie; k++) {
          const seenDates = new Set<number>();
          for (const item of keyed) {
            const v = item.vals[k];
            if (v instanceof Date) {
              const ms = v.getTime();
              if (seenDates.has(ms)) {
                hasDateTie = true;
                break;
              }
              seenDates.add(ms);
            }
          }
        }
        if (!hasDateTie) {
          const cs = Boolean(s.caseSensitive);
          const cmpTuple = (a: (SortVal | undefined)[], b: (SortVal | undefined)[]) => {
            for (let k = 0; k < a.length; k++) {
              const d = compareSortVal(a[k]!, b[k]!, s.desc, cs);
              if (d !== 0) return d;
            }
            return 0;
          };
          keyed.sort((a, b) => cmpTuple(a.vals, b.vals));
          let ordered = keyed;
          if (s.unique) {
            const deduped: typeof keyed = [];
            for (const item of keyed) {
              const prev = deduped.at(-1);
              if (!prev || cmpTuple(prev.vals, item.vals) !== 0) deduped.push(item);
            }
            ordered = deduped;
          }
          let out = ordered.map((item) => item.row);
          if (s.top !== undefined) out = out.slice(0, s.top);
          if (s.bottom !== undefined) out = s.bottom === 0 ? [] : out.slice(-s.bottom);
          rows = out;
          continue;
        }
      }
    }
    if (s.op === "linegrep") {
      const re = s.literal ? null : new RegExp(s.pattern, s.insensitive ? "i" : "");
      rows = strings(rows)
        .filter(
          (v) =>
            (re
              ? re.test(v)
              : s.insensitive
                ? v.toLowerCase().includes(s.pattern.toLowerCase())
                : v.includes(s.pattern)) !== s.invert,
        )
        .map(scalar);
      stageCode = rows.length ? 0 : 1;
      continue;
    }
    if (s.op === "out" && !s.string) continue;
    // Out-String emits one pipeline string, including the formatter's final newline.
    if (s.op === "out" || s.op === "format") {
      let end = i;
      if (s.op === "format") {
        while (stages[end + 1]?.op === "out") {
          const next = stages[++end];
          if (next.op === "out" && next.string) break;
        }
      }
      const last = stages[end];
      if (last.op === "out" && last.string) {
        const formatted = await render(rows, stages.slice(i, end + 1));
        rows = [scalar(formatted.slice(0, -eol.length))];
        i = end;
        continue;
      }
    }
    // Formatting and object cmdlets may precede another native stage. Preserve the
    // ordered identities across that boundary instead of rerunning the traversal.
    const boundary = stages.findIndex(
      (stage, j) =>
        j > i &&
        (stage.op === "sls" ||
          stage.op === "rollup" ||
          stage.op === "wc" ||
          stage.op === "linegrep" ||
          (stage.op === "sort" && stage.external)),
    );
    if (boundary > i) {
      const files = stages[boundary].op === "sls" || stages[boundary].op === "rollup";
      const data = await render(rows, stages.slice(i, boundary), undefined, files);
      if (files) {
        const key = (p: string) => (windows ? p.toLowerCase() : p);
        const inputs = new Map(rows.flatMap((r) => (r.kind === "entry" ? [[key(r.path), r] as const] : [])));
        const names: unknown = JSON.parse(data);
        supported(Array.isArray(names));
        rows = names.map((path) => {
          const row = typeof path === "string" ? inputs.get(key(path)) : undefined;
          supported(row);
          return row;
        });
      } else
        rows = data
          ? data
              .replace(/\r?\n$/, "")
              .split(/\r?\n/)
              .map(scalar)
          : [];
      i = boundary - 1;
      continue;
    }
    return { text: await render(rows, stages.slice(i), member), code: 0 };
  }
  if (member) {
    if (member === "array_count") rows = [scalar(rows.length)];
    else if (
      rows.length === 1 &&
      (rows[0].kind === "measure" || rows[0].kind === "object" || rows[0].kind === "group")
    ) {
      const key = member === "sum" ? "Sum" : "Count";
      let v = field(rows[0], key);
      if (v === undefined && member === "count") v = 1;
      if (v instanceof Date || isDirInfo(v)) return { text: await render(rows, [], member), code: stageCode };
      rows = v == null ? [] : [{ kind: "text", value: v, double: doubleField(rows[0], key) }];
    } else if (member === "count") rows = [scalar(rows.length)];
    else return { text: await render(rows, [], member), code: stageCode };
  }
  const text = await render(rows, []);
  return { text, code: stageCode };
}
