use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};

use serde::{Deserialize, Serialize};

use crate::types::{CoreError, FileStatus};

const HEAD_LINE_PREVIEW_LIMIT: usize = 32;
const BINARY_SNIFF_BYTES: usize = 8000;
// Large enough for big text seeds (they fold as bulk data); beyond it a file is treated as binary.
const UNTRACKED_READ_LIMIT_BYTES: u64 = 64 * 1024 * 1024;

/// Revision scope used when collecting repository diffs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiffScope {
    WorkingTree {
        staged_only: bool,
    },
    /// Working files against the index: what changed since the last `git add`.
    Unstaged,
    Range(String),
    RangePlusWorkingTree(String),
    CommitRefs {
        base_sha: String,
        head_sha: String,
    },
}

/// Repository target input passed into git diff collection and stream-key computation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RepoInput {
    pub repo_id: String,
    pub root: PathBuf,
    pub scope: DiffScope,
    pub branch_hint: Option<String>,
    pub pr_url: Option<String>,
    pub is_readonly_cache: bool,
    /// Leave new untracked files out of scopes that would include them.
    #[serde(default)]
    pub exclude_untracked: bool,
}

/// Raw parsed unified diff hunk before ledger ID and content-hash assignment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RawHunk {
    pub old_start: usize,
    pub old_count: usize,
    pub new_start: usize,
    pub new_count: usize,
    pub header: String,
    pub context_hint: Option<String>,
    pub added_lines: usize,
    pub removed_lines: usize,
    pub lines: Vec<String>,
}

/// Raw file-level diff metadata carrying git-attribute and header preview data for downstream classification.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RawFileDiff {
    pub rel_path: String,
    pub old_path: Option<String>,
    pub status: FileStatus,
    pub is_binary: bool,
    pub git_attr_generated: bool,
    pub head_lines: Vec<String>,
    #[serde(default)]
    pub head_line_count: Option<usize>,
    pub added_lines: usize,
    pub removed_lines: usize,
    pub hunks: Vec<RawHunk>,
}

/// Raw repository diff collected via `git` CLI subprocesses.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RawRepoDiff {
    pub repo_id: String,
    pub root: PathBuf,
    pub branch: Option<String>,
    pub range_label: String,
    pub stream_key: String,
    pub pr_url: Option<String>,
    pub is_readonly_cache: bool,
    pub files: Vec<RawFileDiff>,
}

/// Computes a deterministic repository stream key that stays stable across scopes on the same symbolic branch.
pub fn compute_repo_stream_key(input: &RepoInput) -> Result<String, CoreError> {
    let toplevel = resolve_repo_toplevel(&input.root)?;
    let qualifier = resolve_stream_qualifier(input)?;

    let mut hasher = blake3::Hasher::new();
    hash_str(&mut hasher, &toplevel);
    hash_str(&mut hasher, &qualifier);
    Ok(hasher.finalize().to_hex().to_string())
}

/// Collects a repository's diff for the requested `DiffScope` using `git` CLI subprocesses.
pub fn collect_repo_diff(input: &RepoInput) -> Result<RawRepoDiff, CoreError> {
    collect_repo_diff_with_options(input, false)
}

/// Collects a repository's diff with optional whitespace-ignore filtering (`git diff -w`).
pub fn collect_repo_diff_with_options(
    input: &RepoInput,
    ignore_whitespace: bool,
) -> Result<RawRepoDiff, CoreError> {
    if !input.root.exists() {
        return Err(CoreError::NotFound(format!(
            "repository root does not exist: {}",
            input.root.display()
        )));
    }
    // Diff paths are toplevel-relative, so every git call and disk read must start there.
    let root = PathBuf::from(resolve_repo_toplevel(&input.root)?);
    let root = root.as_path();

    let stream_key = compute_repo_stream_key(input)?;
    let branch = resolve_branch(root, input.branch_hint.as_deref());
    let (range_label, diff_args, include_untracked, head_ref) =
        resolve_diff_plan(root, &input.scope)?;
    let range_label = if include_untracked && input.exclude_untracked {
        format!("{range_label} (tracked only)")
    } else {
        range_label
    };

    let diff_arg_refs: Vec<&str> = diff_args.iter().map(String::as_str).collect();
    let raw_meta = collect_raw_diff_meta(root, &diff_arg_refs)?;
    let patch_bytes = collect_unified_patch(root, &diff_arg_refs, ignore_whitespace)?;
    let mut files = merge_raw_and_patch(&raw_meta, &patch_bytes)?;
    if ignore_whitespace {
        files.retain(|f| !f.hunks.is_empty() || f.status != FileStatus::Modified || f.is_binary);
    }

    if include_untracked && !input.exclude_untracked {
        // A path already in the tracked diff (e.g. `git rm --cached`) keeps its tracked entry.
        let tracked: HashSet<String> = files.iter().map(|f| f.rel_path.clone()).collect();
        let untracked = collect_untracked_files(root)?;
        files.extend(
            untracked
                .into_iter()
                .filter(|f| !tracked.contains(&f.rel_path)),
        );
    }

    // Batch-resolve `.gitattributes` `linguist-generated` for all changed paths.
    let attr_source = match &input.scope {
        DiffScope::CommitRefs { head_sha, .. } => Some(head_sha.as_str()),
        DiffScope::Range(_) => head_ref.as_deref(),
        DiffScope::WorkingTree { .. }
        | DiffScope::Unstaged
        | DiffScope::RangePlusWorkingTree(_) => None,
    };
    let generated_map = check_git_attr_generated(root, attr_source, &files)?;

    let needs_preview = |f: &RawFileDiff| {
        f.head_lines.is_empty() && !f.is_binary && f.status != FileStatus::Deleted
    };
    let mut blob_previews = match head_ref.as_deref() {
        Some(rev) => {
            let wanted: Vec<&str> = files
                .iter()
                .filter(|f| needs_preview(f))
                .map(|f| f.rel_path.as_str())
                .collect();
            read_blob_previews(root, rev, &wanted)
        }
        None => HashMap::new(),
    };
    for file in &mut files {
        if let Some(&is_gen) = generated_map.get(&file.rel_path) {
            file.git_attr_generated = is_gen;
        }
        if file.status == FileStatus::Deleted {
            file.head_line_count = Some(0);
            continue;
        }
        if needs_preview(file) {
            let preview = match head_ref {
                None => read_worktree_preview(root, &file.rel_path),
                Some(_) => blob_previews.remove(&file.rel_path),
            };
            match preview {
                Some((lines, total)) => {
                    file.head_line_count = Some(total);
                    file.head_lines = if lines.is_empty() {
                        hunk_preview(&file.hunks)
                    } else {
                        lines
                    };
                }
                None => {
                    file.head_lines = hunk_preview(&file.hunks);
                }
            }
        }
    }

    files.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));

    Ok(RawRepoDiff {
        repo_id: input.repo_id.clone(),
        root: root.to_path_buf(),
        branch,
        range_label,
        stream_key,
        pr_url: input.pr_url.clone(),
        is_readonly_cache: input.is_readonly_cache,
        files,
    })
}

