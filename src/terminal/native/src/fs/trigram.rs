use std::cell::RefCell;
use std::collections::{BTreeMap, HashSet};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use regex_syntax::hir::{Class, Hir, HirKind};

pub const MAX_INDEXED_FILE_BYTES: u64 = 2 * 1024 * 1024;
pub const MAX_TRIGRAM_MEMORY_BYTES: usize = 192 * 1024 * 1024;
pub const BINARY_PREFIX: usize = 8192;

pub fn binary(bytes: &[u8]) -> bool {
    memchr::memchr(0, &bytes[..bytes.len().min(BINARY_PREFIX)]).is_some()
}

fn key(bytes: &[u8]) -> u32 {
    (u32::from(bytes[0].to_ascii_lowercase()) << 16)
        | (u32::from(bytes[1].to_ascii_lowercase()) << 8)
        | u32::from(bytes[2].to_ascii_lowercase())
}

fn trigrams(bytes: &[u8]) -> Box<[u32]> {
    let mut grams = if bytes.len() < 8192 {
        bytes.windows(3).map(key).collect::<Vec<_>>()
    } else {
        // Reuse a 24-bit membership bitmap per indexing worker. Only clear
        // words touched by this document, and only sort distinct trigrams.
        thread_local! { static SEEN: RefCell<Vec<u64>> = RefCell::new(vec![0; 1 << 18]); }
        SEEN.with_borrow_mut(|seen| {
            let mut grams = Vec::new();
            for k in bytes.windows(3).map(key) {
                let word = &mut seen[(k >> 6) as usize];
                let bit = 1 << (k & 63);
                if *word & bit == 0 {
                    *word |= bit;
                    grams.push(k);
                }
            }
            for k in &grams {
                seen[(*k >> 6) as usize] = 0;
            }
            grams
        })
    };
    grams.sort_unstable();
    grams.dedup();
    grams.into_boxed_slice()
}

pub enum Document {
    Binary,
    Unindexed,
    Indexed(Box<[u32]>),
}

impl Document {
    pub fn from_bytes(bytes: &[u8]) -> Self {
        if binary(bytes) {
            Self::Binary
        } else if bytes.len() as u64 > MAX_INDEXED_FILE_BYTES {
            Self::Unindexed
        } else {
            Self::Indexed(trigrams(bytes))
        }
    }
}

impl<T: AsRef<[u8]>> From<T> for Document {
    fn from(bytes: T) -> Self {
        Self::from_bytes(bytes.as_ref())
    }
}

#[derive(Debug, PartialEq)]
pub enum TrigramExpr {
    All(Vec<Self>),
    Any(Vec<Self>),
    Trigram(u32),
    Unknown,
}

#[derive(Debug, PartialEq)]
pub enum QueryPlan {
    FullScan,
    Narrow(TrigramExpr),
}

use TrigramExpr::*;

fn combine(mut parts: Vec<TrigramExpr>, all: bool) -> TrigramExpr {
    if all {
        parts.retain(|x| *x != Unknown);
    } else if parts.contains(&Unknown) {
        return Unknown;
    }
    match parts.len() {
        0 => Unknown,
        1 => parts.pop().unwrap(),
        _ if all => All(parts),
        _ => Any(parts),
    }
}

fn literal_expr(bytes: &[u8]) -> TrigramExpr {
    combine(trigrams(bytes).iter().copied().map(Trigram).collect(), true)
}

// A case-folded HIR class can represent one ASCII byte in the index. Keep
// Unicode folds such as K/K and S/ſ unknown unless the HIR requires them.
fn ascii_class(class: &Class) -> Option<u8> {
    let mut byte = None;
    let mut range = |start: u32, end: u32| {
        if start != end || end > 127 {
            return None;
        }
        let folded = (start as u8).to_ascii_lowercase();
        if byte.is_some_and(|b| b != folded) {
            return None;
        }
        byte = Some(folded);
        Some(())
    };
    match class {
        Class::Unicode(c) => {
            for r in c.iter() {
                range(r.start() as u32, r.end() as u32)?;
            }
        }
        Class::Bytes(c) => {
            for r in c.iter() {
                range(r.start().into(), r.end().into())?;
            }
        }
    }
    byte
}

