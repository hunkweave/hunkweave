use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, LazyLock, Mutex, Weak};

use crate::git::{DiffScope, RepoInput};
use crate::types::CoreError;
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::discover::{disambiguate_slug, sanitize_slug};

/// Maps a failure to start a CLI to a readable error naming it.
fn spawn_error(program: &str, err: std::io::Error) -> CoreError {
    if err.kind() == std::io::ErrorKind::NotFound {
        CoreError::Other(format!("{program} is not installed"))
    } else {
        CoreError::Other(format!("failed to run {program}: {err}"))
    }
}

// Same wording as the CLI's target path, so `hunkweave pr` reports a missing git as before.
fn git_spawn_error(err: std::io::Error) -> CoreError {
    if err.kind() == std::io::ErrorKind::NotFound {
        CoreError::Other("git was not found on PATH".to_string())
    } else {
        CoreError::Io(err)
    }
}

/// Parsed PR or Merge Request reference passed to `hunkweave pr`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrRef {
    Number(u64),
    Url {
        host: String,
        owner: String,
        repo: String,
        number: u64,
        url: String,
        is_gitlab: bool,
    },
}

/// Resolved PR/MR metadata needed to fetch base/head commits and build synthetic context.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct PrMetadata {
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub number: u64,
    pub url: String,
    pub clone_url: String,
    pub title: String,
    #[serde(default)]
    pub author: String,
    pub body: String,
    pub base_ref_name: String,
    pub head_ref_name: String,
    pub base_sha: String,
    pub head_sha: String,
}

/// Aggregated multi-repo inputs and synthetic PR context specs returned by `resolve_pr_targets`.
#[derive(Debug, Clone)]
pub struct ResolvedPrBundle {
    pub repos: Vec<RepoInput>,
    pub spec_texts: Vec<(String, String)>,
}

/// One open PR/MR as listed by `gh pr list` / `glab mr list`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct OpenPr {
    pub number: u64,
    pub title: String,
    pub author: String,
    pub url: String,
    pub head_ref: String,
}

/// Trait abstracting PR/MR metadata lookup so tests can inject deterministic mocks.
#[async_trait]
pub trait PrMetadataFetcher: Send + Sync {
    async fn fetch_pr_metadata(&self, pr_ref: &PrRef, cwd: &Path) -> Result<PrMetadata, CoreError>;

    /// Open PRs/MRs of the repository at `repo_root`.
    async fn list_open(&self, _repo_root: &Path) -> Result<Vec<OpenPr>, CoreError> {
        Err(CoreError::Other(
            "listing open pull requests is not supported".to_string(),
        ))
    }
}

/// Runs a host CLI as `(program, cwd, args)`, returning stdout; stderr becomes the error.
pub type CliRunner = fn(&str, &Path, &[&str]) -> Result<Vec<u8>, CoreError>;

/// Default `PrMetadataFetcher` backed by `gh pr view` (GitHub) and `glab mr view` (GitLab).
#[derive(Debug, Clone, Copy)]
pub struct CliPrMetadataFetcher {
    run: CliRunner,
}

impl Default for CliPrMetadataFetcher {
    fn default() -> Self {
        Self { run: cli_output }
    }
}

fn is_valid_host_arg(host: &str) -> bool {
    !host.is_empty()
        && !host.starts_with('-')
        && host.len() <= 253
        && host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':'))
}

impl CliPrMetadataFetcher {
    /// A fetcher whose gh/glab calls go through `run` instead of real processes.
    pub fn with_runner(run: CliRunner) -> Self {
        Self { run }
    }

    /// Whether the repository at `cwd` is served by GitLab, judged by its origin's host:
    /// github.com is GitHub, a host naming gitlab is GitLab, any other host is GitLab only
    /// when glab is installed and logged in to it.
    fn is_gitlab_repo(&self, cwd: &Path) -> bool {
        let Some(host) = origin_host(cwd) else {
            return false;
        };
        if !is_valid_host_arg(&host) {
            return false;
        }
        let name = host_name(&host).to_ascii_lowercase();
        if name == "github.com" {
            return false;
        }
        name.contains("gitlab")
            || (self.run)("glab", cwd, &["auth", "status", "--hostname", &host]).is_ok()
    }
}

#[async_trait]
impl PrMetadataFetcher for CliPrMetadataFetcher {
    async fn fetch_pr_metadata(&self, pr_ref: &PrRef, cwd: &Path) -> Result<PrMetadata, CoreError> {
        let is_gitlab = match pr_ref {
            PrRef::Url { is_gitlab, .. } => *is_gitlab,
            PrRef::Number(_) => self.is_gitlab_repo(cwd),
        };

        if is_gitlab {
            fetch_via_glab(self.run, pr_ref, cwd)
        } else {
            fetch_via_gh(self.run, pr_ref, cwd)
        }
    }