/// Reads the full UTF-8 content of `rel_path` from disk (`ref_spec == None`) or via `git show <ref>:<path>`.
pub fn read_full_blob(
    root: &Path,
    ref_spec: Option<&str>,
    rel_path: &str,
) -> Result<String, CoreError> {
    let normalized = normalize_rel_path_str(rel_path)?;
    match ref_spec {
        None => {
            let base = resolve_repo_toplevel(root)
                .map(PathBuf::from)
                .unwrap_or_else(|_| root.to_path_buf());
            let full_path = resolve_inside_root(&base, &normalized)?;
            let file = fs::File::open(&full_path)?;
            let mut bytes = Vec::new();
            file.take(UNTRACKED_READ_LIMIT_BYTES + 1)
                .read_to_end(&mut bytes)?;
            if bytes.len() as u64 > UNTRACKED_READ_LIMIT_BYTES {
                return Err(CoreError::Other(format!(
                    "file '{normalized}' exceeds {} MiB limit",
                    UNTRACKED_READ_LIMIT_BYTES / (1024 * 1024)
                )));
            }
            String::from_utf8(bytes).map_err(|err| {
                CoreError::Other(format!("file '{normalized}' is not valid UTF-8: {err}"))
            })
        }
        Some(rev) => {
            let spec = if rev == ":" {
                format!(":{normalized}")
            } else {
                format!("{}:{normalized}", checked_rev(rev)?)
            };
            // No trailing `--`: it would turn git's "does not exist" diagnosis into "bad revision".
            let mut cmd = git_command(root, &["show", "--end-of-options", &spec]);
            cmd.stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            let mut child = cmd.spawn()?;
            let stdout = child.stdout.take();
            let stderr = child.stderr.take();
            let (bytes, over_limit, stderr_bytes) = std::thread::scope(|scope| {
                // Drain stderr concurrently so a verbose error cannot fill the pipe and block stdout.
                let err_handle = stderr.map(|mut s| {
                    scope.spawn(move || {
                        let mut buf = Vec::new();
                        let _ = s.read_to_end(&mut buf);
                        buf
                    })
                });
                let mut buf = Vec::new();
                let mut read_ok = true;
                if let Some(out) = stdout {
                    read_ok = out
                        .take(UNTRACKED_READ_LIMIT_BYTES + 1)
                        .read_to_end(&mut buf)
                        .is_ok();
                }
                let over = !read_ok || (buf.len() as u64 > UNTRACKED_READ_LIMIT_BYTES);
                if over {
                    let _ = child.kill();
                }
                let err_bytes = err_handle
                    .and_then(|h| h.join().ok())
                    .unwrap_or_default();
                (buf, over, err_bytes)
            });
            let status = child.wait()?;
            if over_limit {
                return Err(CoreError::Other(format!(
                    "blob '{spec}' exceeds {} MiB limit",
                    UNTRACKED_READ_LIMIT_BYTES / (1024 * 1024)
                )));
            }
            if !status.success() {
                let stderr = String::from_utf8_lossy(&stderr_bytes).trim().to_string();
                if stderr.contains("does not exist") || stderr.contains("exists on disk") {
                    return Err(CoreError::NotFound(stderr));
                }
                return Err(CoreError::Git(format!("git show {spec} failed: {stderr}")));
            }
            String::from_utf8(bytes)
                .map_err(|err| CoreError::Other(format!("blob '{spec}' is not valid UTF-8: {err}")))
        }
    }
}

/// Reads 1-indexed inclusive lines `[start_line..=end_line]` from disk (`ref_spec == None`) or `git show`,
/// along with the total line count of the underlying blob.
pub fn read_file_context_with_total(
    root: &Path,
    ref_spec: Option<&str>,
    rel_path: &str,
    start_line: usize,
    end_line: usize,
) -> Result<(Vec<String>, usize), CoreError> {
    let content = read_full_blob(root, ref_spec, rel_path)?;
    let lines: Vec<&str> = content.lines().collect();
    let total = lines.len();
    let effective_start = start_line.max(1);
    if end_line < effective_start || effective_start > total {
        return Ok((Vec::new(), total));
    }
    let start_idx = effective_start - 1;
    let end_idx = end_line.min(total);
    let slice = lines[start_idx..end_idx]
        .iter()
        .map(|line| (*line).to_string())
        .collect();
    Ok((slice, total))
}

/// Reads 1-indexed inclusive lines `[start_line..=end_line]` from disk (`ref_spec == None`) or `git show`.
pub fn read_file_context(
    root: &Path,
    ref_spec: Option<&str>,
    rel_path: &str,
    start_line: usize,
    end_line: usize,
) -> Result<Vec<String>, CoreError> {
    read_file_context_with_total(root, ref_spec, rel_path, start_line, end_line)
        .map(|(lines, _)| lines)
}

fn hash_str(hasher: &mut blake3::Hasher, value: &str) {
    hasher.update(&(value.len() as u64).to_le_bytes());
    hasher.update(value.as_bytes());
}

pub fn normalize_rel_path_str(rel_path: &str) -> Result<String, CoreError> {
    if rel_path.is_empty() || rel_path.contains('\0') {
        return Err(CoreError::InvalidConfig(format!(
            "invalid relative path: '{rel_path}'"
        )));
    }
    let path = Path::new(rel_path);
    if path.is_absolute() {
        return Err(CoreError::InvalidConfig(format!(
            "absolute path is not allowed: '{rel_path}'"
        )));
    }
    let mut parts = Vec::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::Normal(part) => parts.push(part.to_string_lossy().to_string()),
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(CoreError::InvalidConfig(format!(
                    "path traversal is not allowed: '{rel_path}'"
                )));
            }
        }
    }
    if parts.is_empty() {
        return Err(CoreError::InvalidConfig(format!(
            "invalid relative path: '{rel_path}'"
        )));
    }
    Ok(parts.join("/"))
}

/// Parses `git log -M --diff-filter=R --name-status --format=` output (newest commits first)
/// and follows forward rename hops (`old -> new`) from `start_rel` up to 16 hops.
fn parse_git_rename_chain(output: &str, start_rel: &str) -> Option<String> {
    let start = start_rel.replace('\\', "/");
    let mut pairs = Vec::new();
    for raw in output.lines() {
        let mut parts = raw.split('\t');
        let Some(status) = parts.next() else {
            continue;
        };
        if !status.starts_with('R') {
            continue;
        }
        let (Some(old_p), Some(new_p)) = (parts.next(), parts.next()) else {
            continue;
        };
        let old_norm = old_p.trim().replace('\\', "/");
        let new_norm = new_p.trim().replace('\\', "/");
        if !old_norm.is_empty() && !new_norm.is_empty() && old_norm != new_norm {
            pairs.push((old_norm, new_norm));
        }
    }

    let mut renames: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    for (old_p, new_p) in pairs.into_iter().rev() {
        renames.insert(old_p, new_p);
    }

    let mut cur = start.clone();
    let mut seen = std::collections::HashSet::new();
    seen.insert(cur.clone());
    for _ in 0..16 {
        let Some(next) = renames.get(&cur) else {
            break;
        };
        if !seen.insert(next.clone()) {
            break;
        }
        cur = next.clone();
    }
    if cur != start { Some(cur) } else { None }
}

/// Resolves `rel_path` on disk inside `root`, falling back to git rename history (up to 100 commits)
/// when reviewing historical commits whose files were later renamed on the working tree.
pub fn resolve_renamed_repo_path(root: &Path, rel_path: &str) -> Option<String> {
    let clean = normalize_rel_path_str(rel_path).ok()?;
    if resolve_inside_root(root, &clean)
        .ok()
        .is_some_and(|p| p.is_file())
    {
        return Some(clean);
    }
    let output = git_command(
        root,
        &[
            "-c",
            "core.quotePath=false",
            "log",
            "-n",
            "100",
            "-M",
            "--diff-filter=R",
            "--name-status",
            "--format=",
        ],
    )
    .output()
    .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let target = parse_git_rename_chain(&stdout, &clean)?;
    let normalized_target = normalize_rel_path_str(&target).ok()?;
    if resolve_inside_root(root, &normalized_target)
        .ok()
        .is_some_and(|p| p.is_file())
    {
        Some(normalized_target)
    } else {
        None
    }
}

/// Joins `rel_path` onto `root`, rejecting traversal/absolute paths and symlinks resolving outside `root`.
pub fn resolve_inside_root(root: &Path, rel_path: &str) -> Result<PathBuf, CoreError> {
    let clean = normalize_rel_path_str(rel_path)?;
    let full_path = root.join(&clean);
    let not_found = || CoreError::NotFound(format!("file not found: {}", full_path.display()));
    let resolved = fs::canonicalize(&full_path).map_err(|_| not_found())?;
    let resolved_root = fs::canonicalize(root).map_err(|_| not_found())?;
    if !resolved.starts_with(&resolved_root) {
        return Err(CoreError::InvalidConfig(format!(
            "refusing to read '{rel_path}': it resolves outside the repository root"
        )));
    }
    Ok(resolved)
}