fn expression(hir: &Hir) -> TrigramExpr {
    match hir.kind() {
        HirKind::Literal(lit) => literal_expr(&lit.0),
        HirKind::Concat(children) => {
            let mut terms = Vec::new();
            let mut run = Vec::new();
            for child in children {
                match child.kind() {
                    HirKind::Literal(lit) => run.extend_from_slice(&lit.0),
                    HirKind::Look(_) | HirKind::Empty => {}
                    HirKind::Class(c) if ascii_class(c).is_some() => {
                        run.push(ascii_class(c).unwrap())
                    }
                    _ => {
                        if run.len() >= 3 {
                            terms.push(literal_expr(&run));
                        }
                        run.clear();
                        terms.push(expression(child));
                    }
                }
            }
            if run.len() >= 3 {
                terms.push(literal_expr(&run));
            }
            combine(terms, true)
        }
        HirKind::Alternation(children) => combine(children.iter().map(expression).collect(), false),
        HirKind::Capture(c) => expression(&c.sub),
        HirKind::Repetition(r) if r.min >= 1 => expression(&r.sub),
        _ => Unknown,
    }
}

pub fn plan_query(pattern: &str, literal: bool, ignore_case: bool) -> QueryPlan {
    let expr = if literal && !ignore_case {
        literal_expr(pattern.as_bytes())
    } else {
        let escaped;
        let source = if literal {
            escaped = regex_syntax::escape(pattern);
            &escaped
        } else {
            pattern
        };
        regex_syntax::ParserBuilder::new()
            .utf8(false)
            .case_insensitive(ignore_case)
            .build()
            .parse(source)
            .map(|hir| expression(&hir))
            .unwrap_or(Unknown)
    };
    if expr == Unknown {
        QueryPlan::FullScan
    } else {
        QueryPlan::Narrow(expr)
    }
}

#[derive(Debug, PartialEq)]
pub enum CandidateSet {
    All,
    Docs(Vec<u32>),
}

// Charge vector *capacity*, both directions of the index, and a conservative
// allowance for B-tree nodes (including the first, partially filled node).
const NODE_ENTRY: usize = 128;
const FIRST_NODE: usize = 512;

pub struct TrigramIndex {
    postings: BTreeMap<u32, Vec<u32>>,
    docs: BTreeMap<u32, Box<[u32]>>,
    pub unindexed_text_docs: HashSet<u32>,
    binary_docs: HashSet<u32>,
    pub bytes: usize,
    budget: usize,
    shared_bytes: Arc<AtomicUsize>,
}

impl Default for TrigramIndex {
    fn default() -> Self {
        Self {
            postings: Default::default(),
            docs: Default::default(),
            unindexed_text_docs: Default::default(),
            binary_docs: Default::default(),
            bytes: 0,
            budget: MAX_TRIGRAM_MEMORY_BYTES,
            shared_bytes: Default::default(),
        }
    }
}

fn growth(p: &[u32], capacity: usize) -> usize {
    if p.len() == capacity {
        capacity.max(1)
    } else {
        0
    }
}

impl TrigramIndex {
    pub fn sharing(shared: Arc<AtomicUsize>) -> Self {
        let mut index = Self::default();
        index.shared_bytes = shared;
        index
    }