    async fn list_open(&self, repo_root: &Path) -> Result<Vec<OpenPr>, CoreError> {
        if self.is_gitlab_repo(repo_root) {
            let out = (self.run)("glab", repo_root, &["mr", "list", "--output", "json"])?;
            parse_glab_mr_list(&out)
        } else {
            let out = (self.run)(
                "gh",
                repo_root,
                &[
                    "pr",
                    "list",
                    "--limit",
                    "30",
                    "--json",
                    "number,title,author,url,headRefName",
                ],
            )?;
            parse_gh_pr_list(&out)
        }
    }
}

/// Parses a PR/MR number (`42`, `#42`) or GitHub/GitLab URL into a `PrRef`.
pub fn parse_pr_ref(raw: &str) -> Result<PrRef, CoreError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(CoreError::InvalidConfig(
            "PR reference cannot be empty".to_string(),
        ));
    }

    let num_candidate = trimmed.strip_prefix('#').unwrap_or(trimmed);
    if !num_candidate.is_empty() && num_candidate.chars().all(|c| c.is_ascii_digit()) {
        let number = num_candidate
            .parse::<u64>()
            .map_err(|_| CoreError::InvalidConfig(format!("invalid PR number '{trimmed}'")))?;
        return Ok(PrRef::Number(number));
    }

    let (host, segments) = split_https_url(trimmed)?;

    // GitHub: /<owner>/<repo>/pull/<num>[/...]
    if segments.len() >= 4 && segments[2] == "pull" {
        let owner = segments[0].to_string();
        let repo = repo_segment(segments[1], trimmed)?;
        let number = segments[3].parse::<u64>().map_err(|_| {
            CoreError::InvalidConfig(format!("invalid GitHub PR number in '{trimmed}'"))
        })?;
        let canonical = format!("https://{host}/{owner}/{repo}/pull/{number}");
        return Ok(PrRef::Url {
            host,
            owner,
            repo,
            number,
            url: canonical,
            is_gitlab: false,
        });
    }

    // GitLab: /<owner...>/<repo>/-/merge_requests/<num> or /<owner...>/<repo>/merge_requests/<num>
    if let Some(mr_idx) = segments.iter().position(|s| *s == "merge_requests")
        && mr_idx + 1 < segments.len()
        && mr_idx >= 2
    {
        let number = segments[mr_idx + 1].parse::<u64>().map_err(|_| {
            CoreError::InvalidConfig(format!("invalid GitLab MR number in '{trimmed}'"))
        })?;
        let repo_end = if mr_idx >= 1 && segments[mr_idx - 1] == "-" {
            mr_idx - 1
        } else {
            mr_idx
        };
        if repo_end < 2 {
            return Err(CoreError::InvalidConfig(format!(
                "missing owner/repo in GitLab MR URL '{trimmed}'"
            )));
        }
        let owner = segments[..repo_end - 1].join("/");
        let repo = repo_segment(segments[repo_end - 1], trimmed)?;
        let canonical = format!("https://{host}/{owner}/{repo}/-/merge_requests/{number}");
        return Ok(PrRef::Url {
            host,
            owner,
            repo,
            number,
            url: canonical,
            is_gitlab: true,
        });
    }

    Err(CoreError::InvalidConfig(format!(
        "unrecognized PR/MR reference '{trimmed}' (expected PR number, GitHub /pull/<N>, or GitLab /merge_requests/<N>)"
    )))
}

/// Computes the deterministic partial-clone cache path:
/// `<cache_base>/hunkweave/pr-cache/<host>/<owner>/<repo>.git`.
pub fn pr_cache_repo_path(cache_base: &Path, host: &str, owner: &str, repo: &str) -> PathBuf {
    let mut path = cache_base
        .join("hunkweave")
        .join("pr-cache")
        .join(sanitize_cache_segment(host));
    for seg in owner.split('/').filter(|s| !s.is_empty()) {
        path = path.join(sanitize_cache_segment(seg));
    }
    path.join(format!("{}.git", sanitize_cache_segment(repo)))
}