/// Safely reads a regular non-symlink UTF-8 file inside `root` up to `max_bytes`.
pub fn read_repo_file_bounded(
    root: &Path,
    rel_path: &str,
    max_bytes: u64,
) -> Result<String, CoreError> {
    use std::io::Read;

    let clean = normalize_rel_path_str(rel_path)?;
    let full_path = root.join(&clean);
    let link_meta = fs::symlink_metadata(&full_path)
        .map_err(|_| CoreError::NotFound(format!("file not found: {}", full_path.display())))?;
    if link_meta.file_type().is_symlink() {
        return Err(CoreError::InvalidConfig(format!(
            "refusing to read symlink '{rel_path}'"
        )));
    }
    if !link_meta.file_type().is_file() {
        return Err(CoreError::InvalidConfig(format!(
            "refusing to read non-regular file '{rel_path}'"
        )));
    }
    let resolved = resolve_inside_root(root, &clean)?;
    let file = fs::File::open(&resolved)
        .map_err(|_| CoreError::NotFound(format!("file not found: {}", full_path.display())))?;
    let mut bytes = Vec::new();
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|err| CoreError::InvalidConfig(format!("failed to read '{rel_path}': {err}")))?;
    if bytes.len() as u64 > max_bytes {
        return Err(CoreError::InvalidConfig(format!(
            "file '{rel_path}' exceeds maximum read size ({max_bytes} bytes)"
        )));
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// Rejects revisions git would parse as an option.
fn checked_rev(rev: &str) -> Result<&str, CoreError> {
    let trimmed = rev.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') || trimmed.contains('\0') {
        return Err(CoreError::InvalidConfig(format!(
            "invalid git revision '{rev}': a revision must be non-empty and must not start with '-'"
        )));
    }
    Ok(trimmed)
}

/// A user range split into validated sides; a bare rev means `rev..HEAD`.
struct ParsedRange {
    left: String,
    right: String,
    three_dot: bool,
}

impl ParsedRange {
    fn parse(range: &str) -> Result<Self, CoreError> {
        let (left, right, three_dot) = if let Some((l, r)) = range.split_once("...") {
            (non_empty_or(l, "HEAD"), non_empty_or(r, "HEAD"), true)
        } else if let Some((l, r)) = range.split_once("..") {
            (non_empty_or(l, "HEAD"), non_empty_or(r, "HEAD"), false)
        } else {
            (range.trim(), "HEAD", false)
        };
        Ok(Self {
            left: checked_rev(left)?.to_string(),
            right: checked_rev(right)?.to_string(),
            three_dot,
        })
    }

    fn expr(&self) -> String {
        let sep = if self.three_dot { "..." } else { ".." };
        format!("{}{sep}{}", self.left, self.right)
    }

    fn base(&self, root: &Path) -> Result<String, CoreError> {
        if self.three_dot {
            merge_base_of(root, &self.left, &self.right)
        } else {
            Ok(self.left.clone())
        }
    }
}

fn git_command(root: &Path, args: &[&str]) -> Command {
    let mut cmd = Command::new("git");
    cmd.arg("-c")
        .arg("core.quotePath=false")
        .arg("-c")
        .arg("diff.noprefix=false")
        .arg("-c")
        .arg("diff.mnemonicPrefix=false")
        .arg("-C")
        .arg(root)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0");
    cmd
}

fn run_git_output(
    root: &Path,
    args: &[&str],
    stdin_bytes: Option<&[u8]>,
) -> Result<std::process::Output, CoreError> {
    let mut cmd = git_command(root, args);
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());

    if stdin_bytes.is_some() {
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }

    let mut child = cmd.spawn()?;
    let stdin_handle = child.stdin.take();
    // Feed stdin from a writer thread while `wait_with_output` drains stdout/stderr, so a large
    // input/output pair cannot deadlock on full pipe buffers.
    std::thread::scope(|scope| {
        let writer = stdin_handle.zip(stdin_bytes).map(|(mut stdin, input)| {
            scope.spawn(move || match stdin.write_all(input) {
                Err(err) if err.kind() != std::io::ErrorKind::BrokenPipe => Err(err),
                _ => Ok(()),
            })
        });
        let output = child.wait_with_output();
        if let Some(handle) = writer {
            handle
                .join()
                .map_err(|_| CoreError::Other("git stdin writer thread panicked".to_string()))??;
        }
        Ok(output?)
    })
}

fn run_git_checked(
    root: &Path,
    args: &[&str],
    stdin_bytes: Option<&[u8]>,
) -> Result<Vec<u8>, CoreError> {
    let output = run_git_output(root, args, stdin_bytes)?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(CoreError::Git(format!(
            "git {} failed: {stderr}",
            args.join(" ")
        )));
    }
    Ok(output.stdout)
}

fn resolve_repo_toplevel(root: &Path) -> Result<String, CoreError> {
    let stdout = run_git_checked(root, &["rev-parse", "--show-toplevel"], None)?;
    let raw = String::from_utf8_lossy(&stdout).trim().to_string();
    let canonical = fs::canonicalize(&raw).unwrap_or_else(|_| PathBuf::from(&raw));
    Ok(canonical.to_string_lossy().to_string())
}

fn resolve_branch(root: &Path, branch_hint: Option<&str>) -> Option<String> {
    if let Some(hint) = branch_hint.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(hint.to_string());
    }
    let output = run_git_output(root, &["symbolic-ref", "--short", "HEAD"], None).ok()?;
    if !output.status.success() {
        return None;
    }
    let branch = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if branch.is_empty() {
        None
    } else {
        Some(branch)
    }
}

fn resolve_stream_qualifier(input: &RepoInput) -> Result<String, CoreError> {
    match &input.scope {
        DiffScope::WorkingTree { .. }
        | DiffScope::Unstaged
        | DiffScope::Range(_)
        | DiffScope::RangePlusWorkingTree(_) => {
            if let Some(branch) = resolve_branch(&input.root, input.branch_hint.as_deref()) {
                return Ok(format!("branch:{branch}"));
            }
            let head_out = run_git_output(&input.root, &["rev-parse", "HEAD"], None)?;
            if head_out.status.success() {
                let sha = String::from_utf8_lossy(&head_out.stdout).trim().to_string();
                return Ok(format!("detached:{sha}"));
            }
            Ok("unborn".to_string())
        }
        DiffScope::CommitRefs { base_sha, head_sha } => {
            if let Some(pr_url) = input.pr_url.as_deref().filter(|s| !s.is_empty()) {
                return Ok(format!("pr:{pr_url}"));
            }
            if let Some(branch) = input.branch_hint.as_deref().filter(|s| !s.is_empty()) {
                return Ok(format!("branch:{branch}"));
            }
            Ok(format!("refs:{base_sha}..{head_sha}"))
        }
    }
}

fn has_head_commit(root: &Path) -> Result<bool, CoreError> {
    let output = run_git_output(root, &["rev-parse", "--verify", "HEAD"], None)?;
    Ok(output.status.success())
}

pub(crate) fn empty_tree_oid(root: &Path) -> Result<String, CoreError> {
    let stdout = run_git_checked(root, &["hash-object", "-t", "tree", "--stdin"], Some(&[]))?;
    Ok(String::from_utf8_lossy(&stdout).trim().to_string())
}

/// Blob-side endpoints of a `DiffScope`: `base_ref` is the "old" side, `head_ref` the "new" side.
///
/// `None` for `head_ref` means the working tree; `Some(":")` means the index.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScopeEndpoints {
    pub base_ref: Option<String>,
    pub head_ref: Option<String>,
}

fn non_empty_or<'a>(raw: &'a str, fallback: &'a str) -> &'a str {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        fallback
    } else {
        trimmed
    }
}

fn merge_base_of(root: &Path, left: &str, right: &str) -> Result<String, CoreError> {
    let out = run_git_checked(root, &["merge-base", "--end-of-options", left, right], None)?;
    Ok(String::from_utf8_lossy(&out).trim().to_string())
}

fn head_or_empty_tree(root: &Path) -> Result<String, CoreError> {
    if has_head_commit(root)? {
        Ok("HEAD".to_string())
    } else {
        empty_tree_oid(root)
    }
}

