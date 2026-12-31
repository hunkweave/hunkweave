//! Repository facts for the start screen. Everything here only reads git.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use crate::git::{DiffScope, RepoInput, resolve_full_diff_args};
use crate::types::{CoreError, HunkLedger, NoiseClass};
use serde::{Deserialize, Serialize};

pub const RECENT_COMMIT_LIMIT: usize = 30;

fn git(root: &Path, args: &[&str]) -> Result<Output, CoreError> {
    Command::new("git")
        .arg("-C")
        .arg(root)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .output()
        .map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                CoreError::Other("git was not found on PATH".to_string())
            } else {
                CoreError::Io(err)
            }
        })
}

fn git_stdout(root: &Path, args: &[&str]) -> Option<String> {
    let out = git(root, args).ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn valid_rev(rev: &str) -> bool {
    !rev.is_empty() && !rev.starts_with('-') && !rev.chars().any(char::is_whitespace)
}

/// The canonical git toplevel containing `path`.
pub fn repo_toplevel(path: &Path) -> Result<PathBuf, CoreError> {
    // One message for files, missing paths and plain folders: no path-type oracle.
    let not_repo = || CoreError::InvalidConfig(format!("not a git repository: {}", path.display()));
    if !path.is_dir() {
        return Err(not_repo());
    }
    let top = git_stdout(path, &["rev-parse", "--show-toplevel"]).ok_or_else(not_repo)?;
    Ok(std::fs::canonicalize(&top).unwrap_or_else(|_| PathBuf::from(top)))
}

pub fn derive_repo_slug(root: &Path) -> String {
    let raw = root.file_name().and_then(|n| n.to_str()).unwrap_or("repo");
    sanitize_slug(raw)
}

pub fn sanitize_slug(raw: &str) -> String {
    let mut slug = String::with_capacity(raw.len());
    let mut last_dash = false;
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            slug.push(ch);
            last_dash = false;
        } else if !last_dash && !slug.is_empty() {
            slug.push('-');
            last_dash = true;
        }
    }
    while slug.ends_with('-') {
        slug.pop();
    }
    if slug.is_empty() {
        "repo".to_string()
    } else {
        slug
    }
}

pub fn disambiguate_slug(base: &str, used: &mut HashSet<String>) -> String {
    if used.insert(base.to_string()) {
        return base.to_string();
    }
    let mut suffix = 2usize;
    loop {
        let candidate = format!("{base}-{suffix}");
        if used.insert(candidate.clone()) {
            return candidate;
        }
        suffix += 1;
    }
}

pub fn current_branch(root: &Path) -> Option<String> {
    git_stdout(root, &["symbolic-ref", "--short", "HEAD"]).filter(|s| !s.is_empty())
}

fn verify_ref(root: &Path, rev: &str) -> bool {
    if rev.is_empty()
        || rev.starts_with('-')
        || rev.contains('\0')
        || rev.chars().any(char::is_whitespace)
        || rev.chars().any(char::is_control)
    {
        return false;
    }
    git(
        root,
        &["rev-parse", "--verify", "--quiet", "--end-of-options", rev],
    )
    .is_ok_and(|out| out.status.success())
}

/// `origin/HEAD`, then `main`, `master`, `origin/main`, `origin/master`.
pub fn default_base_branch(root: &Path) -> Option<String> {
    if let Some(sym) = git_stdout(
        root,
        &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
    ) && !sym.is_empty()
        && verify_ref(root, &sym)
    {
        return Some(sym);
    }
    for (full_ref, short_name) in [
        ("refs/heads/main", "main"),
        ("refs/heads/master", "master"),
        ("refs/remotes/origin/main", "origin/main"),
        ("refs/remotes/origin/master", "origin/master"),
    ] {
        if verify_ref(root, full_ref) {
            return Some(short_name.to_string());
        }
    }
    None
}