fn sanitize_cache_segment(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
            out.push(ch);
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    let trimmed = out.trim_matches(['.', '-']);
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        "repo".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Returns `$XDG_CACHE_HOME`, Windows `%LOCALAPPDATA%`, or `$HOME/.cache`.
pub fn default_xdg_cache_base() -> Result<PathBuf, CoreError> {
    crate::config::xdg_or_home_dir("XDG_CACHE_HOME", ".cache").ok_or_else(|| {
        CoreError::InvalidConfig(
            "cannot determine cache directory (none of XDG_CACHE_HOME, LOCALAPPDATA, HOME, or USERPROFILE is set)"
                .to_string(),
        )
    })
}

/// Discovers local git repository checkout candidates starting from `cwd`
/// (and immediate subdirectories when `cwd` is a workspace folder).
pub fn discover_local_candidate_dirs(cwd: &Path) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if is_git_worktree(cwd) {
        candidates.push(cwd.to_path_buf());
        return candidates;
    }

    if let Ok(entries) = fs::read_dir(cwd) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() && is_git_worktree(&p) {
                candidates.push(p);
            }
        }
    }
    candidates.sort();
    candidates
}

/// One PR resolved into a local repository, its synthetic spec and its metadata.
#[derive(Debug, Clone)]
pub struct ResolvedPr {
    pub repo: RepoInput,
    pub spec: (String, String),
    pub meta: PrMetadata,
    /// The commits `repo`'s refs pointed at when this PR was resolved.
    pub base_commit: String,
    pub head_commit: String,
}

impl ResolvedPr {
    /// `repo` diffing the resolved commits, so a later fetch that re-pins the refs leaves it alone.
    pub fn pinned_repo(&self) -> RepoInput {
        RepoInput {
            scope: DiffScope::CommitRefs {
                base_sha: self.base_commit.clone(),
                head_sha: self.head_commit.clone(),
            },
            ..self.repo.clone()
        }
    }
}

/// The URL as the parser rebuilds it, so one PR has one spelling.
fn canonical_pr_url(raw: &str) -> Result<String, CoreError> {
    match parse_pr_ref(raw)? {
        PrRef::Url { url, .. } => Ok(url),
        PrRef::Number(_) => Err(CoreError::Other(format!(
            "unexpected PR url from the host: {raw}"
        ))),
    }
}

/// The synthetic spec a PR contributes: its title and description.
pub fn pr_spec(meta: &PrMetadata) -> (String, String) {
    (
        spec_name(meta.number, &meta.owner, &meta.repo),
        format!(
            "# {}\nURL: {}\nBase: {} -> Head: {}\n\n{}",
            meta.title, meta.url, meta.base_ref_name, meta.head_ref_name, meta.body
        ),
    )
}

fn spec_name(number: u64, owner: &str, repo: &str) -> String {
    format!("PR #{number} ({owner}/{repo})")
}

/// The name of the spec [`pr_spec`] gives the PR at `url`.
pub fn pr_spec_name(url: &str) -> Option<String> {
    match parse_pr_ref(url).ok()? {
        PrRef::Url {
            owner,
            repo,
            number,
            ..
        } => Some(spec_name(number, &owner, &repo)),
        PrRef::Number(_) => None,
    }
}

/// Resolves one PR into a local git repository (never a diff-only fallback):
/// - Matching local checkout -> fetches into `refs/hunkweave/pr/<num>/{base,head}` without touching `HEAD`.
/// - Standalone without matching checkout -> `git clone --filter=blob:none --no-checkout` into `pr-cache`.
pub async fn resolve_pr(
    raw: &str,
    fetcher: &dyn PrMetadataFetcher,
    local_candidates: &[PathBuf],
    cache_base: &Path,
    cwd: &Path,
) -> Result<ResolvedPr, CoreError> {
    let parsed = parse_pr_ref(raw)?;
    let mut meta = fetcher.fetch_pr_metadata(&parsed, cwd).await?;
    validate_pr_metadata(&meta)?;
    meta.url = canonical_pr_url(&meta.url)?;
    let (root, is_readonly_cache, pinned) = if let Some((local_root, remote_name)) =
        find_matching_local_checkout(&meta, local_candidates)
    {
        let remote_target = remote_name.as_deref().unwrap_or(meta.clone_url.as_str());
        let pinned = ensure_pr_refs_fetched(&local_root, remote_target, &meta)?;
        (local_root, false, pinned)
    } else {
        let cache_path = pr_cache_repo_path(cache_base, &meta.host, &meta.owner, &meta.repo);
        let lock = cache_lock(&cache_path);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        ensure_partial_clone(&cache_path, &meta)?;
        let pinned = ensure_pr_refs_fetched(&cache_path, "origin", &meta)?;
        (cache_path, true, pinned)
    };
    let PinnedRefs {
        base_ref,
        head_ref,
        base_commit,
        head_commit,
    } = pinned;
    Ok(ResolvedPr {
        repo: RepoInput {
            repo_id: sanitize_slug(&meta.repo),
            root,
            scope: DiffScope::CommitRefs {
                base_sha: base_ref,
                head_sha: head_ref,
            },
            branch_hint: Some(meta.head_ref_name.clone()),
            pr_url: Some(meta.url.clone()),
            is_readonly_cache,
            exclude_untracked: false,
        },
        spec: pr_spec(&meta),
        meta,
        base_commit,
        head_commit,
    })
}