/// Resolves the base/head blob refs for a scope. 3-dot ranges use `git merge-base` as the base;
/// an unborn `HEAD` falls back to the empty tree.
pub fn resolve_scope_endpoints(
    root: &Path,
    scope: &DiffScope,
) -> Result<ScopeEndpoints, CoreError> {
    match scope {
        DiffScope::WorkingTree { .. } => Ok(ScopeEndpoints {
            base_ref: Some(head_or_empty_tree(root)?),
            head_ref: head_ref_for_scope(scope),
        }),
        DiffScope::Unstaged => Ok(ScopeEndpoints {
            base_ref: Some(":".to_string()),
            head_ref: None,
        }),
        DiffScope::Range(range) => {
            let parsed = ParsedRange::parse(range)?;
            Ok(ScopeEndpoints {
                base_ref: Some(parsed.base(root)?),
                head_ref: Some(parsed.right),
            })
        }
        DiffScope::RangePlusWorkingTree(range) => Ok(ScopeEndpoints {
            base_ref: Some(ParsedRange::parse(range)?.base(root)?),
            head_ref: None,
        }),
        DiffScope::CommitRefs { base_sha, head_sha } => Ok(ScopeEndpoints {
            base_ref: Some(checked_rev(base_sha)?.to_string()),
            head_ref: Some(checked_rev(head_sha)?.to_string()),
        }),
    }
}

/// Returns the `git diff` revision arguments (before `--`) that produce the full diff for a scope.
///
/// Revisions follow `--end-of-options`; callers must still append `--` before any pathspec.
pub fn resolve_full_diff_args(root: &Path, scope: &DiffScope) -> Result<Vec<String>, CoreError> {
    let revs = match scope {
        DiffScope::WorkingTree { staged_only: true } => return Ok(vec!["--cached".to_string()]),
        DiffScope::WorkingTree { staged_only: false } => vec![head_or_empty_tree(root)?],
        DiffScope::Unstaged => Vec::new(),
        DiffScope::Range(range) => vec![ParsedRange::parse(range)?.expr()],
        DiffScope::RangePlusWorkingTree(range) => vec![ParsedRange::parse(range)?.base(root)?],
        DiffScope::CommitRefs { base_sha, head_sha } => vec![
            checked_rev(base_sha)?.to_string(),
            checked_rev(head_sha)?.to_string(),
        ],
    };
    let mut args = vec!["--end-of-options".to_string()];
    args.extend(revs);
    Ok(args)
}

/// Returns `(range_label, diff_args, include_untracked, head_ref_for_blobs)`.
fn resolve_diff_plan(
    root: &Path,
    scope: &DiffScope,
) -> Result<(String, Vec<String>, bool, Option<String>), CoreError> {
    let diff_args = resolve_full_diff_args(root, scope)?;
    let head_ref = head_ref_for_scope(scope);
    let (label, untracked) = match scope {
        DiffScope::WorkingTree { staged_only: true } => ("staged".to_string(), false),
        DiffScope::WorkingTree { staged_only: false } => ("working-tree".to_string(), true),
        DiffScope::Unstaged => ("unstaged".to_string(), true),
        DiffScope::Range(range) if !range.contains("..") => {
            (format!("{}..HEAD", range.trim()), false)
        }
        DiffScope::Range(range) => (range.clone(), false),
        DiffScope::RangePlusWorkingTree(range) => (format!("{range}+working-tree"), true),
        DiffScope::CommitRefs { base_sha, head_sha } => (format!("{base_sha}..{head_sha}"), false),
    };
    Ok((label, diff_args, untracked, head_ref))
}

/// Head-side ref without touching git (the head never needs merge-base resolution).
pub fn head_ref_for_scope(scope: &DiffScope) -> Option<String> {
    match scope {
        DiffScope::WorkingTree { staged_only: true } => Some(":".to_string()),
        DiffScope::WorkingTree { staged_only: false }
        | DiffScope::Unstaged
        | DiffScope::RangePlusWorkingTree(_) => None,
        DiffScope::Range(range) => {
            let right = range
                .split_once("...")
                .or_else(|| range.split_once(".."))
                .map(|(_, right)| non_empty_or(right, "HEAD"));
            Some(right.unwrap_or("HEAD").to_string())
        }
        DiffScope::CommitRefs { head_sha, .. } => Some(head_sha.clone()),
    }
}

#[derive(Debug, Clone)]
struct RawDiffMeta {
    status: FileStatus,
    old_path: Option<String>,
    rel_path: String,
}

fn collect_raw_diff_meta(root: &Path, diff_args: &[&str]) -> Result<Vec<RawDiffMeta>, CoreError> {
    let mut args = vec![
        "diff",
        "--raw",
        "-z",
        "--find-renames",
        "--no-ext-diff",
        "--no-textconv",
    ];
    args.extend_from_slice(diff_args);
    args.push("--");
    let stdout = run_git_checked(root, &args, None)?;
    parse_raw_z_output(&stdout)
}

fn parse_raw_z_output(bytes: &[u8]) -> Result<Vec<RawDiffMeta>, CoreError> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let tokens: Vec<&[u8]> = bytes.split(|&b| b == 0).collect();
    let mut idx = 0usize;
    let mut entries = Vec::new();

    while idx < tokens.len() {
        let header = tokens[idx];
        if header.is_empty() {
            idx += 1;
            continue;
        }
        let header_str = String::from_utf8_lossy(header);
        let status_code = header_str
            .split_whitespace()
            .last()
            .ok_or_else(|| CoreError::Git(format!("malformed --raw -z record: {header_str}")))?;
        let first_char = status_code.chars().next().unwrap_or('M');
        idx += 1;

        match first_char {
            'R' | 'C' => {
                if idx + 1 >= tokens.len() {
                    return Err(CoreError::Git(
                        "truncated rename/copy record in git diff --raw -z".to_string(),
                    ));
                }
                let src = String::from_utf8_lossy(tokens[idx]).to_string();
                let dst = String::from_utf8_lossy(tokens[idx + 1]).to_string();
                idx += 2;
                let (status, old_path) = if first_char == 'R' {
                    (FileStatus::Renamed, Some(src))
                } else {
                    (FileStatus::Added, None)
                };
                entries.push(RawDiffMeta {
                    status,
                    old_path,
                    rel_path: dst,
                });
            }
            _ => {
                if idx >= tokens.len() {
                    return Err(CoreError::Git(
                        "truncated path record in git diff --raw -z".to_string(),
                    ));
                }
                let path = String::from_utf8_lossy(tokens[idx]).to_string();
                idx += 1;
                let status = match first_char {
                    'A' => FileStatus::Added,
                    'D' => FileStatus::Deleted,
                    _ => FileStatus::Modified,
                };
                entries.push(RawDiffMeta {
                    status,
                    old_path: None,
                    rel_path: path,
                });
            }
        }
    }

    Ok(entries)
}

fn collect_unified_patch(
    root: &Path,
    diff_args: &[&str],
    ignore_whitespace: bool,
) -> Result<Vec<u8>, CoreError> {
    let mut args = vec![
        "diff",
        "--unified=3",
        "--no-color",
        "--find-renames",
        "--no-ext-diff",
        "--no-textconv",
        "-z",
    ];
    if ignore_whitespace {
        args.push("-w");
    }
    args.extend_from_slice(diff_args);
    args.push("--");
    run_git_checked(root, &args, None)
}

#[derive(Debug, Default)]
struct ParsedPatchSection {
    header_line: String,
    rename_from: Option<String>,
    rename_to: Option<String>,
    old_file_header: Option<String>,
    new_file_header: Option<String>,
    is_new_file: bool,
    is_deleted_file: bool,
    is_binary: bool,
    added_lines: usize,
    removed_lines: usize,
    hunks: Vec<RawHunk>,
}

fn merge_raw_and_patch(
    raw_meta: &[RawDiffMeta],
    patch_bytes: &[u8],
) -> Result<Vec<RawFileDiff>, CoreError> {
    let sections = parse_unified_patch_sections(patch_bytes)?;
    if raw_meta.is_empty() && sections.is_empty() {
        return Ok(Vec::new());
    }

    let mut out = Vec::with_capacity(sections.len().max(raw_meta.len()));
    if raw_meta.len() == sections.len() {
        for (meta, sec) in raw_meta.iter().zip(sections) {
            out.push(RawFileDiff {
                rel_path: meta.rel_path.clone(),
                old_path: meta.old_path.clone(),
                status: meta.status,
                is_binary: sec.is_binary,
                git_attr_generated: false,
                head_lines: Vec::new(),
                head_line_count: None,
                added_lines: sec.added_lines,
                removed_lines: sec.removed_lines,
                hunks: sec.hunks,
            });
        }
    } else {
        for sec in sections {
            let (status, old_path, rel_path) = infer_paths_from_section(&sec)?;
            out.push(RawFileDiff {
                rel_path,
                old_path,
                status,
                is_binary: sec.is_binary,
                git_attr_generated: false,
                head_lines: Vec::new(),
                head_line_count: None,
                added_lines: sec.added_lines,
                removed_lines: sec.removed_lines,
                hunks: sec.hunks,
            });
        }
    }

    Ok(out)
}