    // The parallel builder can compute the fingerprint before taking the tree
    // lock. Write-through callers can also pass bytes directly.
    pub fn add_doc(&mut self, id: u32, doc: impl Into<Document>) {
        self.remove_doc(id);
        let grams = match doc.into() {
            Document::Indexed(grams) => grams,
            Document::Binary => {
                self.binary_docs.insert(id);
                return;
            }
            Document::Unindexed => {
                self.unindexed_text_docs.insert(id);
                return;
            }
        };
        let mut cost =
            NODE_ENTRY + grams.len() * 4 + usize::from(self.docs.is_empty()) * FIRST_NODE;
        if !grams.is_empty() && self.postings.is_empty() {
            cost += FIRST_NODE;
        }
        for g in &grams {
            cost += match self.postings.get(g) {
                Some(p) => 4 * growth(p, p.capacity()),
                None => NODE_ENTRY + 4,
            };
            if self.bytes + cost > self.budget {
                break;
            }
        }
        if self
            .shared_bytes
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |used| {
                (used + cost <= self.budget).then_some(used + cost)
            })
            .is_err()
        {
            self.unindexed_text_docs.insert(id);
            return;
        }
        for g in &grams {
            let posting = self.postings.entry(*g).or_default();
            let extra = growth(posting, posting.capacity());
            if extra > 0 {
                posting.reserve_exact(extra);
            }
            let pos = posting.partition_point(|&p| p < id);
            posting.insert(pos, id);
        }
        self.docs.insert(id, grams);
        self.bytes += cost;
    }

    pub fn remove_doc(&mut self, id: u32) {
        self.unindexed_text_docs.remove(&id);
        self.binary_docs.remove(&id);
        let Some(grams) = self.docs.remove(&id) else {
            return;
        };
        let previous = self.bytes;
        self.bytes -= NODE_ENTRY + grams.len() * 4 + usize::from(self.docs.is_empty()) * FIRST_NODE;
        let had_postings = !grams.is_empty();
        for g in grams {
            let p = self.postings.get_mut(&g).unwrap();
            let old_cap = p.capacity();
            p.remove(p.binary_search(&id).unwrap());
            if p.is_empty() {
                self.postings.remove(&g);
                self.bytes -= NODE_ENTRY + 4 * old_cap;
            } else if p.len() <= old_cap / 2 {
                p.shrink_to_fit();
                self.bytes -= 4 * (old_cap - p.capacity());
            }
        }
        if had_postings && self.postings.is_empty() {
            self.bytes -= FIRST_NODE;
        }
        self.shared_bytes
            .fetch_sub(previous - self.bytes, Ordering::Relaxed);
    }

    fn estimate(&self, expr: &TrigramExpr) -> usize {
        match expr {
            Trigram(k) => self.postings.get(k).map_or(0, Vec::len),
            All(terms) => terms.iter().map(|e| self.estimate(e)).min().unwrap_or(0),
            Any(terms) => terms
                .iter()
                .map(|e| self.estimate(e))
                .fold(0, usize::saturating_add),
            Unknown => usize::MAX,
        }
    }
    fn evaluate(&self, expr: &TrigramExpr) -> Vec<u32> {
        match expr {
            Trigram(k) => self.postings.get(k).cloned().unwrap_or_default(),
            All(terms) => {
                let mut order: Vec<_> = terms.iter().collect();
                order.sort_unstable_by_key(|e| self.estimate(e));
                let mut docs = self.evaluate(order[0]);
                for term in &order[1..] {
                    if docs.is_empty() {
                        break;
                    }
                    if let Trigram(k) = term {
                        intersect(&mut docs, self.postings.get(k).map_or(&[], Vec::as_slice));
                    } else {
                        intersect(&mut docs, &self.evaluate(term));
                    }
                }
                docs
            }
            Any(terms) => terms
                .iter()
                .map(|e| self.evaluate(e))
                .reduce(|a, b| union(&a, &b))
                .unwrap_or_default(),
            Unknown => unreachable!("unknown terms are simplified before evaluation"),
        }
    }

    pub fn query_candidates(&self, plan: &QueryPlan) -> CandidateSet {
        match plan {
            QueryPlan::FullScan => CandidateSet::All,
            QueryPlan::Narrow(expr) => {
                let mut fallback: Vec<_> = self.unindexed_text_docs.iter().copied().collect();
                fallback.sort_unstable();
                CandidateSet::Docs(union(&self.evaluate(expr), &fallback))
            }
        }
    }
    pub fn is_binary(&self, id: u32) -> bool {
        self.binary_docs.contains(&id)
    }
}

impl Drop for TrigramIndex {
    fn drop(&mut self) {
        self.shared_bytes.fetch_sub(self.bytes, Ordering::Relaxed);
    }
}

fn intersect(left: &mut Vec<u32>, right: &[u32]) {
    let mut i = 0;
    left.retain(|&id| {
        while i < right.len() && right[i] < id {
            i += 1;
        }
        right.get(i) == Some(&id)
    });
}

