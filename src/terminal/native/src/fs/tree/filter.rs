use super::super::platform::{self, DirEntryInfo};
use anyhow::{Result, ensure};
use globset::{GlobBuilder, GlobMatcher};
use regex::{Regex, RegexBuilder};
use std::path::Path;

use super::types::*;

pub(super) fn is_ps_regex_portable(pat: &str) -> bool {
    if !pat.is_ascii() {
        return false;
    }
    let bytes = pat.as_bytes();
    let mut i = 0;
    let mut class_start: Option<usize> = None;
    let mut can_quantify = false;
    let mut prev_quant: u8 = 0; // 0 = none, 1 = greedy (*,+,?,{m,n}), 2 = lazy (*?,+?,??,{m,n}?)
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\\' {
            i += 1;
            let Some(&next) = bytes.get(i) else {
                return false;
            };
            if !matches!(
                next,
                b'.' | b'*'
                    | b'+'
                    | b'?'
                    | b'^'
                    | b'$'
                    | b'{'
                    | b'}'
                    | b'('
                    | b')'
                    | b'|'
                    | b'['
                    | b']'
                    | b'\\'
                    | b'/'
                    | b'-'
            ) {
                return false;
            }
            if class_start.is_none() {
                can_quantify = true;
                prev_quant = 0;
            }
            i += 1;
            continue;
        }
        if let Some(start) = class_start {
            if b == b']' {
                if i == start {
                    return false;
                }
                class_start = None;
                can_quantify = true;
                prev_quant = 0;
                i += 1;
                continue;
            }
            if b == b'[' {
                return false;
            }
            if matches!(b, b'&' | b'-' | b'~') && bytes.get(i + 1) == Some(&b) {
                return false;
            }
        } else {
            if b == b'(' && bytes.get(i + 1) == Some(&b'?') {
                return false;
            }
            if b == b'[' {
                let mut start = i + 1;
                if bytes.get(start) == Some(&b'^') {
                    start += 1;
                }
                class_start = Some(start);
                can_quantify = false;
                prev_quant = 0;
            } else if matches!(b, b'*' | b'+') {
                if !can_quantify || prev_quant != 0 {
                    return false;
                }
                prev_quant = 1;
            } else if b == b'?' {
                if !can_quantify || prev_quant == 2 {
                    return false;
                }
                prev_quant = if prev_quant == 1 { 2 } else { 1 };
            } else if b == b'{' {
                if !can_quantify || prev_quant != 0 {
                    return false;
                }
                let mut j = i + 1;
                let d1_start = j;
                while bytes.get(j).is_some_and(u8::is_ascii_digit) {
                    j += 1;
                }
                if j == d1_start {
                    return false;
                }
                if bytes.get(j) == Some(&b',') {
                    j += 1;
                    while bytes.get(j).is_some_and(u8::is_ascii_digit) {
                        j += 1;
                    }
                }
                if bytes.get(j) != Some(&b'}') {
                    return false;
                }
                i = j + 1;
                prev_quant = 1;
                continue;
            } else if matches!(b, b'(' | b'|' | b'^' | b'$') {
                can_quantify = false;
                prev_quant = 0;
            } else {
                can_quantify = true;
                prev_quant = 0;
            }
        }
        i += 1;
    }
    class_start.is_none()
}

pub(super) fn pattern_has_dot_or_neg_class(pat: &str) -> bool {
    let bytes = pat.as_bytes();
    let mut i = 0;
    let mut class_start: Option<usize> = None;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => i += 2,
            b'[' if class_start.is_none() => {
                if bytes.get(i + 1) == Some(&b'^') {
                    return true;
                }
                class_start = Some(i + 1);
                i += 1;
            }
            b']' if class_start.is_some_and(|start| i > start) => {
                class_start = None;
                i += 1;
            }
            b'.' if class_start.is_none() => return true,
            _ => i += 1,
        }
    }
    false
}