fn infer_paths_from_section(
    sec: &ParsedPatchSection,
) -> Result<(FileStatus, Option<String>, String), CoreError> {
    if let (Some(from), Some(to)) = (&sec.rename_from, &sec.rename_to) {
        return Ok((FileStatus::Renamed, Some(from.clone()), to.clone()));
    }
    if sec.is_new_file {
        let path = sec
            .new_file_header
            .as_deref()
            .and_then(|s| s.strip_prefix("b/"))
            .map(str::to_string)
            .ok_or_else(|| CoreError::Git(format!("missing path in {}", sec.header_line)))?;
        return Ok((FileStatus::Added, None, path));
    }
    if sec.is_deleted_file {
        let path = sec
            .old_file_header
            .as_deref()
            .and_then(|s| s.strip_prefix("a/"))
            .map(str::to_string)
            .ok_or_else(|| CoreError::Git(format!("missing path in {}", sec.header_line)))?;
        return Ok((FileStatus::Deleted, None, path));
    }
    let path = sec
        .new_file_header
        .as_deref()
        .and_then(|s| s.strip_prefix("b/"))
        .or_else(|| {
            sec.old_file_header
                .as_deref()
                .and_then(|s| s.strip_prefix("a/"))
        })
        .map(str::to_string)
        .or_else(|| parse_diff_git_fallback_path(&sec.header_line))
        .ok_or_else(|| CoreError::Git(format!("missing path in {}", sec.header_line)))?;
    Ok((FileStatus::Modified, None, path))
}

fn parse_diff_git_fallback_path(header_line: &str) -> Option<String> {
    let rest = header_line.strip_prefix("diff --git a/")?;
    let mid = rest.find(" b/")?;
    Some(rest[mid + 3..].to_string())
}

fn parse_unified_patch_sections(patch_bytes: &[u8]) -> Result<Vec<ParsedPatchSection>, CoreError> {
    if patch_bytes.is_empty() {
        return Ok(Vec::new());
    }
    let text = String::from_utf8_lossy(patch_bytes);
    let mut sections: Vec<ParsedPatchSection> = Vec::new();
    let mut current_section: Option<ParsedPatchSection> = None;
    let mut current_hunk: Option<RawHunk> = None;
    let mut in_binary_payload = false;

    for raw_line in text.split('\n') {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);

        if line.starts_with("diff --git ") {
            flush_hunk(&mut current_section, &mut current_hunk);
            if let Some(sec) = current_section.take() {
                sections.push(sec);
            }
            in_binary_payload = false;
            current_section = Some(ParsedPatchSection {
                header_line: line.to_string(),
                ..ParsedPatchSection::default()
            });
            continue;
        }

        let Some(sec) = current_section.as_mut() else {
            continue;
        };

        if in_binary_payload {
            continue;
        }

        if line.starts_with("@@ ") {
            flush_hunk(&mut current_section, &mut current_hunk);
            let hunk = parse_hunk_header(line)?;
            current_hunk = Some(hunk);
            continue;
        }

        if let Some(hunk) = current_hunk.as_mut() {
            if line.starts_with('+') {
                hunk.added_lines += 1;
                hunk.lines.push(line.to_string());
            } else if line.starts_with('-') {
                hunk.removed_lines += 1;
                hunk.lines.push(line.to_string());
            } else if line.starts_with(' ') || line.starts_with('\\') {
                hunk.lines.push(line.to_string());
            }
            continue;
        }

        // Extended file header lines before first hunk
        if let Some(from) = line.strip_prefix("rename from ") {
            sec.rename_from = Some(from.to_string());
        } else if let Some(to) = line.strip_prefix("rename to ") {
            sec.rename_to = Some(to.to_string());
        } else if line.starts_with("new file mode ") {
            sec.is_new_file = true;
        } else if line.starts_with("deleted file mode ") {
            sec.is_deleted_file = true;
        } else if let Some(old_hdr) = line.strip_prefix("--- ") {
            sec.old_file_header = Some(old_hdr.to_string());
        } else if let Some(new_hdr) = line.strip_prefix("+++ ") {
            sec.new_file_header = Some(new_hdr.to_string());
        } else if line.starts_with("Binary files ") && line.ends_with(" differ") {
            sec.is_binary = true;
        } else if line == "GIT binary patch" {
            sec.is_binary = true;
            in_binary_payload = true;
        }
    }

    flush_hunk(&mut current_section, &mut current_hunk);
    if let Some(sec) = current_section.take() {
        sections.push(sec);
    }

    Ok(sections)
}

fn flush_hunk(section: &mut Option<ParsedPatchSection>, hunk: &mut Option<RawHunk>) {
    if let (Some(sec), Some(finished)) = (section.as_mut(), hunk.take()) {
        sec.added_lines += finished.added_lines;
        sec.removed_lines += finished.removed_lines;
        sec.hunks.push(finished);
    }
}

fn parse_hunk_header(line: &str) -> Result<RawHunk, CoreError> {
    let after_open = line
        .strip_prefix("@@ ")
        .ok_or_else(|| CoreError::Git(format!("invalid hunk header: {line}")))?;
    let close_idx = after_open
        .find(" @@")
        .ok_or_else(|| CoreError::Git(format!("malformed hunk header: {line}")))?;
    let range_spec = &after_open[..close_idx];
    let context_raw = after_open[close_idx + 3..].trim();
    let context_hint = if context_raw.is_empty() {
        None
    } else {
        Some(context_raw.to_string())
    };

    let mut parts = range_spec.split_whitespace();
    let old_part = parts
        .next()
        .and_then(|p| p.strip_prefix('-'))
        .ok_or_else(|| CoreError::Git(format!("missing old range in hunk header: {line}")))?;
    let new_part = parts
        .next()
        .and_then(|p| p.strip_prefix('+'))
        .ok_or_else(|| CoreError::Git(format!("missing new range in hunk header: {line}")))?;

    let (old_start, old_count) = parse_range_pair(old_part, line)?;
    let (new_start, new_count) = parse_range_pair(new_part, line)?;

    Ok(RawHunk {
        old_start,
        old_count,
        new_start,
        new_count,
        header: line.to_string(),
        context_hint,
        added_lines: 0,
        removed_lines: 0,
        lines: Vec::new(),
    })
}

fn parse_range_pair(spec: &str, full_line: &str) -> Result<(usize, usize), CoreError> {
    match spec.split_once(',') {
        Some((start, count)) => {
            let s = start
                .parse::<usize>()
                .map_err(|_| CoreError::Git(format!("invalid hunk line start in: {full_line}")))?;
            let c = count
                .parse::<usize>()
                .map_err(|_| CoreError::Git(format!("invalid hunk line count in: {full_line}")))?;
            Ok((s, c))
        }
        None => {
            let s = spec
                .parse::<usize>()
                .map_err(|_| CoreError::Git(format!("invalid hunk line start in: {full_line}")))?;
            Ok((s, 1))
        }
    }
}

fn collect_untracked_files(root: &Path) -> Result<Vec<RawFileDiff>, CoreError> {
    let stdout = run_git_checked(
        root,
        &["ls-files", "--others", "--exclude-standard", "-z"],
        None,
    )?;
    if stdout.is_empty() {
        return Ok(Vec::new());
    }

    let mut files = Vec::new();
    for raw_path in stdout.split(|&b| b == 0) {
        if raw_path.is_empty() {
            continue;
        }
        let rel_path = String::from_utf8_lossy(raw_path).to_string();
        let disk_path = root.join(&rel_path);
        let Ok(meta) = fs::symlink_metadata(&disk_path) else {
            continue;
        };

        if meta.file_type().is_symlink() {
            // Like git: the link's content is its target text; never read through it.
            let target = fs::read_link(&disk_path)?.to_string_lossy().to_string();
            files.push(untracked_text_file(rel_path, vec![target]));
            continue;
        }
        if !meta.file_type().is_file() {
            continue;
        }

        let mut bytes = Vec::new();
        fs::File::open(&disk_path)?
            .take(UNTRACKED_READ_LIMIT_BYTES + 1)
            .read_to_end(&mut bytes)?;
        let over_limit = bytes.len() as u64 > UNTRACKED_READ_LIMIT_BYTES;
        let text = if over_limit || bytes.iter().take(BINARY_SNIFF_BYTES).any(|&b| b == 0) {
            None
        } else {
            String::from_utf8(bytes).ok()
        };

        match text {
            Some(text) => {
                let lines = text.lines().map(str::to_string).collect();
                files.push(untracked_text_file(rel_path, lines));
            }
            None => files.push(RawFileDiff {
                rel_path,
                old_path: None,
                status: FileStatus::Untracked,
                is_binary: true,
                git_attr_generated: false,
                head_lines: Vec::new(),
                head_line_count: None,
                added_lines: 0,
                removed_lines: 0,
                hunks: Vec::new(),
            }),
        }
    }

    Ok(files)
}