/// `hunkweave pr`: several PRs, ids disambiguated, specs optional.
pub async fn resolve_pr_targets(
    pr_inputs: &[String],
    fetcher: &dyn PrMetadataFetcher,
    local_candidates: &[PathBuf],
    cache_base: &Path,
    include_pr_context: bool,
) -> Result<ResolvedPrBundle, CoreError> {
    if pr_inputs.is_empty() {
        return Err(CoreError::InvalidConfig(
            "at least one PR URL or number is required".to_string(),
        ));
    }
    let cwd = env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let mut used_ids = HashSet::new();
    let mut repos = Vec::with_capacity(pr_inputs.len());
    let mut spec_texts = Vec::new();
    for raw in pr_inputs {
        let resolved = resolve_pr(raw, fetcher, local_candidates, cache_base, &cwd).await?;
        let mut repo = resolved.pinned_repo();
        repo.repo_id = disambiguate_slug(&repo.repo_id, &mut used_ids);
        repos.push(repo);
        if include_pr_context {
            spec_texts.push(resolved.spec);
        }
    }
    Ok(ResolvedPrBundle { repos, spec_texts })
}

/// One lock per cache clone, so two PRs of one repository never clone or fetch into it at once.
/// Uses `Weak` entries and prunes dead slots so the global map never grows unboundedly.
fn cache_lock(cache_path: &Path) -> Arc<Mutex<()>> {
    static LOCKS: LazyLock<Mutex<HashMap<PathBuf, Weak<Mutex<()>>>>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));
    let mut map = LOCKS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(existing) = map.get(cache_path).and_then(Weak::upgrade) {
        return existing;
    }
    if map.len() > 64 {
        map.retain(|_, weak| weak.strong_count() > 0);
    }
    let fresh = Arc::new(Mutex::new(()));
    map.insert(cache_path.to_path_buf(), Arc::downgrade(&fresh));
    fresh
}

fn ensure_partial_clone(cache_path: &Path, meta: &PrMetadata) -> Result<(), CoreError> {
    if is_usable_clone(cache_path) {
        return Ok(());
    }
    // Leftover of an interrupted run: not a repository, so it only blocks the clone.
    if cache_path.exists() {
        fs::remove_dir_all(cache_path)?;
    }
    if let Some(parent) = cache_path.parent() {
        let parent_existed = parent.exists();
        fs::create_dir_all(parent)?;
        #[cfg(unix)]
        if !parent_existed || parent.file_name().is_some_and(|n| n == "pr-cache") {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
    }

    // Clone next to the target and rename, so the cache path only ever holds a full clone.
    let mut partial_name = cache_path
        .file_name()
        .map(|n| n.to_os_string())
        .unwrap_or_default();
    partial_name.push(".partial");
    let partial_path = cache_path.with_file_name(partial_name);
    if partial_path.exists() {
        fs::remove_dir_all(&partial_path)?;
    }

    let out = Command::new("git")
        .args([
            "clone",
            "--filter=blob:none",
            "--no-checkout",
            "--end-of-options",
        ])
        .arg(&meta.clone_url)
        .arg(&partial_path)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .map_err(git_spawn_error)?;

    if !out.status.success() {
        let _ = fs::remove_dir_all(&partial_path);
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(CoreError::Git(format!(
            "git clone --filter=blob:none --no-checkout {} failed: {stderr}",
            meta.clone_url
        )));
    }
    fs::rename(&partial_path, cache_path)?;
    Ok(())
}

fn is_usable_clone(cache_path: &Path) -> bool {
    let git_dir = cache_path.join(".git");
    git_dir.join("HEAD").is_file()
        && Command::new("git")
            .arg("--git-dir")
            .arg(&git_dir)
            .args(["rev-parse", "--git-dir"])
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .is_ok_and(|out| out.status.success())
}

/// Rejects PR metadata that git could read as an option or as refspec syntax.
fn validate_pr_metadata(meta: &PrMetadata) -> Result<(), CoreError> {
    for (label, name) in [
        ("base branch", &meta.base_ref_name),
        ("head branch", &meta.head_ref_name),
    ] {
        let bad_char = |c: char| {
            c.is_whitespace()
                || c.is_control()
                || matches!(c, ':' | '^' | '~' | '?' | '*' | '[' | '\\')
        };
        if name.is_empty()
            || name.starts_with('-')
            || name.contains("..")
            || name.contains(bad_char)
        {
            return Err(CoreError::InvalidConfig(format!(
                "refusing unsafe {label} name '{name}' from PR metadata"
            )));
        }
    }
    for (label, sha) in [("base", &meta.base_sha), ("head", &meta.head_sha)] {
        if !matches!(sha.len(), 40 | 64) || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(CoreError::InvalidConfig(format!(
                "refusing malformed {label} commit id '{sha}' from PR metadata"
            )));
        }
    }
    Ok(())
}