fn union(left: &[u32], right: &[u32]) -> Vec<u32> {
    let mut out = Vec::with_capacity(left.len() + right.len());
    let (mut a, mut b) = (0, 0);
    while a < left.len() && b < right.len() {
        let next = left[a].min(right[b]);
        out.push(next);
        a += usize::from(left[a] == next);
        b += usize::from(right[b] == next);
    }
    out.extend_from_slice(&left[a..]);
    out.extend_from_slice(&right[b..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn literal_regex_alternation_required_repetition_and_unknown_branches() {
        let mut index = TrigramIndex::default();
        for (id, bytes) in [
            (1, &b"Alpha foo"[..]),
            (5, b"ALPHA bar"),
            (9, b"bee foo"),
            (11, b"irrelevant"),
        ] {
            index.add_doc(id, bytes);
        }
        let candidates = |p, literal, fold| index.query_candidates(&plan_query(p, literal, fold));
        assert_eq!(
            candidates("alp", true, false),
            CandidateSet::Docs(vec![1, 5])
        );
        assert_eq!(
            candidates("ALPHA", true, true),
            CandidateSet::Docs(vec![1, 5])
        );
        assert_eq!(
            candidates(r"(?:alpha|bee).*(?:foo)+", false, false),
            CandidateSet::Docs(vec![1, 9])
        );
        assert_eq!(
            candidates(r"^(alpha)?bar$", false, false),
            CandidateSet::Docs(vec![5])
        );
        assert_eq!(candidates(r"alpha|.", false, false), CandidateSet::All);
        assert_eq!(candidates(r"(foo)*", false, false), CandidateSet::All);
        assert_eq!(candidates("ab", true, false), CandidateSet::All);
        assert_eq!(
            candidates(r"alpha\b", false, false),
            CandidateSet::Docs(vec![1, 5])
        );
    }

    #[test]
    fn every_exact_unicode_or_inline_fold_survives_planning() {
        let mut index = TrigramIndex::default();
        let words = [
            "aKc", "aſc", "ſſſ", "ÉCOLE", "abc", "BAr", "BAZ", "αβγ", "foo123", "a.b", "FOOBAR",
        ];
        for (id, text) in words.iter().enumerate() {
            index.add_doc(id as u32, text.as_bytes());
        }
        for (pat, literal, fold) in [
            ("akc", true, true),
            ("asc", true, true),
            ("sss", true, true),
            ("école", true, true),
            ("(?i:akc|bar|baz)", false, false),
            ("(?:αβγ|foo)[0-9]*", false, false),
            ("a.b", true, false),
            ("(?i)fooBAR", false, false),
            ("a.b", false, true),
        ] {
            let source = if literal {
                regex::escape(pat)
            } else {
                pat.to_owned()
            };
            let re = regex::bytes::RegexBuilder::new(&source)
                .case_insensitive(fold)
                .build()
                .unwrap();
            let candidates = index.query_candidates(&plan_query(pat, literal, fold));
            for (id, text) in words
                .iter()
                .enumerate()
                .filter(|(_, s)| re.is_match(s.as_bytes()))
            {
                assert!(
                    matches!(&candidates, CandidateSet::All)
                        || matches!(&candidates,CandidateSet::Docs(ids) if ids.contains(&(id as u32))),
                    "{pat} missed {text}"
                );
            }
        }
    }

    #[test]
    fn budget_overflow_oversize_binary_and_removal_never_lose_text() {
        let mut index = TrigramIndex::default();
        index.budget = 2200;
        index.add_doc(8, b"Needle");
        assert!(!index.unindexed_text_docs.contains(&8));
        let charged = index.bytes;
        index.add_doc(2, b"a large alphabet of other unique trigrams");
        assert!(index.unindexed_text_docs.contains(&2));
        let mut huge = vec![b'x'; MAX_INDEXED_FILE_BYTES as usize + 1];
        index.add_doc(3, &huge);
        huge[8191] = 0;
        index.add_doc(4, &huge);
        assert!(index.is_binary(4));
        assert_eq!(index.bytes, charged);
        assert_eq!(
            index.query_candidates(&plan_query("needle", true, false)),
            CandidateSet::Docs(vec![2, 3, 8])
        );
        index.remove_doc(8);
        assert_eq!(index.bytes, 0);
        index.add_doc(2, b"abc");
        assert!(!index.unindexed_text_docs.contains(&2));
        index.add_doc(3, b"def");
        index.remove_doc(4);
        assert!(!index.is_binary(4));
        assert_eq!(
            index.query_candidates(&plan_query("abc", true, false)),
            CandidateSet::Docs(vec![2])
        );
        index.remove_doc(2);
        index.remove_doc(3);
        assert_eq!(index.bytes, 0);
    }

    #[test]
    fn postings_stay_sorted_through_replacement_growth_and_shrinkage() {
        let mut index = TrigramIndex::default();
        for i in (0..128).rev() {
            index.add_doc(i, b"abcabc");
        }
        for i in (0..128).step_by(2) {
            index.add_doc(i, b"def");
        }
        let odd: Vec<_> = (1..128).step_by(2).collect();
        assert_eq!(
            index.query_candidates(&plan_query("ABC", true, false)),
            CandidateSet::Docs(odd)
        );
        for i in 0..128 {
            index.remove_doc(i);
        }
        assert_eq!(index.bytes, 0);
        assert!(index.postings.is_empty() && index.docs.is_empty());
    }

    #[test]
    fn workspaces_share_the_cap_and_eviction_releases_the_reservation() {
        let used = Arc::new(AtomicUsize::new(0));
        let mut a = TrigramIndex::sharing(used.clone());
        let mut b = TrigramIndex::sharing(used.clone());
        a.budget = 2200;
        b.budget = 2200;
        a.add_doc(1, b"needle");
        b.add_doc(1, b"needle");
        assert!(b.unindexed_text_docs.contains(&1) && b.bytes == 0);
        assert_eq!(a.bytes, used.load(Ordering::Relaxed));
        drop(a);
        b.add_doc(1, b"needle");
        assert!(!b.unindexed_text_docs.contains(&1));
        drop(b);
        assert_eq!(used.load(Ordering::Relaxed), 0);
    }
}