fn untracked_text_file(rel_path: String, raw_lines: Vec<String>) -> RawFileDiff {
    let line_count = raw_lines.len();
    let head_lines = raw_lines
        .iter()
        .take(HEAD_LINE_PREVIEW_LIMIT)
        .cloned()
        .collect();

    let hunks = if line_count == 0 {
        Vec::new()
    } else {
        vec![RawHunk {
            old_start: 0,
            old_count: 0,
            new_start: 1,
            new_count: line_count,
            header: format!("@@ -0,0 +1,{line_count} @@"),
            context_hint: None,
            added_lines: line_count,
            removed_lines: 0,
            lines: raw_lines.iter().map(|l| format!("+{l}")).collect(),
        }]
    };

    RawFileDiff {
        rel_path,
        old_path: None,
        status: FileStatus::Untracked,
        is_binary: false,
        git_attr_generated: false,
        head_lines,
        head_line_count: Some(line_count),
        added_lines: line_count,
        removed_lines: 0,
        hunks,
    }
}

fn check_git_attr_generated(
    root: &Path,
    source_ref: Option<&str>,
    files: &[RawFileDiff],
) -> Result<HashMap<String, bool>, CoreError> {
    let mut map = HashMap::new();
    if files.is_empty() {
        return Ok(map);
    }

    let mut stdin_buf = Vec::new();
    for file in files {
        stdin_buf.extend_from_slice(file.rel_path.as_bytes());
        stdin_buf.push(0);
    }

    let source_flag;
    let mut args = vec!["check-attr", "--stdin", "-z"];
    if let Some(src) = source_ref {
        source_flag = format!("--source={src}");
        args.push(&source_flag);
    }
    args.push("linguist-generated");

    let output = run_git_output(root, &args, Some(&stdin_buf))?;
    if !output.status.success() {
        return Ok(map);
    }

    let fields: Vec<&[u8]> = output.stdout.split(|&b| b == 0).collect();
    for chunk in fields.as_chunks::<3>().0 {
        let path = String::from_utf8_lossy(chunk[0]).to_string();
        let value = String::from_utf8_lossy(chunk[2]);
        let is_generated = matches!(value.as_ref(), "set" | "true");
        map.insert(path, is_generated);
    }

    Ok(map)
}

fn preview_and_total(text: &str) -> (Vec<String>, usize) {
    let mut preview = Vec::with_capacity(HEAD_LINE_PREVIEW_LIMIT);
    let mut total = 0usize;
    for line in text.lines() {
        if total < HEAD_LINE_PREVIEW_LIMIT {
            preview.push(line.to_string());
        }
        total += 1;
    }
    (preview, total)
}

/// The first lines and total line count of a working-tree file; `None` when unreadable.
fn read_worktree_preview(root: &Path, rel_path: &str) -> Option<(Vec<String>, usize)> {
    let file = resolve_inside_root(root, rel_path)
        .and_then(|p| Ok(fs::File::open(p)?))
        .ok()?;
    let mut lines = Vec::with_capacity(HEAD_LINE_PREVIEW_LIMIT);
    let mut total = 0usize;
    for line in BufReader::new(file).lines() {
        let Ok(line) = line else {
            return None;
        };
        if total < HEAD_LINE_PREVIEW_LIMIT {
            lines.push(line);
        }
        total += 1;
    }
    Some((lines, total))
}

/// New-side hunk lines, for files whose head content cannot be read.
fn hunk_preview(hunks: &[RawHunk]) -> Vec<String> {
    hunks
        .iter()
        .flat_map(|h| h.lines.iter())
        .filter_map(|l| l.strip_prefix('+').or_else(|| l.strip_prefix(' ')))
        .take(HEAD_LINE_PREVIEW_LIMIT)
        .map(str::to_string)
        .collect()
}

/// First lines and total line counts of each `rev:path` blob, read through one `git cat-file --batch`.
/// Missing, non-blob and non-UTF-8 entries are left out, like a failed `git show`.
fn read_blob_previews(
    root: &Path,
    rev: &str,
    paths: &[&str],
) -> HashMap<String, (Vec<String>, usize)> {
    let mut out = HashMap::new();
    let Ok(rev) = checked_rev(rev) else {
        return out;
    };
    let mut batch: Vec<(&str, String)> = Vec::new();
    for &path in paths {
        let Ok(normalized) = normalize_rel_path_str(path) else {
            continue;
        };
        if normalized.contains('\n') {
            // The batch input is line-based; these rare paths take the one-off route.
            if let Ok(blob) = read_full_blob(root, Some(rev), path) {
                out.insert(path.to_string(), preview_and_total(&blob));
            }
            continue;
        }
        let spec = if rev == ":" {
            format!(":{normalized}")
        } else {
            format!("{rev}:{normalized}")
        };
        batch.push((path, spec));
    }
    if batch.is_empty() {
        return out;
    }

    let mut cmd = git_command(root, &["cat-file", "--batch"]);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let Ok(mut child) = cmd.spawn() else {
        return out;
    };
    let mut input = Vec::new();
    for (_, spec) in &batch {
        input.extend_from_slice(spec.as_bytes());
        input.push(b'\n');
    }
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    std::thread::scope(|scope| {
        // Written from its own thread so a full stdout pipe cannot block the input.
        let writer = stdin.map(|mut stdin| scope.spawn(move || stdin.write_all(&input)));
        if let Some(stdout) = stdout {
            let mut reader = BufReader::new(stdout);
            for (path, _) in &batch {
                match read_batch_blob_preview(&mut reader) {
                    Ok(Some(preview)) => {
                        out.insert((*path).to_string(), preview);
                    }
                    Ok(None) => {}
                    Err(_) => break,
                }
            }
        }
        if let Some(writer) = writer {
            let _ = writer.join();
        }
    });
    let _ = child.kill();
    let _ = child.wait();
    out
}

const WATCH_DIFF_HASH_LIMIT_BYTES: u64 = 32 * 1024 * 1024;
const WATCH_UNTRACKED_HASH_LIMIT_BYTES: u64 = 256 * 1024;
const BATCH_PREVIEW_BUF_LIMIT: usize = 32 * 1024;

