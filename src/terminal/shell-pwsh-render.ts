import { spawn } from "node:child_process";
import { readlink } from "node:fs/promises";
import type { ShellCulture } from "./fs-types.ts";
import { supported } from "./shell-lexer.ts";
import { isDirInfo, renderFastObjects, type Row } from "./shell-render.ts";
import type { Stage } from "./shell-stages.ts";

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
    let bytes = 0;
    let stderr = false;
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
        if (row.kind === "entry" && row.link && row.linkTarget === undefined) {
          row.linkTarget = await readlink(row.path).catch(() => "");
        }
      }
    }
    const fast = renderFastObjects(rows, stages, cwd, culture);
    if (fast !== undefined) return fast;
  }
  const paths = rows.length && rows.every((r) => r.kind === "entry") ? rows.map((r) => r.path) : undefined;
  let setup = "";
  let cmd = paths ? "Get-Item -LiteralPath $d.paths -Force" : "Rows";
  for (const [i, s] of stages.entries()) {
    const v = "$d.stages[" + i + "]";
    const cols = "$cols" + i;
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
  if (member) {
    cmd = (member === "array_count" ? "@(" : "(") + cmd + ")." + (member === "sum" ? "Sum" : "Count");
  }
  if (filePaths) {
    cmd =
      "ConvertTo-Json -Compress -InputObject @(" +
      cmd +
      " | ForEach-Object { if ($_ -isnot [System.IO.FileSystemInfo]) { throw 'Expected filesystem item' }; $_.FullName })";
  }
  const program = preamble + "\n" + setup + cmd;
  let serializedRows: Row[] | undefined;
  if (!paths) {
    serializedRows = rows.map((row) => {
      if (row.kind !== "object") return row;
      const props: typeof row.props = {};
      const dates: string[] = [];
      const dirInfos: string[] = [];
      for (const [key, value] of Object.entries(row.props)) {
        if (value instanceof Date) {
          props[key] = value.getTime();
          dates.push(key);
        } else if (isDirInfo(value)) {
          props[key] = value.path;
          dirInfos.push(key);
        } else {
          props[key] = value;
        }
      }
      if (!dates.length && !dirInfos.length) return row;
      const serialized: typeof row & { dates?: string[]; dirInfos?: string[] } = { ...row, props };
      if (dates.length) serialized.dates = dates;
      if (dirInfos.length) serialized.dirInfos = dirInfos;
      return serialized;
    });
  }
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