/// Dirty tree → uncommitted; else this branch vs the default branch; else the last commit.
pub fn detect_default_scope(root: &Path) -> Result<DiffScope, CoreError> {
    if !root.is_dir() {
        return Err(CoreError::NotFound(format!(
            "repository root does not exist: {}",
            root.display()
        )));
    }
    let status = git(root, &["status", "--porcelain"])?;
    if !status.status.success() {
        let stderr = String::from_utf8_lossy(&status.stderr).trim().to_string();
        return Err(CoreError::Git(format!("git status failed: {stderr}")));
    }
    if !status.stdout.is_empty() {
        return Ok(DiffScope::WorkingTree { staged_only: false });
    }
    if let Some(base) = default_base_branch(root) {
        return Ok(DiffScope::Range(format!("{base}...HEAD")));
    }
    if verify_ref(root, "HEAD~1") {
        return Ok(DiffScope::Range("HEAD~1..HEAD".to_string()));
    }
    Ok(DiffScope::WorkingTree { staged_only: false })
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct WorkingState {
    pub staged: usize,
    pub unstaged: usize,
    pub untracked: usize,
}

pub fn working_state(root: &Path) -> Result<WorkingState, CoreError> {
    let out = git(root, &["status", "--porcelain=v1", "-z"])?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(CoreError::Git(format!("git status failed: {stderr}")));
    }
    let mut state = WorkingState::default();
    let mut entries = out.stdout.split(|b| *b == 0);
    while let Some(entry) = entries.next() {
        if entry.len() < 3 {
            continue;
        }
        let (x, y) = (entry[0], entry[1]);
        if x == b'?' {
            state.untracked += 1;
            continue;
        }
        if x != b' ' {
            state.staged += 1;
        }
        if y != b' ' {
            state.unstaged += 1;
        }
        // A rename's original path follows as its own field, however short.
        if matches!(x, b'R' | b'C') || matches!(y, b'R' | b'C') {
            entries.next();
        }
    }
    Ok(state)
}