/// Streams one `git cat-file --batch` answer in fixed 8 KiB chunks to extract up to
/// `HEAD_LINE_PREVIEW_LIMIT` preview lines and the total line count without buffering the full blob.
fn read_batch_blob_preview(
    reader: &mut impl BufRead,
) -> std::io::Result<Option<(Vec<String>, usize)>> {
    let mut header = Vec::new();
    if reader.read_until(b'\n', &mut header)? == 0 {
        return Err(std::io::ErrorKind::UnexpectedEof.into());
    }
    let header = String::from_utf8_lossy(&header);
    let fields: Vec<&str> = header.trim_end_matches('\n').split(' ').collect();
    let [_, kind, size] = fields[..] else {
        return Ok(None);
    };
    let Ok(size) = size.parse::<u64>() else {
        return Ok(None);
    };

    let mut remaining = size;
    let mut buf = [0u8; 8192];
    let is_blob = kind == "blob";
    let mut preview_buf: Vec<u8> = Vec::new();
    let mut newlines = 0usize;
    let mut last_byte: Option<u8> = None;

    while remaining > 0 {
        let to_read = remaining.min(buf.len() as u64) as usize;
        reader.read_exact(&mut buf[..to_read])?;
        let chunk = &buf[..to_read];
        remaining -= to_read as u64;
        if is_blob {
            if newlines <= HEAD_LINE_PREVIEW_LIMIT && preview_buf.len() < BATCH_PREVIEW_BUF_LIMIT {
                let take = (BATCH_PREVIEW_BUF_LIMIT - preview_buf.len()).min(chunk.len());
                preview_buf.extend_from_slice(&chunk[..take]);
            }
            newlines += chunk.iter().filter(|&&b| b == b'\n').count();
            last_byte = chunk.last().copied();
        }
    }

    // Consume the trailing '\n' delimiter emitted by `git cat-file --batch`.
    let mut trailer = [0u8; 1];
    reader.read_exact(&mut trailer)?;

    if !is_blob {
        return Ok(None);
    }

    let total = match last_byte {
        None => 0,
        Some(b'\n') => newlines,
        Some(_) => newlines + 1,
    };

    // Match `str::lines()` on the accumulated preview prefix.
    let preview_str = match std::str::from_utf8(&preview_buf) {
        Ok(s) => s,
        Err(err) if size as usize > preview_buf.len() && err.error_len().is_none() => {
            // Truncated mid-UTF-8 character at the preview cap boundary.
            std::str::from_utf8(&preview_buf[..err.valid_up_to()]).unwrap_or("")
        }
        Err(_) => return Ok(None),
    };
    let preview: Vec<String> = preview_str
        .lines()
        .take(HEAD_LINE_PREVIEW_LIMIT)
        .map(str::to_string)
        .collect();
    Ok(Some((preview, total)))
}

/// Reads UTF-8 contents for each `rev:path` blob through one `git cat-file --batch` call,
/// skipping missing, non-blob, non-UTF-8, or oversized (`> max_bytes`) entries.
pub fn read_blobs_bounded(
    root: &Path,
    rev: &str,
    paths: &[&str],
    max_bytes: u64,
) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let Ok(rev) = checked_rev(rev) else {
        return out;
    };
    let mut seen = HashSet::new();
    let mut batch: Vec<(&str, String)> = Vec::new();
    for &path in paths {
        if !seen.insert(path) {
            continue;
        }
        let Ok(normalized) = normalize_rel_path_str(path) else {
            continue;
        };
        if normalized.contains('\n') {
            if let Ok(blob) = read_full_blob(root, Some(rev), path)
                && (blob.len() as u64) <= max_bytes
            {
                out.insert(path.to_string(), blob);
            }
            continue;
        }
        let spec = if rev == ":" {
            format!(":{normalized}")
        } else {
            format!("{rev}:{normalized}")
        };
        batch.push((path, spec));
    }
    if batch.is_empty() {
        return out;
    }

    let mut cmd = git_command(root, &["cat-file", "--batch"]);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let Ok(mut child) = cmd.spawn() else {
        return out;
    };
    let mut input = Vec::new();
    for (_, spec) in &batch {
        input.extend_from_slice(spec.as_bytes());
        input.push(b'\n');
    }
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    std::thread::scope(|scope| {
        let writer = stdin.map(|mut stdin| scope.spawn(move || stdin.write_all(&input)));
        if let Some(stdout) = stdout {
            let mut reader = BufReader::new(stdout);
            for (path, _) in &batch {
                match read_batch_blob_bounded(&mut reader, max_bytes) {
                    Ok(Some(text)) => {
                        out.insert((*path).to_string(), text);
                    }
                    Ok(None) => {}
                    Err(_) => break,
                }
            }
        }
        if let Some(writer) = writer {
            let _ = writer.join();
        }
    });
    let _ = child.kill();
    let _ = child.wait();
    out
}

fn read_batch_blob_bounded(
    reader: &mut impl BufRead,
    max_bytes: u64,
) -> std::io::Result<Option<String>> {
    let mut header = Vec::new();
    if reader.read_until(b'\n', &mut header)? == 0 {
        return Err(std::io::ErrorKind::UnexpectedEof.into());
    }
    let header = String::from_utf8_lossy(&header);
    let fields: Vec<&str> = header.trim_end_matches('\n').split(' ').collect();
    let [_, kind, size] = fields[..] else {
        return Ok(None);
    };
    let Ok(size) = size.parse::<u64>() else {
        return Ok(None);
    };
    let keep = kind == "blob" && size <= max_bytes;
    let mut body = if keep {
        vec![0u8; size as usize]
    } else {
        Vec::new()
    };
    if keep {
        reader.read_exact(&mut body)?;
    } else {
        let mut remaining = size;
        let mut discard = [0u8; 8192];
        while remaining > 0 {
            let to_read = remaining.min(discard.len() as u64) as usize;
            reader.read_exact(&mut discard[..to_read])?;
            remaining -= to_read as u64;
        }
    }
    let mut trailer = [0u8; 1];
    reader.read_exact(&mut trailer)?;
    if !keep {
        return Ok(None);
    }
    Ok(String::from_utf8(body).ok())
}