struct PinnedRefs {
    base_ref: String,
    head_ref: String,
    base_commit: String,
    head_commit: String,
}

fn ensure_pr_refs_fetched(
    repo_root: &Path,
    remote_target: &str,
    meta: &PrMetadata,
) -> Result<PinnedRefs, CoreError> {
    validate_pr_metadata(meta)?;
    let base_ref = format!("refs/hunkweave/pr/{}/base", meta.number);
    let head_ref = format!("refs/hunkweave/pr/{}/head", meta.number);

    let base_fallbacks = vec![format!("refs/heads/{}", meta.base_ref_name)];
    fetch_and_pin_ref(
        repo_root,
        remote_target,
        &meta.base_sha,
        &base_ref,
        &base_fallbacks,
    )?;

    let head_fallbacks = vec![
        format!("refs/pull/{}/head", meta.number),
        format!("refs/merge-requests/{}/head", meta.number),
        format!("refs/heads/{}", meta.head_ref_name),
    ];
    fetch_and_pin_ref(
        repo_root,
        remote_target,
        &meta.head_sha,
        &head_ref,
        &head_fallbacks,
    )?;

    // Diff from where the PR forked, not from the base branch's current tip; otherwise
    // everything merged to the base since then shows up as reverted.
    let mut base_commit = meta.base_sha.clone();
    if let Some(fork_point) = merge_base(repo_root, &meta.base_sha, &meta.head_sha)
        && fork_point != meta.base_sha
    {
        update_ref(repo_root, &base_ref, &fork_point)?;
        base_commit = fork_point;
    }

    Ok(PinnedRefs {
        base_ref,
        head_ref,
        base_commit,
        head_commit: meta.head_sha.clone(),
    })
}

fn merge_base(repo_root: &Path, base_sha: &str, head_sha: &str) -> Option<String> {
    let out = Command::new("git")
        .arg("-C")
        .arg(repo_root)
        .args(["merge-base", base_sha, head_sha])
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .ok()?;
    let sha = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (out.status.success() && !sha.is_empty()).then_some(sha)
}

fn update_ref(repo_root: &Path, dest_ref: &str, target_sha: &str) -> Result<(), CoreError> {
    let update_out = Command::new("git")
        .arg("-C")
        .arg(repo_root)
        .args(["update-ref", dest_ref, target_sha])
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .map_err(git_spawn_error)?;
    if !update_out.status.success() {
        let stderr = String::from_utf8_lossy(&update_out.stderr)
            .trim()
            .to_string();
        return Err(CoreError::Git(format!(
            "git update-ref {dest_ref} {target_sha} failed: {stderr}"
        )));
    }
    Ok(())
}

fn fetch_and_pin_ref(
    repo_root: &Path,
    remote_target: &str,
    target_sha: &str,
    dest_ref: &str,
    fallback_src_refs: &[String],
) -> Result<(), CoreError> {
    if !commit_exists_locally(repo_root, target_sha) {
        let sha_refspec = format!("{target_sha}:{dest_ref}");
        let direct_ok = run_git_status(
            repo_root,
            &[
                "fetch",
                "--no-tags",
                "--force",
                "--end-of-options",
                remote_target,
                &sha_refspec,
            ],
        );
        if !direct_ok || !commit_exists_locally(repo_root, target_sha) {
            for src in fallback_src_refs {
                let refspec = format!("{src}:{dest_ref}");
                if run_git_status(
                    repo_root,
                    &[
                        "fetch",
                        "--no-tags",
                        "--force",
                        "--end-of-options",
                        remote_target,
                        &refspec,
                    ],
                ) && commit_exists_locally(repo_root, target_sha)
                {
                    break;
                }
            }
        }
    }

    if !commit_exists_locally(repo_root, target_sha) {
        return Err(CoreError::Git(format!(
            "failed to fetch commit {target_sha} into {dest_ref} from {remote_target}"
        )));
    }

    update_ref(repo_root, dest_ref, target_sha)
}