pub fn branches(root: &Path) -> Vec<String> {
    git_stdout(
        root,
        &[
            "for-each-ref",
            "--count=200",
            "--format=%(refname)",
            "refs/heads",
            "refs/remotes",
        ],
    )
    .map(|s| {
        // Full names: `refname:short` turns `refs/remotes/origin/HEAD` into a bare `origin`.
        s.lines()
            .map(str::trim)
            .filter(|l| !l.ends_with("/HEAD"))
            .filter_map(|l| {
                l.strip_prefix("refs/heads/")
                    .or_else(|| l.strip_prefix("refs/remotes/"))
            })
            .filter(|l| !l.is_empty())
            .map(str::to_string)
            .collect()
    })
    .unwrap_or_default()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct CommitSummary {
    pub sha: String,
    pub short_sha: String,
    pub subject: String,
    pub author: String,
    pub unix_time: i64,
    #[serde(default)]
    pub refs: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct CommitPage {
    pub commits: Vec<CommitSummary>,
    pub has_more: bool,
}

fn parse_commit_refs(raw: &str) -> Vec<String> {
    raw.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.strip_prefix("tag: ").unwrap_or(s).to_string())
        .collect()
}

fn parse_commit_log(out: &str) -> Vec<CommitSummary> {
    out.lines()
        .filter_map(|line| {
            let mut parts = line.split('\u{1f}');
            let sha = parts.next()?.to_string();
            let short_sha = parts.next()?.to_string();
            let subject = parts.next()?.to_string();
            let author = parts.next()?.to_string();
            let unix_time = parts.next()?.parse().unwrap_or(0);
            let refs = parts.next().map(parse_commit_refs).unwrap_or_default();
            Some(CommitSummary {
                sha,
                short_sha,
                subject,
                author,
                unix_time,
                refs,
            })
        })
        .collect()
}

const COMMIT_LOG_FORMAT: &str = "--format=%H%x1f%h%x1f%s%x1f%an%x1f%ct%x1f%D";

pub fn recent_commits(root: &Path, limit: usize) -> Vec<CommitSummary> {
    let count = format!("-n{}", limit.max(1));
    let Some(out) = git_stdout(root, &["log", &count, COMMIT_LOG_FORMAT]) else {
        return Vec::new();
    };
    parse_commit_log(&out)
}

/// Paginated, optionally filtered commit list for dynamic range selection.
pub fn list_commits_page(
    root: &Path,
    query: Option<&str>,
    offset: usize,
    limit: usize,
) -> CommitPage {
    let clamped = limit.clamp(1, 100);
    let fetch = clamped + 1;
    let count_arg = format!("-n{fetch}");
    let skip_arg = format!("--skip={offset}");
    let trimmed = query.map(str::trim).filter(|q| !q.is_empty());

    let mut parsed = if let Some(q) = trimmed {
        let grep_arg = format!("--grep={q}");
        let mut args = vec![
            "log",
            &count_arg,
            &skip_arg,
            "--regexp-ignore-case",
            "--fixed-strings",
            &grep_arg,
            COMMIT_LOG_FORMAT,
        ];
        // Also search author names with a simple combined check if grep returns nothing.
        let mut rows = git_stdout(root, &args)
            .map(|out| parse_commit_log(&out))
            .unwrap_or_default();

        if rows.is_empty() && offset == 0 {
            let author_arg = format!("--author={q}");
            args[5] = &author_arg;
            rows = git_stdout(root, &args)
                .map(|out| parse_commit_log(&out))
                .unwrap_or_default();
        }

        if rows.is_empty()
            && offset == 0
            && (4..=40).contains(&q.len())
            && q.chars().all(|c| c.is_ascii_hexdigit())
            && verify_ref(root, q)
        {
            rows = git_stdout(root, &["log", "-n1", COMMIT_LOG_FORMAT, "--end-of-options", q])
                .map(|out| parse_commit_log(&out))
                .unwrap_or_default();
        }

        rows
    } else {
        git_stdout(root, &["log", &count_arg, &skip_arg, COMMIT_LOG_FORMAT])
            .map(|out| parse_commit_log(&out))
            .unwrap_or_default()
    };

    let has_more = parsed.len() > clamped;
    parsed.truncate(clamped);
    CommitPage {
        commits: parsed,
        has_more,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum UncommittedPart {
    All,
    Staged,
    Unstaged,
}

fn yes() -> bool {
    true
}

/// What the start screen sends for one repository's scope.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ScopeChoice {
    Uncommitted {
        part: UncommittedPart,
        #[serde(default = "yes")]
        untracked: bool,
    },
    Branch {
        base: String,
        #[serde(default)]
        include_uncommitted: bool,
    },
    Recent {
        oldest: String,
        #[serde(default)]
        include_uncommitted: bool,
    },
    Custom {
        range: String,
        #[serde(default)]
        include_uncommitted: bool,
    },
}

fn range_or_with_uncommitted(range: String, include_uncommitted: bool) -> DiffScope {
    if include_uncommitted {
        DiffScope::RangePlusWorkingTree(range)
    } else {
        DiffScope::Range(range)
    }
}

impl ScopeChoice {
    /// The diff scope and the `exclude_untracked` flag for `root`.
    pub fn to_scope(&self, root: &Path) -> Result<(DiffScope, bool), CoreError> {
        let invalid = |what: &str| CoreError::InvalidConfig(format!("invalid {what}"));
        Ok(match self {
            Self::Uncommitted { part, untracked } => match part {
                UncommittedPart::All => (DiffScope::WorkingTree { staged_only: false }, !untracked),
                UncommittedPart::Staged => (DiffScope::WorkingTree { staged_only: true }, false),
                UncommittedPart::Unstaged => (DiffScope::Unstaged, !untracked),
            },
            Self::Branch {
                base,
                include_uncommitted,
            } => {
                let base = base.trim();
                if !valid_rev(base) || base.contains("..") {
                    return Err(invalid("base branch"));
                }
                (
                    range_or_with_uncommitted(format!("{base}...HEAD"), *include_uncommitted),
                    false,
                )
            }
            Self::Recent {
                oldest,
                include_uncommitted,
            } => {
                let oldest = oldest.trim();
                let hex = (7..=64).contains(&oldest.len())
                    && oldest.chars().all(|c| c.is_ascii_hexdigit());
                if !hex || !verify_ref(root, &format!("{oldest}^{{commit}}")) {
                    return Err(invalid("commit"));
                }
                let parent = git_stdout(
                    root,
                    &["rev-parse", "--verify", "--quiet", &format!("{oldest}^")],
                );
                let base = match parent.filter(|p| !p.is_empty()) {
                    Some(parent) => parent,
                    None => crate::git::empty_tree_oid(root)?,
                };
                (
                    range_or_with_uncommitted(format!("{base}..HEAD"), *include_uncommitted),
                    false,
                )
            }
            Self::Custom {
                range,
                include_uncommitted,
            } => {
                let range = range.trim();
                if !valid_rev(range) {
                    return Err(invalid("range"));
                }
                (
                    range_or_with_uncommitted(range.to_string(), *include_uncommitted),
                    false,
                )
            }
        })
    }

    /// Best-effort reverse mapping, for preselecting and labelling saved selections.
    pub fn from_scope(scope: &DiffScope, exclude_untracked: bool) -> Self {
        match scope {
            DiffScope::WorkingTree { staged_only: true } => Self::Uncommitted {
                part: UncommittedPart::Staged,
                untracked: true,
            },
            DiffScope::WorkingTree { staged_only: false } => Self::Uncommitted {
                part: UncommittedPart::All,
                untracked: !exclude_untracked,
            },
            DiffScope::Unstaged => Self::Uncommitted {
                part: UncommittedPart::Unstaged,
                untracked: !exclude_untracked,
            },
            DiffScope::Range(r) | DiffScope::RangePlusWorkingTree(r) => {
                let include_uncommitted = matches!(scope, DiffScope::RangePlusWorkingTree(_));
                match r.strip_suffix("...HEAD") {
                    Some(base) if !base.is_empty() && !base.contains("..") => Self::Branch {
                        base: base.to_string(),
                        include_uncommitted,
                    },
                    _ => Self::Custom {
                        range: r.clone(),
                        include_uncommitted,
                    },
                }
            }
            DiffScope::CommitRefs { base_sha, head_sha } => Self::Custom {
                range: format!("{base_sha}..{head_sha}"),
                include_uncommitted: false,
            },
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct DiffSize {
    pub files: usize,
    pub added: usize,
    pub removed: usize,
}

/// Untracked bytes read for line counts per row count; files past it count as 0 lines.
pub const QUICK_UNTRACKED_BYTES: u64 = 32 * 1024 * 1024;
const BINARY_SNIFF_BYTES: usize = 8000;

/// Files and added/removed lines for a row, from `git diff --numstat` and the untracked
/// list, without building the ledger. Matches [`ledger_size`] except past
/// [`QUICK_UNTRACKED_BYTES`]; the hand-written/generated split needs the full preview.
pub fn quick_size(repo: &RepoInput) -> Result<DiffSize, CoreError> {
    let root = repo_toplevel(&repo.root)?;
    let revs = resolve_full_diff_args(&root, &repo.scope)?;
    let mut args = vec![
        "diff",
        "--numstat",
        "-z",
        "--find-renames",
        "--no-ext-diff",
        "--no-textconv",
    ];
    args.extend(revs.iter().map(String::as_str));
    args.push("--");
    let out = git(&root, &args)?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(CoreError::Git(format!("git diff failed: {stderr}")));
    }
    let (mut size, tracked) = parse_numstat_z(&out.stdout);

    let with_untracked = matches!(
        repo.scope,
        DiffScope::WorkingTree { staged_only: false }
            | DiffScope::Unstaged
            | DiffScope::RangePlusWorkingTree(_)
    ) && !repo.exclude_untracked;
    if with_untracked {
        let out = git(&root, &["ls-files", "--others", "--exclude-standard", "-z"])?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(CoreError::Git(format!("git ls-files failed: {stderr}")));
        }
        let mut budget = QUICK_UNTRACKED_BYTES;
        for raw in out.stdout.split(|b| *b == 0).filter(|p| !p.is_empty()) {
            let rel = String::from_utf8_lossy(raw).to_string();
            if tracked.contains(&rel) {
                continue;
            }
            let Ok(meta) = std::fs::symlink_metadata(root.join(&rel)) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                size.files += 1;
                size.added += 1;
            } else if meta.file_type().is_file() {
                size.files += 1;
                if meta.len() <= budget {
                    budget -= meta.len();
                    size.added += untracked_lines(&root.join(&rel));
                }
            }
        }
    }
    Ok(size)
}

/// Same rules as the core's untracked reader: NUL in the first 8000 bytes or invalid
/// UTF-8 is binary (0 lines).
fn untracked_lines(path: &Path) -> usize {
    let Ok(bytes) = std::fs::read(path) else {
        return 0;
    };
    if bytes.iter().take(BINARY_SNIFF_BYTES).any(|&b| b == 0) {
        return 0;
    }
    std::str::from_utf8(&bytes).map_or(0, |text| text.lines().count())
}

/// `added\tremoved\tpath\0`, or `added\tremoved\t\0old\0new\0` for a rename;
/// binary files show `-` and count 0 lines.
fn parse_numstat_z(bytes: &[u8]) -> (DiffSize, HashSet<String>) {
    let mut size = DiffSize::default();
    let mut paths = HashSet::new();
    let mut fields = bytes.split(|b| *b == 0);
    while let Some(record) = fields.next() {
        if record.is_empty() {
            continue;
        }
        let text = String::from_utf8_lossy(record);
        let mut parts = text.splitn(3, '\t');
        let added = parts.next().unwrap_or("-");
        let removed = parts.next().unwrap_or("-");
        let path = match parts.next() {
            Some(p) if !p.is_empty() => p.to_string(),
            _ => {
                fields.next();
                fields
                    .next()
                    .map(|p| String::from_utf8_lossy(p).to_string())
                    .unwrap_or_default()
            }
        };
        size.files += 1;
        size.added += added.parse::<usize>().unwrap_or(0);
        size.removed += removed.parse::<usize>().unwrap_or(0);
        paths.insert(path);
    }
    (size, paths)
}

pub fn ledger_size(ledger: &HunkLedger) -> DiffSize {
    DiffSize {
        files: ledger.files.len(),
        added: ledger.files.iter().map(|f| f.added_lines).sum(),
        removed: ledger.files.iter().map(|f| f.removed_lines).sum(),
    }
}

/// What an AI analysis would send, and what stays on this machine.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct SendSummary {
    pub handwritten_files: usize,
    pub handwritten_lines: usize,
    pub generated_files: usize,
    pub bulk_files: usize,
    pub sensitive_files: usize,
}

pub fn send_summary(ledger: &HunkLedger) -> SendSummary {
    let mut summary = SendSummary::default();
    for file in &ledger.files {
        if file.is_sensitive {
            summary.sensitive_files += 1;
            continue;
        }
        match file.noise {
            NoiseClass::HandWritten => {
                summary.handwritten_files += 1;
                summary.handwritten_lines += file.added_lines + file.removed_lines;
            }
            NoiseClass::Generated => summary.generated_files += 1,
            NoiseClass::BulkData => summary.bulk_files += 1,
        }
    }
    summary
}