fn hash_git_diff_head(root: &Path, hasher: &mut blake3::Hasher) {
    let mut cmd = git_command(
        root,
        &[
            "diff",
            "HEAD",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
        ],
    );
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let Ok(mut child) = cmd.spawn() else {
        return;
    };
    let mut total = 0u64;
    let mut truncated = false;
    if let Some(mut stdout) = child.stdout.take() {
        let mut buf = [0u8; 16 * 1024];
        loop {
            match stdout.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let remaining = WATCH_DIFF_HASH_LIMIT_BYTES.saturating_sub(total);
                    let take = (n as u64).min(remaining) as usize;
                    hasher.update(&buf[..take]);
                    total += take as u64;
                    if take < n || total >= WATCH_DIFF_HASH_LIMIT_BYTES {
                        truncated = true;
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    }
    hasher.update(&total.to_le_bytes());
    if truncated {
        hasher.update(b":truncated:");
        let _ = child.kill();
    }
    let _ = child.wait();
}

/// Computes a compact blake3 fingerprint of local repositories' `HEAD`, status, tracked diff, and untracked files.
/// Returns `None` when no local working-tree repositories exist (e.g., standalone PR caches).
pub fn compute_working_tree_fingerprint(repos: &[RepoInput]) -> Option<String> {
    let mut local_repos: Vec<&RepoInput> = repos
        .iter()
        .filter(|r| {
            !r.is_readonly_cache
                && r.pr_url.is_none()
                && r.root.is_dir()
                && !matches!(r.scope, DiffScope::CommitRefs { .. })
        })
        .collect();
    if local_repos.is_empty() {
        return None;
    }
    local_repos.sort_by(|a, b| a.repo_id.cmp(&b.repo_id));
    let mut hasher = blake3::Hasher::new();
    for repo in local_repos {
        hash_str(&mut hasher, &repo.repo_id);
        let head = run_git_output(&repo.root, &["rev-parse", "HEAD"], None)
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .unwrap_or_default();
        hash_str(&mut hasher, &head);
        if matches!(repo.scope, DiffScope::Range(_)) {
            continue;
        }
        let status = run_git_output(&repo.root, &["status", "--porcelain=v1", "-z"], None)
            .ok()
            .filter(|o| o.status.success())
            .map(|o| o.stdout)
            .unwrap_or_default();
        hasher.update(&(status.len() as u64).to_le_bytes());
        hasher.update(&status);
        // Stream `git diff HEAD` so subsequent edits to already-modified files change the fingerprint without OOM.
        hash_git_diff_head(&repo.root, &mut hasher);
        // Hash untracked regular file metadata + bounded prefix (skipping symlinks/FIFOs/devices).
        for record in status.split(|&b| b == 0) {
            if let Some(rel_bytes) = record.strip_prefix(b"?? ")
                && let Ok(rel_str) = std::str::from_utf8(rel_bytes)
            {
                let path = repo.root.join(rel_str);
                let Ok(meta) = fs::symlink_metadata(&path) else {
                    continue;
                };
                if !meta.file_type().is_file() {
                    continue;
                }
                hash_str(&mut hasher, rel_str);
                hasher.update(&meta.len().to_le_bytes());
                if let Ok(mtime) = meta.modified()
                    && let Ok(dur) = mtime.duration_since(std::time::UNIX_EPOCH)
                {
                    hasher.update(&dur.as_secs().to_le_bytes());
                    hasher.update(&dur.subsec_nanos().to_le_bytes());
                }
                if let Ok(mut file) = fs::File::open(&path) {
                    let mut buf = [0u8; 16 * 1024];
                    let mut hashed = 0u64;
                    while hashed < WATCH_UNTRACKED_HASH_LIMIT_BYTES {
                        let want = ((WATCH_UNTRACKED_HASH_LIMIT_BYTES - hashed) as usize)
                            .min(buf.len());
                        match file.read(&mut buf[..want]) {
                            Ok(0) => break,
                            Ok(n) => {
                                hasher.update(&buf[..n]);
                                hashed += n as u64;
                            }
                            Err(_) => break,
                        }
                    }
                    hasher.update(&hashed.to_le_bytes());
                }
            }
        }
    }
    Some(hasher.finalize().to_hex().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collect_repo_diff_ignores_whitespace_changes_when_requested() {
        let dir = std::env::temp_dir().join(format!("revbook-ws-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        run_git_checked(&dir, &["init", "-q", "-b", "main"], None).unwrap();
        run_git_checked(&dir, &["config", "user.name", "Test"], None).unwrap();
        run_git_checked(&dir, &["config", "user.email", "test@example.com"], None).unwrap();
        fs::write(dir.join("a.rs"), "fn a() {\n  let x = 1;\n}\n").unwrap();
        run_git_checked(&dir, &["add", "a.rs"], None).unwrap();
        run_git_checked(&dir, &["commit", "-q", "-m", "init"], None).unwrap();

        fs::write(dir.join("a.rs"), "fn a() {\n      let x = 1;\n}\n").unwrap();
        let repo = RepoInput {
            repo_id: "app".to_string(),
            root: dir.clone(),
            scope: DiffScope::WorkingTree { staged_only: false },
            branch_hint: None,
            pr_url: None,
            is_readonly_cache: false,
            exclude_untracked: false,
        };
        let fp1 = compute_working_tree_fingerprint(std::slice::from_ref(&repo));
        let with_ws = collect_repo_diff_with_options(&repo, false).unwrap();
        assert_eq!(with_ws.files.len(), 1);
        let no_ws = collect_repo_diff_with_options(&repo, true).unwrap();
        assert!(no_ws.files.is_empty());

        fs::write(dir.join("a.rs"), "fn a() {\n      let x = 2;\n}\n").unwrap();
        let fp2 = compute_working_tree_fingerprint(std::slice::from_ref(&repo));
        assert!(fp1.is_some());
        assert_ne!(fp1, fp2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn run_git_output_does_not_deadlock_on_large_stdin_and_stdout() {
        let dir = std::env::temp_dir().join(format!("revbook-pipe-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        run_git_checked(&dir, &["init", "-q"], None).unwrap();

        // ~3 MB of stdin producing ~8 MB of stdout overflows both 64 KiB pipe buffers.
        let input: String = (0..60_000)
            .map(|i| format!("some/long/path/segment/number/{i:08}/file.rs\n"))
            .collect();
        let output = run_git_output(
            &dir,
            &["check-attr", "linguist-generated", "--stdin"],
            Some(input.as_bytes()),
        )
        .unwrap();
        assert!(output.status.success());
        assert_eq!(
            output.stdout.iter().filter(|b| **b == b'\n').count(),
            60_000
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_repo_file_bounded_rejects_oversized_traversal_and_symlinks() {
        let outside = tempfile::tempdir().expect("outside");
        let secret = outside.path().join("secret.txt");
        fs::write(&secret, "secret").unwrap();

        let repo = tempfile::tempdir().expect("repo");
        fs::write(repo.path().join("ok.txt"), "hello").unwrap();
        fs::write(repo.path().join("big.txt"), "0123456789").unwrap();

        assert_eq!(read_repo_file_bounded(repo.path(), "ok.txt", 16).unwrap(), "hello");
        assert!(read_repo_file_bounded(repo.path(), "big.txt", 5).is_err());
        assert!(read_repo_file_bounded(repo.path(), "../outside/secret.txt", 64).is_err());
        assert!(read_repo_file_bounded(repo.path(), "/etc/passwd", 64).is_err());

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&secret, repo.path().join("link.txt")).unwrap();
            assert!(read_repo_file_bounded(repo.path(), "link.txt", 64).is_err());
        }
    }

    #[test]
    fn read_batch_blob_preview_matches_preview_and_total() {
        let cases = [
            "",
            "single line",
            "line1\nline2\n",
            "line1\nline2",
            &(0..80).map(|i| format!("row {i}\n")).collect::<String>(),
        ];
        for text in cases {
            let mut framed = format!("deadbeef blob {}\n{text}\n", text.len()).into_bytes();
            let mut cursor = std::io::Cursor::new(&mut framed);
            let got = read_batch_blob_preview(&mut cursor).unwrap().unwrap();
            assert_eq!(got, preview_and_total(text));
        }

        // Non-blob objects are drained cleanly and return None.
        let mut framed = b"deadbeef tree 5\nhello\ndeadbeef blob 2\nab\n".to_vec();
        let mut cursor = std::io::Cursor::new(&mut framed);
        assert_eq!(read_batch_blob_preview(&mut cursor).unwrap(), None);
        assert_eq!(
            read_batch_blob_preview(&mut cursor).unwrap(),
            Some((vec!["ab".to_string()], 1))
        );
    }

    #[test]
    fn compute_working_tree_fingerprint_skips_commit_refs() {
        let dir = tempfile::tempdir().expect("tempdir");
        let repo = RepoInput {
            repo_id: "pinned".to_string(),
            root: dir.path().to_path_buf(),
            scope: DiffScope::CommitRefs {
                base_sha: "abc".to_string(),
                head_sha: "def".to_string(),
            },
            branch_hint: None,
            pr_url: None,
            is_readonly_cache: false,
            exclude_untracked: false,
        };
        assert_eq!(compute_working_tree_fingerprint(&[repo]), None);
    }

    #[test]
    fn parse_git_rename_chain_follows_single_and_multi_hop_renames() {
        // Newest commit first (matching git log output order).
        let output = "\
R098\tcrates/mid/src/hydrate.rs\tcrates/revbook-ast/src/hydrate.rs
R100\tcrates/hunkweave-ast/src/hydrate.rs\tcrates/mid/src/hydrate.rs
R090\ta/b.rs\tc/d.rs
M\tsrc/ignored.rs
";
        assert_eq!(
            parse_git_rename_chain(output, "crates/hunkweave-ast/src/hydrate.rs"),
            Some("crates/revbook-ast/src/hydrate.rs".to_string())
        );
        assert_eq!(
            parse_git_rename_chain(output, "a/b.rs"),
            Some("c/d.rs".to_string())
        );
        assert_eq!(parse_git_rename_chain(output, "missing.rs"), None);

        // Cycle guard terminates cleanly.
        let cyclic = "R100\tb.rs\ta.rs\nR100\ta.rs\tb.rs\n";
        let _ = parse_git_rename_chain(cyclic, "a.rs");
    }

    #[test]
    fn resolve_renamed_repo_path_resolves_git_rename_on_disk() {
        let dir = tempfile::tempdir().expect("repo");
        let run = |args: &[&str]| {
            let status = Command::new("git")
                .current_dir(dir.path())
                .args(args)
                .env("GIT_AUTHOR_NAME", "t")
                .env("GIT_AUTHOR_EMAIL", "t@example.com")
                .env("GIT_COMMITTER_NAME", "t")
                .env("GIT_COMMITTER_EMAIL", "t@example.com")
                .status()
                .expect("git");
            assert!(status.success(), "git {args:?} failed");
        };
        run(&["init"]);
        fs::create_dir_all(dir.path().join("old")).unwrap();
        fs::write(dir.path().join("old/foo.rs"), "pub fn hello() {}\n").unwrap();
        run(&["add", "."]);
        run(&["commit", "-m", "initial"]);
        fs::create_dir_all(dir.path().join("new")).unwrap();
        run(&["mv", "old/foo.rs", "new/foo.rs"]);
        run(&["commit", "-m", "rename foo"]);

        assert_eq!(
            resolve_renamed_repo_path(dir.path(), "old/foo.rs"),
            Some("new/foo.rs".to_string())
        );
        assert_eq!(
            resolve_renamed_repo_path(dir.path(), "new/foo.rs"),
            Some("new/foo.rs".to_string())
        );
        assert_eq!(resolve_renamed_repo_path(dir.path(), "does/not/exist.rs"), None);
    }
}