pub(super) enum Test {
    Glob(GlobMatcher),
    Regex(Regex),
    Exact { value: String, case_sensitive: bool },
}
pub(super) struct Filter {
    pub(super) test: Test,
    pub(super) negate: bool,
    pub(super) ps_ascii_only: bool,
    pub(super) ps_ci_ascii: bool,
    pub(super) ps_dot_or_neg_class: bool,
}
impl Filter {
    pub(super) fn build(
        f: &GlobFilter,
        regex: bool,
        exact: Option<&str>,
        ps_compat: bool,
        ps_glob_compat: bool,
    ) -> Result<Self> {
        let mut ps_ascii_only = false;
        let mut ps_ci_ascii = false;
        let mut ps_dot_or_neg_class = false;
        if ps_compat && !f.case_sensitive {
            ensure!(
                !platform::ps_has_nonstandard_ascii_case(),
                "Non-standard ASCII case-folding locale requires pwsh"
            );
        }
        let test = if let Some(val) = exact {
            if ps_compat {
                ensure!(val.is_ascii(), "Non-ASCII exact comparison requires pwsh");
                ps_ascii_only = true;
            }
            Test::Exact {
                value: val.to_owned(),
                case_sensitive: f.case_sensitive,
            }
        } else if regex {
            if ps_compat {
                ensure!(
                    is_ps_regex_portable(&f.pattern),
                    "PowerShell regex syntax requires pwsh"
                );
                ps_ci_ascii = !f.case_sensitive;
                ps_dot_or_neg_class = pattern_has_dot_or_neg_class(&f.pattern);
            }
            let mut builder = RegexBuilder::new(&f.pattern);
            builder.case_insensitive(!f.case_sensitive);
            Test::Regex(builder.build()?)
        } else {
            if ps_glob_compat {
                ensure!(
                    f.pattern.is_ascii()
                        && !f.pattern.contains("**")
                        && !f
                            .pattern
                            .bytes()
                            .any(|b| matches!(b, b'`' | b'[' | b']' | b'{' | b'}')),
                    "PowerShell wildcard syntax requires pwsh"
                );
                ps_ascii_only = true;
            }
            Test::Glob(
                GlobBuilder::new(&f.pattern)
                    .case_insensitive(!f.case_sensitive)
                    .backslash_escape(false)
                    .build()?
                    .compile_matcher(),
            )
        };
        Ok(Self {
            test,
            negate: f.negate,
            ps_ascii_only,
            ps_ci_ascii,
            ps_dot_or_neg_class,
        })
    }
    pub(super) fn check_ps_compat(&self, s: &str) -> Result<()> {
        if s.is_ascii() {
            return Ok(());
        }
        if self.ps_ascii_only {
            anyhow::bail!("PowerShell Unicode string comparison requires pwsh");
        }
        if self.ps_ci_ascii
            && s.chars()
                .any(|c| matches!(c, '\u{0130}' | '\u{017F}' | '\u{212A}'))
        {
            anyhow::bail!("Regex Unicode case-folding parity requires pwsh");
        }
        if self.ps_dot_or_neg_class && s.chars().any(|c| (c as u32) > 0xFFFF) {
            anyhow::bail!("Regex UTF-16 surrogate parity requires pwsh");
        }
        Ok(())
    }
    pub(super) fn raw(&self, s: &str) -> bool {
        match &self.test {
            Test::Glob(g) => g.is_match(s),
            Test::Regex(r) => r.is_match(s),
            Test::Exact {
                value,
                case_sensitive,
            } => {
                if *case_sensitive {
                    s == value
                } else {
                    s.eq_ignore_ascii_case(value)
                }
            }
        }
    }
    pub(super) fn matches(&self, s: &str) -> Result<bool> {
        self.check_ps_compat(s)?;
        Ok(self.raw(s) != self.negate)
    }
    pub(super) fn matches_either(&self, a: &str, b: &str) -> Result<bool> {
        self.check_ps_compat(a)?;
        self.check_ps_compat(b)?;
        Ok((self.raw(a) || self.raw(b)) != self.negate)
    }
}
pub(super) fn entry_mtime(info: &DirEntryInfo) -> i64 {
    info.mtime_ns.div_euclid(1_000_000) as i64
}
pub(super) fn entry_kind_matches(info: &DirEntryInfo, k: &str) -> bool {
    match k {
        "all" => true,
        "files" => info.searchable(),
        "dirs" => info.traversable(),
        "symlinks" => info.is_symlink,
        "ps_dirs" => info.is_dir,
        "ps_files" => !info.is_dir,
        _ => false,
    }
}
pub(super) fn extension_of(name: &str) -> &str {
    name.rfind('.')
        .filter(|&i| i + 1 < name.len())
        .map_or("", |i| &name[i..])
}

