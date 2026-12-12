export interface GlobFilter {
  pattern: string;
  case_sensitive: boolean;
  negate?: boolean;
}
export type Predicate =
  | { op: "all" | "any"; terms: Predicate[] }
  | { op: "not"; term: Predicate }
  | { op: "text"; field: string; filter: GlobFilter; regex: boolean; exact?: string }
  | { op: "range"; field: string; min?: number; max?: number; script?: boolean }
  | { op: "kind"; value: string }
  | { op: "empty" };

export interface SpillOptions {
  log_path: string;
  max_output_bytes: number;
  max_log_bytes: number;
  prefix?: string;
  empty_rel?: string;
  use_root_prefix?: boolean;
  use_root_basename?: boolean;
  sep: string;
  dir_suffix?: string;
  eol: string;
}
export interface SpillResult {
  head_b64: string;
  tail_b64: string;
  omitted_bytes: number;
  total_bytes: number;
  log_written: boolean;
  log_truncated: boolean;
}
export interface TreeQueryOptions {
  min_depth?: number;
  max_depth?: number;
  entry_kind?: string;
  skip_dotfiles?: boolean;
  skip_win_hidden?: boolean;
  skip_win_system?: boolean;
  glob_overrides_hidden_files?: boolean;
  respect_gitignore?: boolean;
  require_git?: boolean;
  name_globs?: GlobFilter[];
  all_name_globs?: GlobFilter[];
  path_globs?: GlobFilter[];
  name_regex?: GlobFilter;
  path_regex?: GlobFilter;
  exclude_path_regex?: GlobFilter[];
  exclude_dir_globs?: GlobFilter[];
  extensions?: string[];
  exclude_extensions?: string[];
  min_size?: number;
  max_size?: number;
  min_mtime_ms?: number;
  max_mtime_ms?: number;
  empty_only?: boolean;
  mode?: "entries" | "count" | "measure" | "group_ext";
  sort_by?: "none" | "traversal" | "path" | "name" | "size" | "allocated" | "mtime";
  descending?: boolean;
  skip?: number;
  limit?: number;
  tail?: number;
  max_collect?: number | null;
  predicate?: Predicate;
  powershell_order?: boolean;
  directory_order?: boolean;
  sort_directory_names?: boolean;
  ignore_errors?: boolean;
  path_prefix?: string;
  reject_links?: boolean;
  early_stop?: boolean;
  omit_metadata?: boolean;
  spill?: SpillOptions;
}
export interface TreeQueryEntry {
  rel_path: string;
  is_dir: boolean;
  is_symlink: boolean;
  is_hidden: boolean;
  attributes?: number;
  size: number;
  allocated_bytes: number;
  mtime_ms: number;
}
export interface ShellCulture {
  uiLocale: string;
  formatLocale?: string;
  gregorian?: boolean;
  shortDate: string;
  shortTime: string;
  longTime?: string;
  am: string;
  pm: string;
  decimalSeparator: string;
  decimalDigits: number;
}
export interface MeasureStats {
  count: number;
  sum: number;
  min: number | null;
  max: number | null;
  avg: number | null;
}
interface GroupRow {
  key: string;
  count: number;
  total_size: number;
}
export interface TreeQueryResult {
  backend: string;
  root: string;
  entries: TreeQueryEntry[];
  total_matched: number;
  measure: MeasureStats | null;
  groups: GroupRow[];
  truncated: boolean;
  early_stopped?: boolean;
  spill?: SpillResult;
}
export interface ShellGrepOptions {
  include_globs?: string[];
  exclude_globs?: string[];
  exclude_dirs?: string[];
  respect_gitignore?: boolean;
  require_git?: boolean;
  include_hidden?: boolean;
  max_depth?: number;
  ignore_case?: boolean;
  literal?: boolean;
  word_regexp?: boolean;
  line_regexp?: boolean;
  lf_only?: boolean;
  invert_match?: boolean;
  before_context?: number;
  after_context?: number;
  max_per_file?: number;
  mode?: "lines" | "files_with_matches" | "files_without_match" | "count";
  limit?: number;
  max_output_bytes?: number;
  ignore_errors?: boolean;
  binary_fallback?: boolean;
  require_utf8?: boolean;
  decode_bom?: boolean;
  candidates?: TreeQueryOptions;
  reject_links?: boolean;
}
export interface ShellGrepRow {
  path: string;
  line_number: number;
  text: string;
  is_match: boolean;
  count: number;
}
export interface ShellGrepResult {
  backend: string;
  indexed: boolean;
  matched_files: number;
  total_matches: number;
  rows: ShellGrepRow[];
  truncated: boolean;
}
export interface DuOptions {
  max_depth?: number;
  limit?: number;
  apparent_size?: boolean;
  include_files?: boolean;
  exclude_globs?: string[];
  skip_hidden?: boolean;
  count_links?: boolean;
  files_only_size?: boolean;
  shell_order?: boolean;
  detect_links?: boolean;
  skip_root_hidden?: boolean;
  skip_root_dotfiles?: boolean;
}