fn commit_exists_locally(repo_root: &Path, sha: &str) -> bool {
    let spec = format!("{sha}^{{commit}}");
    run_git_status(repo_root, &["cat-file", "-e", &spec])
}

fn run_git_status(repo_root: &Path, args: &[&str]) -> bool {
    Command::new("git")
        .arg("-C")
        .arg(repo_root)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .is_ok_and(|out| out.status.success())
}

fn is_git_worktree(dir: &Path) -> bool {
    run_git_status(dir, &["rev-parse", "--show-toplevel"])
}

fn find_matching_local_checkout(
    meta: &PrMetadata,
    candidates: &[PathBuf],
) -> Option<(PathBuf, Option<String>)> {
    let expected_slug = (
        meta.owner.to_ascii_lowercase(),
        meta.repo.to_ascii_lowercase(),
    );

    for candidate in candidates {
        if !candidate.exists() {
            continue;
        }
        let Ok(top_out) = Command::new("git")
            .arg("-C")
            .arg(candidate)
            .args(["rev-parse", "--show-toplevel"])
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
        else {
            continue;
        };
        if !top_out.status.success() {
            continue;
        }
        let toplevel = PathBuf::from(String::from_utf8_lossy(&top_out.stdout).trim());

        let Ok(rem_out) = Command::new("git")
            .arg("-C")
            .arg(&toplevel)
            .args(["remote", "-v"])
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
        else {
            continue;
        };
        if !rem_out.status.success() {
            continue;
        }
        let text = String::from_utf8_lossy(&rem_out.stdout);
        for line in text.lines() {
            let mut parts = line.split_whitespace();
            let Some(remote_name) = parts.next() else {
                continue;
            };
            let Some(remote_url) = parts.next() else {
                continue;
            };
            if let Some(remote) = normalize_remote_slug(remote_url)
                && remote.host.eq_ignore_ascii_case(if remote.web {
                    &meta.host
                } else {
                    host_name(&meta.host)
                })
                && (
                    remote.owner.to_ascii_lowercase(),
                    remote.repo.to_ascii_lowercase(),
                ) == expected_slug
            {
                return Some((toplevel, Some(remote_name.to_string())));
            }
            if remote_url == meta.clone_url {
                return Some((toplevel, Some(remote_name.to_string())));
            }
        }
    }

    None
}

struct RemoteSlug {
    /// For a web remote the authority (non-default port kept), else the host name.
    host: String,
    owner: String,
    repo: String,
    /// An http(s) remote, whose port is the PR's web port; an ssh port says nothing about it.
    web: bool,
}

fn normalize_remote_slug(remote_url: &str) -> Option<RemoteSlug> {
    let trimmed = remote_url.trim().trim_end_matches('/');
    let slug = |host: &str, path: &str, web: bool| {
        let (owner, repo) = split_owner_repo(path)?;
        Some(RemoteSlug {
            host: host.to_string(),
            owner,
            repo,
            web,
        })
    };
    if let Some(rest) = trimmed.strip_prefix("git@")
        && let Some((host, path)) = rest.split_once(':')
    {
        return slug(host, path, false);
    }

    for (scheme, default_port) in [
        ("https://", Some("443")),
        ("http://", Some("80")),
        ("ssh://", None),
        ("git://", None),
    ] {
        if let Some(rest) = trimmed.strip_prefix(scheme) {
            let without_auth = rest.rsplit_once('@').map(|(_, r)| r).unwrap_or(rest);
            let (host_port, path) = without_auth.split_once('/')?;
            let (host, port) = match host_port.split_once(':') {
                Some((host, port)) => (host, Some(port)),
                None => (host_port, None),
            };
            return match (default_port, port) {
                (Some(default), Some(port)) if port != default => {
                    slug(&format!("{host}:{port}"), path, true)
                }
                (Some(_), _) => slug(host, path, true),
                (None, _) => slug(host, path, false),
            };
        }
    }
    None
}

fn split_owner_repo(raw_path: &str) -> Option<(String, String)> {
    let clean = raw_path.trim_start_matches('/').trim_end_matches('/');
    let clean = clean.strip_suffix(".git").unwrap_or(clean);
    let segments: Vec<&str> = clean.split('/').filter(|s| !s.is_empty()).collect();
    if segments.len() < 2 {
        return None;
    }
    let repo = segments[segments.len() - 1].to_string();
    let owner = segments[..segments.len() - 1].join("/");
    Some((owner, repo))
}

