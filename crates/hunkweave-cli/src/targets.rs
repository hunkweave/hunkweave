use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use hunkweave_core::discover;
use hunkweave_core::git::{DiffScope, RepoInput};
use hunkweave_core::types::CoreError;

/// Parsed and scope-resolved repository target prior to `repo_id` disambiguation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedTarget {
    pub path: PathBuf,
    pub scope: DiffScope,
}

/// Parses a single CLI target argument (e.g. `main..HEAD`, `./repo:main..HEAD`, `./repo`)
/// relative to `base_dir` and applies `--staged` / `--working-tree` overrides.
pub fn parse_target_arg(
    arg: &str,
    base_dir: &Path,
    staged: bool,
    working_tree: bool,
) -> Result<ResolvedTarget, CoreError> {
    if staged && working_tree {
        return Err(CoreError::InvalidConfig(
            "cannot combine --staged and --working-tree".to_string(),
        ));
    }

    let trimmed = arg.trim();
    if trimmed.is_empty() {
        return Err(CoreError::InvalidConfig(
            "target argument cannot be empty".to_string(),
        ));
    }

    let direct_path = join_target_path(base_dir, trimmed);
    let (path, explicit_range) = if direct_path.is_dir() {
        (direct_path, None)
    } else if let Some((path_part, range_part)) = split_path_and_range(trimmed, base_dir) {
        let repo_path = join_target_path(base_dir, path_part);
        if !repo_path.is_dir() {
            return Err(CoreError::NotFound(format!(
                "repository target does not exist: '{}'",
                repo_path.display()
            )));
        }
        (repo_path, Some(range_part.to_string()))
    } else if looks_like_filesystem_path(trimmed) {
        return Err(CoreError::NotFound(format!(
            "repository target does not exist: '{}'",
            direct_path.display()
        )));
    } else {
        // A range or a bare rev, both relative to the current directory.
        let here = join_target_path(base_dir, ".");
        ensure_git_repo(&here)?;
        if trimmed.contains("..") {
            (here, Some(trimmed.to_string()))
        } else if verify_git_ref(base_dir, trimmed) {
            (here, Some(format!("{trimmed}..HEAD")))
        } else {
            return Err(CoreError::NotFound(format!(
                "target path or git range not found: '{trimmed}'"
            )));
        }
    };
    ensure_git_repo(&path)?;

    let scope = match (explicit_range, staged, working_tree) {
        (Some(_), true, _) => {
            return Err(CoreError::InvalidConfig(format!(
                "cannot combine explicit range '{trimmed}' with --staged"
            )));
        }
        (Some(range), false, true) => DiffScope::RangePlusWorkingTree(range),
        (Some(range), false, false) => DiffScope::Range(range),
        (None, true, _) => DiffScope::WorkingTree { staged_only: true },
        (None, false, true) => DiffScope::WorkingTree { staged_only: false },
        (None, false, false) => detect_auto_scope(&path)?,
    };

    Ok(ResolvedTarget { path, scope })
}

/// Resolves 0 or more CLI target strings into disambiguated `RepoInput` values.
/// Empty `args` defaults to `["."]`.
pub fn resolve_targets(
    args: &[String],
    base_dir: &Path,
    staged: bool,
    working_tree: bool,
) -> Result<Vec<RepoInput>, CoreError> {
    let raw_args: Vec<String> = if args.is_empty() {
        vec![".".to_string()]
    } else {
        args.to_vec()
    };

    let mut used_ids = HashSet::new();
    let mut repos = Vec::with_capacity(raw_args.len());

    for arg in &raw_args {
        let resolved = parse_target_arg(arg, base_dir, staged, working_tree)?;
        let root = repo_toplevel_or_self(&canonical_or_original(&resolved.path));
        let raw_slug = derive_repo_slug(&root);
        let repo_id = disambiguate_slug(&raw_slug, &mut used_ids);

        repos.push(RepoInput {
            repo_id,
            root,
            scope: resolved.scope,
            branch_hint: None,
            pr_url: None,
            is_readonly_cache: false,
            exclude_untracked: false,
        });
    }

    Ok(repos)
}

pub use hunkweave_core::collect::{collect_commit_subjects, log_range_for};

/// Fails with a readable message when `path` is not inside a git repository.
pub fn ensure_git_repo(path: &Path) -> Result<(), CoreError> {
    let out = run_git(path, &["rev-parse", "--git-dir"])?;
    if out.status.success() {
        Ok(())
    } else {
        Err(CoreError::Other(format!(
            "{} is not inside a git repository",
            canonical_or_original(path).display()
        )))
    }
}

/// Maps a failure to start `git` to a readable error.
pub(crate) fn git_spawn_error(err: std::io::Error) -> CoreError {
    if err.kind() == std::io::ErrorKind::NotFound {
        CoreError::Other("git was not found on PATH".to_string())
    } else {
        CoreError::Io(err)
    }
}

fn join_target_path(base_dir: &Path, raw: &str) -> PathBuf {
    let path = Path::new(raw);
    if path.is_absolute() || base_dir == Path::new(".") {
        path.to_path_buf()
    } else {
        base_dir.join(path)
    }
}

fn looks_like_filesystem_path(arg: &str) -> bool {
    arg == "."
        || arg == ".."
        || arg.starts_with("./")
        || arg.starts_with("../")
        || arg.starts_with('/')
        || arg.contains('\\')
}

fn split_path_and_range<'a>(arg: &'a str, base_dir: &Path) -> Option<(&'a str, &'a str)> {
    let (path_part, range_part) = arg.rsplit_once(':')?;
    if range_part.is_empty() {
        return None;
    }
    if path_part.is_empty() {
        // `:main..HEAD` shorthand targets the current directory.
        return range_part.contains("..").then_some((".", range_part));
    }
    let candidate = join_target_path(base_dir, path_part);
    if candidate.is_dir()
        || looks_like_filesystem_path(path_part)
        || path_part.contains('/')
        || range_part.contains("..")
    {
        Some((path_part, range_part))
    } else {
        None
    }
}

fn detect_auto_scope(repo_root: &Path) -> Result<DiffScope, CoreError> {
    discover::detect_default_scope(repo_root)
}

fn verify_git_ref(repo_root: &Path, rev: &str) -> bool {
    if rev.is_empty()
        || rev.starts_with('-')
        || rev.contains('\0')
        || rev.chars().any(char::is_whitespace)
        || rev.chars().any(char::is_control)
    {
        return false;
    }
    let Ok(out) = run_git(
        repo_root,
        &["rev-parse", "--verify", "--quiet", "--end-of-options", rev],
    ) else {
        return false;
    };
    out.status.success()
}

fn run_git(repo_root: &Path, args: &[&str]) -> Result<std::process::Output, CoreError> {
    Command::new("git")
        .arg("-C")
        .arg(repo_root)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .map_err(git_spawn_error)
}

/// A subdirectory target reviews its whole repo, so ids and hashes match a run from the root.
fn repo_toplevel_or_self(path: &Path) -> PathBuf {
    match run_git(path, &["rev-parse", "--show-toplevel"]) {
        Ok(out) if out.status.success() => {
            let top = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if top.is_empty() {
                path.to_path_buf()
            } else {
                canonical_or_original(Path::new(&top))
            }
        }
        _ => path.to_path_buf(),
    }
}

fn canonical_or_original(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

pub(crate) fn derive_repo_slug(root: &Path) -> String {
    discover::derive_repo_slug(root)
}

pub(crate) fn disambiguate_slug(base: &str, used: &mut HashSet<String>) -> String {
    discover::disambiguate_slug(base, used)
}