pub(super) struct Subject<'a> {
    pub(super) info: &'a DirEntryInfo,
    pub(super) rel: &'a str,
    pub(super) native_rel: &'a Path,
    pub(super) name: &'a str,
    pub(super) root: &'a Path,
    pub(super) empty: bool,
    pub(super) prefix: Option<&'a str>,
}
impl Subject<'_> {
    pub(super) fn mtime(&self) -> i64 {
        entry_mtime(self.info)
    }
    pub(super) fn kind(&self, k: &str) -> bool {
        entry_kind_matches(self.info, k)
    }
    pub(super) fn extension(&self) -> &str {
        extension_of(self.name)
    }
    pub(super) fn shell_path(&self) -> String {
        let base = self.prefix.unwrap_or(".");
        if self.rel.is_empty() {
            base.into()
        } else {
            format!(
                "{}{sep}{}",
                base,
                self.rel,
                sep = if base.ends_with('/') { "" } else { "/" }
            )
        }
    }
}
pub(super) enum Expr {
    All(Vec<Self>),
    Any(Vec<Self>),
    Not(Box<Self>),
    Text(String, Filter),
    Range(String, Option<i64>, Option<i64>),
    Kind(String),
    Empty,
}
impl Expr {
    pub(super) fn compile(p: &Predicate, ps_regex_compat: bool) -> Result<Self> {
        Ok(match p {
            Predicate::All { terms } => Self::All(
                terms
                    .iter()
                    .map(|t| Self::compile(t, ps_regex_compat))
                    .collect::<Result<_>>()?,
            ),
            Predicate::Any { terms } => Self::Any(
                terms
                    .iter()
                    .map(|t| Self::compile(t, ps_regex_compat))
                    .collect::<Result<_>>()?,
            ),
            Predicate::Not { term } => Self::Not(Box::new(Self::compile(term, ps_regex_compat)?)),
            Predicate::Text {
                field,
                filter,
                regex,
                exact,
            } => Self::Text(
                field.clone(),
                Filter::build(
                    filter,
                    *regex,
                    exact.as_deref(),
                    ps_regex_compat,
                    ps_regex_compat,
                )?,
            ),
            Predicate::Range { field, min, max } => Self::Range(field.clone(), *min, *max),
            Predicate::Kind { value } => Self::Kind(value.clone()),
            Predicate::Empty => Self::Empty,
        })
    }
    pub(super) fn needs_empty(&self) -> bool {
        match self {
            Self::Empty => true,
            Self::Not(e) => e.needs_empty(),
            Self::All(v) | Self::Any(v) => v.iter().any(Self::needs_empty),
            _ => false,
        }
    }
    pub(super) fn needs_text(&self) -> bool {
        match self {
            Self::Text(_, _) => true,
            Self::Not(e) => e.needs_text(),
            Self::All(v) | Self::Any(v) => v.iter().any(Self::needs_text),
            _ => false,
        }
    }
    #[cfg(not(windows))]
    pub(super) fn needs_metadata(&self) -> bool {
        match self {
            Self::Range(_, _, _) | Self::Empty => true,
            Self::Not(e) => e.needs_metadata(),
            Self::All(v) | Self::Any(v) => v.iter().any(Self::needs_metadata),
            _ => false,
        }
    }
    #[cfg(windows)]
    pub(super) fn needs_path(&self) -> bool {
        match self {
            Self::Text(field, _) => !matches!(field.as_str(), "name" | "extension" | "basename"),
            Self::Not(e) => e.needs_path(),
            Self::All(v) | Self::Any(v) => v.iter().any(Self::needs_path),
            _ => false,
        }
    }
    pub(super) fn matches(&self, s: &Subject) -> Result<bool> {
        Ok(match self {
            Self::All(v) => {
                for e in v {
                    if !e.matches(s)? {
                        return Ok(false);
                    }
                }
                true
            }
            Self::Any(v) => {
                for e in v {
                    if e.matches(s)? {
                        return Ok(true);
                    }
                }
                false
            }
            Self::Not(e) => !e.matches(s)?,
            Self::Kind(k) => s.kind(k),
            Self::Empty => s.empty,
            Self::Range(field, min, max) => {
                let n = match field.as_str() {
                    "mtime" => s.mtime(),
                    "length" if s.info.is_dir => return Ok(false),
                    _ => s.info.logical_size as i64,
                };
                min.is_none_or(|v| n >= v) && max.is_none_or(|v| n <= v)
            }
            Self::Text(field, f) => match field.as_str() {
                "name" => f.matches(s.name)?,
                "extension" => f.matches(s.extension())?,
                "basename" => {
                    let base = if s.info.is_dir {
                        s.name
                    } else {
                        let ext = s.extension();
                        &s.name[..s.name.len() - ext.len()]
                    };
                    f.matches(base)?
                }
                "path" => f.matches(s.rel)?,
                "shell_path" => f.matches(&s.shell_path())?,
                "fullname" => f.matches(&s.root.join(s.native_rel).to_string_lossy())?,
                "directoryname" => {
                    if s.info.is_dir {
                        false
                    } else if let Some(p) = s.root.join(s.native_rel).parent() {
                        f.matches(&p.to_string_lossy())?
                    } else {
                        false
                    }
                }
                _ => false,
            },
        })
    }
}