fn split_https_url(raw: &str) -> Result<(String, Vec<&str>), CoreError> {
    let without_query = raw
        .split(['?', '#'])
        .next()
        .unwrap_or(raw)
        .trim_end_matches('/');
    let (rest, default_port) = match without_query.strip_prefix("https://") {
        Some(rest) => (rest, "443"),
        None => (
            without_query.strip_prefix("http://").ok_or_else(|| {
                CoreError::InvalidConfig(format!("expected http(s) PR URL, got '{raw}'"))
            })?,
            "80",
        ),
    };
    let (host_port, path) = rest
        .split_once('/')
        .ok_or_else(|| CoreError::InvalidConfig(format!("missing path in PR URL '{raw}'")))?;
    let unsupported = || CoreError::InvalidConfig(format!("unsupported PR URL '{raw}'"));
    let (host, port) = match host_port.split_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (host_port, None),
    };
    if port.is_some_and(|p| p.is_empty() || !p.chars().all(|c| c.is_ascii_digit())) {
        return Err(unsupported());
    }
    let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    let plain = |s: &str| {
        !s.is_empty()
            && s != "."
            && s != ".."
            && !s.starts_with('-')
            && s.chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    };
    // GitLab's `/-/merge_requests` separator is the one allowed `-` segment.
    let separator = |i: usize| segments[i] == "-" && segments.get(i + 1) == Some(&"merge_requests");
    if !plain(host) || !(0..segments.len()).all(|i| separator(i) || plain(segments[i])) {
        return Err(unsupported());
    }
    // Another port is another server, so it stays part of the host.
    let authority = match port {
        Some(port) if port != default_port => format!("{host}:{port}"),
        _ => host.to_string(),
    };
    Ok((authority, segments))
}

/// The host of an authority, without its port.
fn host_name(authority: &str) -> &str {
    authority.split(':').next().unwrap_or(authority)
}

/// The repository name of a PR URL, `.git` stripped; never empty, `.` or `..`.
fn repo_segment(segment: &str, raw: &str) -> Result<String, CoreError> {
    let repo = segment.strip_suffix(".git").unwrap_or(segment);
    if repo.is_empty() || repo == "." || repo == ".." {
        return Err(CoreError::InvalidConfig(format!(
            "unsupported PR URL '{raw}'"
        )));
    }
    Ok(repo.to_string())
}

/// The host of the `origin` remote of the repository at `cwd`.
fn origin_host(cwd: &Path) -> Option<String> {
    let out = Command::new("git")
        .arg("-C")
        .arg(cwd)
        .args(["remote", "get-url", "origin"])
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    normalize_remote_slug(String::from_utf8_lossy(&out.stdout).trim()).map(|r| r.host)
}

/// Runs `program` in `cwd`; stderr becomes the error (it carries "not logged in" and similar).
fn cli_output(program: &str, cwd: &Path, args: &[&str]) -> Result<Vec<u8>, CoreError> {
    let out = Command::new(program)
        .current_dir(cwd)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .map_err(|err| spawn_error(program, err))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(CoreError::Other(format!("{program}: {stderr}")));
    }
    Ok(out.stdout)
}

/// Public alias of the CLI runner, for the missing-CLI test.
pub fn gh_command(program: &str, cwd: &Path, args: &[&str]) -> Result<Vec<u8>, CoreError> {
    cli_output(program, cwd, args)
}

pub fn parse_gh_pr_list(json: &[u8]) -> Result<Vec<OpenPr>, CoreError> {
    let items: Vec<Value> = serde_json::from_slice(json)?;
    Ok(items
        .iter()
        .filter_map(|v| {
            Some(OpenPr {
                number: v["number"].as_u64()?,
                title: v["title"].as_str().unwrap_or("").to_string(),
                author: v["author"]["login"].as_str().unwrap_or("").to_string(),
                url: v["url"].as_str()?.to_string(),
                head_ref: v["headRefName"].as_str().unwrap_or("").to_string(),
            })
        })
        .collect())
}

pub fn parse_glab_mr_list(json: &[u8]) -> Result<Vec<OpenPr>, CoreError> {
    let items: Vec<Value> = serde_json::from_slice(json)?;
    Ok(items
        .iter()
        .filter_map(|v| {
            Some(OpenPr {
                number: v["iid"].as_u64()?,
                title: v["title"].as_str().unwrap_or("").to_string(),
                author: v["author"]["username"].as_str().unwrap_or("").to_string(),
                url: v["web_url"].as_str()?.to_string(),
                head_ref: v["source_branch"].as_str().unwrap_or("").to_string(),
            })
        })
        .collect())
}

fn pr_target_arg(pr_ref: &PrRef) -> String {
    match pr_ref {
        PrRef::Number(n) => n.to_string(),
        PrRef::Url { url, .. } => url.clone(),
    }
}

fn fetch_via_gh(run: CliRunner, pr_ref: &PrRef, cwd: &Path) -> Result<PrMetadata, CoreError> {
    let target_arg = pr_target_arg(pr_ref);
    let out = run(
        "gh",
        cwd,
        &[
            "pr",
            "view",
            &target_arg,
            "--json",
            "number,url,title,body,author,baseRefName,headRefName,baseRefOid,headRefOid",
        ],
    )?;
    metadata_from_gh_json(&out)
}

/// Builds `PrMetadata` from `gh pr view --json` output.
pub fn metadata_from_gh_json(json: &[u8]) -> Result<PrMetadata, CoreError> {
    let val: Value = serde_json::from_slice(json)?;
    let number = val["number"]
        .as_u64()
        .ok_or_else(|| CoreError::Other("gh pr view JSON missing 'number'".into()))?;
    let url = val["url"]
        .as_str()
        .ok_or_else(|| CoreError::Other("gh pr view JSON missing 'url'".into()))?
        .to_string();
    let (host, owner, repo) = match parse_pr_ref(&url)? {
        PrRef::Url {
            host, owner, repo, ..
        } => (host, owner, repo),
        PrRef::Number(_) => {
            return Err(CoreError::Other(format!(
                "unexpected PR url returned by gh: {url}"
            )));
        }
    };

    Ok(PrMetadata {
        clone_url: format!("https://{host}/{owner}/{repo}.git"),
        host,
        owner,
        repo,
        number,
        url,
        title: val["title"].as_str().unwrap_or("").to_string(),
        author: val["author"]["login"].as_str().unwrap_or("").to_string(),
        body: val["body"].as_str().unwrap_or("").to_string(),
        base_ref_name: val["baseRefName"].as_str().unwrap_or("main").to_string(),
        head_ref_name: val["headRefName"].as_str().unwrap_or("HEAD").to_string(),
        base_sha: val["baseRefOid"]
            .as_str()
            .ok_or_else(|| CoreError::Other("gh pr view JSON missing 'baseRefOid'".into()))?
            .to_string(),
        head_sha: val["headRefOid"]
            .as_str()
            .ok_or_else(|| CoreError::Other("gh pr view JSON missing 'headRefOid'".into()))?
            .to_string(),
    })
}

fn fetch_via_glab(run: CliRunner, pr_ref: &PrRef, cwd: &Path) -> Result<PrMetadata, CoreError> {
    let target_arg = pr_target_arg(pr_ref);
    let out = run(
        "glab",
        cwd,
        &["mr", "view", &target_arg, "--output", "json"],
    )?;
    metadata_from_glab_json(&out)
}

/// Builds `PrMetadata` from `glab mr view --output json` output.
pub fn metadata_from_glab_json(json: &[u8]) -> Result<PrMetadata, CoreError> {
    let val: Value = serde_json::from_slice(json)?;
    let number = val["iid"]
        .as_u64()
        .ok_or_else(|| CoreError::Other("glab mr view JSON missing 'iid'".into()))?;
    let url = val["web_url"]
        .as_str()
        .ok_or_else(|| CoreError::Other("glab mr view JSON missing 'web_url'".into()))?
        .to_string();
    let (host, owner, repo) = match parse_pr_ref(&url)? {
        PrRef::Url {
            host, owner, repo, ..
        } => (host, owner, repo),
        PrRef::Number(_) => {
            return Err(CoreError::Other(format!(
                "unexpected MR url returned by glab: {url}"
            )));
        }
    };

    let base_sha = val["diff_refs"]["base_sha"]
        .as_str()
        .ok_or_else(|| CoreError::Other("glab mr view JSON missing 'diff_refs.base_sha'".into()))?
        .to_string();
    let head_sha = val["diff_refs"]["head_sha"]
        .as_str()
        .or_else(|| val["sha"].as_str())
        .ok_or_else(|| CoreError::Other("glab mr view JSON missing 'diff_refs.head_sha'".into()))?
        .to_string();

    Ok(PrMetadata {
        clone_url: format!("https://{host}/{owner}/{repo}.git"),
        host,
        owner,
        repo,
        number,
        url,
        title: val["title"].as_str().unwrap_or("").to_string(),
        author: val["author"]["username"].as_str().unwrap_or("").to_string(),
        body: val["description"].as_str().unwrap_or("").to_string(),
        base_ref_name: val["target_branch"].as_str().unwrap_or("main").to_string(),
        head_ref_name: val["source_branch"].as_str().unwrap_or("HEAD").to_string(),
        base_sha,
        head_sha,
    })
}
