//! Builds a review's ledger and prompt context from its selection.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::config::{Config, IgnoreMatcher};
use crate::git::{
    DiffScope, RawFileDiff, RawHunk, RawRepoDiff, RepoInput, collect_repo_diff_with_options,
    compute_working_tree_fingerprint,
};
use crate::ledger::build_hunk_ledger;
use crate::noise::is_sensitive_path;
use crate::types::{CoreError, FileRole, FileStatus, HunkLedger, NoiseClass};
use thiserror::Error;

/// Maximum bytes read for any local spec file sent into AI prompts (2 MiB).
pub const MAX_SPEC_FILE_BYTES: u64 = 2 * 1024 * 1024;

use crate::selection::{ReviewSelection, normalize_exclude_globs};

#[derive(Debug, Clone)]
pub struct ReviewData {
    pub ledger: HunkLedger,
    pub repos: Vec<RepoInput>,
    pub spec_texts: Vec<(String, String)>,
    pub commit_subjects: Vec<String>,
    pub wt_fingerprint: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreviewFileSummary {
    pub repo_id: String,
    pub repo_name: String,
    pub rel_path: String,
    pub role: FileRole,
    pub noise: NoiseClass,
    pub is_sensitive: bool,
    pub added: usize,
    pub removed: usize,
    pub excluded: bool,
}

#[derive(Debug, Error)]
pub enum CollectError {
    #[error("repository no longer exists: {0}")]
    MissingRepo(String),
    #[error("spec file not found: {0}")]
    MissingSpec(String),
    #[error("{0}")]
    PullRequest(String),
    #[error(transparent)]
    Core(#[from] CoreError),
}

/// Re-fetches every PR in the selection so its current head is reviewed. Blocking.
pub fn refresh_pull_requests(
    selection: &ReviewSelection,
    host: &dyn crate::pr::PrMetadataFetcher,
    cache_base: &std::path::Path,
) -> Result<ReviewSelection, CollectError> {
    let mut next = selection.clone();
    for repo in next.repos.iter_mut() {
        let Some(url) = repo.pr_url.clone() else {
            continue;
        };
        // A cache clone is not a checkout: offered as one, it would lose its read-only flag.
        let candidates = if repo.is_readonly_cache {
            Vec::new()
        } else {
            vec![repo.root.clone()]
        };
        // A deleted cache clone is recreated by the resolve, but gh/glab cannot start inside it.
        let cwd = if repo.is_readonly_cache && !repo.root.is_dir() {
            std::env::temp_dir()
        } else {
            repo.root.clone()
        };
        let resolved = futures::executor::block_on(crate::pr::resolve_pr(
            &url,
            host,
            &candidates,
            cache_base,
            &cwd,
        ))
        .map_err(|err| {
            CollectError::PullRequest(format!("could not refresh pull request {url}: {err}"))
        })?;
        // Same repo_id, so hunk ids and reviewed marks stay put.
        let repo_id = std::mem::take(&mut repo.repo_id);
        *repo = resolved.pinned_repo();
        repo.repo_id = repo_id;
        // Exactly this PR's old spec (it may have been renamed); a review opened without PR
        // context has none and stays without it.
        let old_name = crate::pr::pr_spec_name(&url);
        if let Some(spec) = next
            .extra_specs
            .iter_mut()
            .find(|s| Some(&s.0) == old_name.as_ref())
        {
            *spec = resolved.spec;
        }
    }
    Ok(next)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ExcludeCategory {
    Generated,
    BulkData,
    Tests,
    Docs,
    Config,
    Migrations,
}

fn parse_exclude_category(token: &str) -> Option<ExcludeCategory> {
    match token.trim().to_ascii_lowercase().as_str() {
        "@generated" => Some(ExcludeCategory::Generated),
        "@bulk" => Some(ExcludeCategory::BulkData),
        "@tests" => Some(ExcludeCategory::Tests),
        "@docs" => Some(ExcludeCategory::Docs),
        "@config" => Some(ExcludeCategory::Config),
        "@migrations" => Some(ExcludeCategory::Migrations),
        _ => None,
    }
}

fn matches_category(cat: ExcludeCategory, noise: NoiseClass, role: FileRole) -> bool {
    match cat {
        ExcludeCategory::Generated => noise == NoiseClass::Generated,
        ExcludeCategory::BulkData => noise == NoiseClass::BulkData,
        ExcludeCategory::Tests => role == FileRole::Test,
        ExcludeCategory::Docs => role == FileRole::Docs,
        ExcludeCategory::Config => role == FileRole::Config,
        ExcludeCategory::Migrations => role == FileRole::Migration,
    }
}

enum ExcludeRuleKind {
    Category(ExcludeCategory),
    Path {
        exact: String,
        matcher: IgnoreMatcher,
    },
}

struct ExcludeRule {
    negated: bool,
    kind: ExcludeRuleKind,
}

impl ExcludeRule {
    fn matches_path(&self, rel_path: &str) -> bool {
        match &self.kind {
            ExcludeRuleKind::Path { exact, matcher } => {
                exact == rel_path || matcher.is_ignored(Path::new(rel_path))
            }
            ExcludeRuleKind::Category(_) => false,
        }
    }

    fn matches_file(&self, rel_path: &str, noise: NoiseClass, role: FileRole) -> bool {
        match &self.kind {
            ExcludeRuleKind::Category(cat) => matches_category(*cat, noise, role),
            ExcludeRuleKind::Path { exact, matcher } => {
                exact == rel_path || matcher.is_ignored(Path::new(rel_path))
            }
        }
    }
}

/// Builds ordered path/glob and category exclusion rules (with `.gitignore`-style `!` negations) for `repo_id`.
fn build_repo_exclusions(
    repo_id: &str,
    known_repo_ids: &HashSet<&str>,
    root: &Path,
    patterns: &[String],
) -> Result<Vec<ExcludeRule>, CoreError> {
    let mut rules = Vec::new();
    for raw in patterns {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let (leading_negated, without_leading_bang) = if let Some(rest) = trimmed.strip_prefix('!')
        {
            (true, rest.trim())
        } else {
            (false, trimmed)
        };
        if without_leading_bang.is_empty() {
            continue;
        }
        let repo_target = if let Some((prefix, rest)) = without_leading_bang.split_once(':')
            && known_repo_ids.contains(prefix)
        {
            if prefix != repo_id || rest.trim().is_empty() {
                continue;
            }
            rest.trim()
        } else {
            without_leading_bang
        };
        let (negated, target) =
            if !leading_negated && let Some(rest) = repo_target.strip_prefix('!') {
                (true, rest.trim())
            } else {
                (leading_negated, repo_target)
            };
        if target.is_empty() {
            continue;
        }
        if let Some(cat) = parse_exclude_category(target) {
            rules.push(ExcludeRule {
                negated,
                kind: ExcludeRuleKind::Category(cat),
            });
        } else {
            let matcher = IgnoreMatcher::from_patterns(root, &[target.to_string()])?;
            rules.push(ExcludeRule {
                negated,
                kind: ExcludeRuleKind::Path {
                    exact: target.to_string(),
                    matcher,
                },
            });
        }
    }
    Ok(rules)
}

fn is_path_excluded_by_rules(rules: &[ExcludeRule], rel_path: &str) -> bool {
    let mut excluded = false;
    for rule in rules {
        if rule.matches_path(rel_path) {
            excluded = !rule.negated;
        }
    }
    excluded
}

fn is_file_excluded_by_rules(
    rules: &[ExcludeRule],
    rel_path: &str,
    noise: NoiseClass,
    role: FileRole,
) -> bool {
    let mut excluded = false;
    for rule in rules {
        if rule.matches_file(rel_path, noise, role) {
            excluded = !rule.negated;
        }
    }
    excluded
}

/// Filters `diffs` in place using `exclude_globs` (supporting `<repo_id>:<glob>`, `<glob>`, and `!` negations).
pub fn filter_excluded_diffs(
    diffs: &mut [RawRepoDiff],
    exclude_globs: &[String],
) -> Result<(), CoreError> {
    let globs = normalize_exclude_globs(exclude_globs);
    if globs.is_empty() {
        return Ok(());
    }
    let known_repo_ids: HashSet<&str> = diffs.iter().map(|d| d.repo_id.as_str()).collect();
    let matchers: Vec<Vec<ExcludeRule>> = diffs
        .iter()
        .map(|diff| build_repo_exclusions(&diff.repo_id, &known_repo_ids, &diff.root, &globs))
        .collect::<Result<Vec<_>, _>>()?;

    for (diff, rules) in diffs.iter_mut().zip(matchers.iter()) {
        diff.files
            .retain(|file| !is_path_excluded_by_rules(rules, &file.rel_path));
    }
    Ok(())
}

/// Synchronous git work: call it from `spawn_blocking` on the server.
pub fn collect_review_data(
    selection: &ReviewSelection,
    config: &Config,
) -> Result<ReviewData, CollectError> {
    let (data, _) = collect_review_data_inner(selection, config, false)?;
    Ok(data)
}

/// Collects the review data together with the pre-exclusion file list for preview UIs.
pub fn collect_review_data_with_preview(
    selection: &ReviewSelection,
    config: &Config,
) -> Result<(ReviewData, Vec<PreviewFileSummary>), CollectError> {
    collect_review_data_inner(selection, config, true)
}

/// Collects git diffs, ledger, specs, and commit subjects prior to `exclude_globs` filtering.
pub fn collect_unfiltered_review_data(
    selection: &ReviewSelection,
    config: &Config,
) -> Result<ReviewData, CollectError> {
    for repo in &selection.repos {
        if !repo.root.is_dir() || !is_git_work_tree(&repo.root) {
            return Err(CollectError::MissingRepo(repo.root.display().to_string()));
        }
    }

    let mut diffs = Vec::with_capacity(selection.repos.len());
    let mut ignores = HashMap::new();
    for repo in &selection.repos {
        diffs.push(collect_repo_diff_with_options(
            repo,
            selection.ignore_whitespace,
        )?);
        ignores.insert(
            repo.repo_id.clone(),
            IgnoreMatcher::from_repo_root(&repo.root)?,
        );
    }

    if selection.repos.is_empty() && !selection.context_items.is_empty() {
        diffs.push(build_context_only_repo_diff(&selection.context_items));
    }

    let ledger = build_hunk_ledger(
        diffs,
        &ignores,
        config.bulk_line_threshold,
        &config.custom_sensitive_globs,
    )?;

    let mut spec_texts = Vec::new();
    for path in &selection.spec_paths {
        let display_path = path.to_string_lossy();
        if is_sensitive_path(&display_path, &config.custom_sensitive_globs) {
            return Err(CollectError::Core(CoreError::InvalidConfig(format!(
                "sensitive file cannot be used as spec context: {}",
                path.display()
            ))));
        }
        let file = fs::File::open(path).map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                CollectError::MissingSpec(path.display().to_string())
            } else {
                CollectError::Core(CoreError::Io(err))
            }
        })?;
        let mut bytes = Vec::new();
        file.take(MAX_SPEC_FILE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|err| CollectError::Core(CoreError::Io(err)))?;
        if bytes.len() as u64 > MAX_SPEC_FILE_BYTES {
            return Err(CollectError::Core(CoreError::InvalidConfig(format!(
                "spec file '{}' exceeds {} MiB limit",
                path.display(),
                MAX_SPEC_FILE_BYTES / (1024 * 1024)
            ))));
        }
        if bytes.contains(&0) {
            return Err(CollectError::Core(CoreError::InvalidConfig(format!(
                "binary file cannot be used as spec context: {}",
                path.display()
            ))));
        }
        let body = String::from_utf8(bytes).map_err(|err| {
            CollectError::Core(CoreError::InvalidConfig(format!(
                "spec file '{}' is not valid UTF-8: {err}",
                path.display()
            )))
        })?;
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("spec")
            .to_string();
        spec_texts.push((name, body));
    }
    if let Some(intent) = selection
        .intent
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        spec_texts.push(("intent".to_string(), intent.to_string()));
    }
    spec_texts.extend(selection.extra_specs.iter().cloned());
    if !selection.repos.is_empty() {
        spec_texts.extend(
            selection
                .context_items
                .iter()
                .map(|item| (item.name.clone(), item.content.clone())),
        );
    }

    Ok(ReviewData {
        ledger,
        commit_subjects: collect_commit_subjects(&selection.repos),
        repos: selection.repos.clone(),
        spec_texts,
        wt_fingerprint: compute_working_tree_fingerprint(&selection.repos),
    })
}

pub fn parse_context_item_path_and_line(name: &str) -> (String, usize) {
    let trimmed = name.trim();
    let without_prefix = trimmed
        .strip_prefix("File (current buffer): ")
        .or_else(|| trimmed.strip_prefix("File (saved file): "))
        .or_else(|| trimmed.strip_prefix("File (saved): "))
        .or_else(|| trimmed.strip_prefix("File: "))
        .or_else(|| trimmed.strip_prefix("Selection: "))
        .unwrap_or(trimmed);

    if let Some((path, suffix)) = without_prefix.rsplit_once(':')
        && !path.is_empty()
        && !suffix.is_empty()
        && suffix.bytes().all(|b| b.is_ascii_digit() || b == b'-')
    {
        let start_line = suffix
            .split('-')
            .next()
            .and_then(|s| s.parse::<usize>().ok())
            .filter(|n| *n > 0)
            .unwrap_or(1);
        return (path.trim().to_string(), start_line);
    }
    (without_prefix.trim().to_string(), 1)
}

fn build_context_only_repo_diff(
    context_items: &[crate::selection::ReviewContextItem],
) -> RawRepoDiff {
    let mut seen_paths: HashMap<String, usize> = HashMap::new();
    let mut files = Vec::with_capacity(context_items.len());

    for item in context_items {
        let (base_path, start_line) = parse_context_item_path_and_line(&item.name);
        let raw_path = if base_path.is_empty() {
            "context.txt".to_string()
        } else {
            base_path
        };
        let count = seen_paths.entry(raw_path.clone()).or_insert(0);
        *count += 1;
        let rel_path = if *count == 1 {
            raw_path
        } else {
            format!("{raw_path} ({count})")
        };

        let content_lines: Vec<&str> = item.content.lines().collect();
        let line_count = content_lines.len();
        let head_lines: Vec<String> = content_lines
            .iter()
            .take(20)
            .map(|l| (*l).to_string())
            .collect();
        let diff_lines: Vec<String> = content_lines.iter().map(|l| format!("+{l}")).collect();
        let hunk = RawHunk {
            old_start: 0,
            old_count: 0,
            new_start: start_line,
            new_count: line_count,
            header: format!("@@ -0,0 +{start_line},{line_count} @@"),
            context_hint: Some(item.name.clone()),
            added_lines: line_count,
            removed_lines: 0,
            lines: diff_lines,
        };
        files.push(RawFileDiff {
            rel_path,
            old_path: None,
            status: FileStatus::Added,
            is_binary: false,
            git_attr_generated: false,
            head_lines,
            head_line_count: Some(line_count),
            added_lines: line_count,
            removed_lines: 0,
            hunks: vec![hunk],
        });
    }

    RawRepoDiff {
        repo_id: "context".to_string(),
        root: PathBuf::new(),
        branch: None,
        range_label: "editor context".to_string(),
        stream_key: "context".to_string(),
        pr_url: None,
        is_readonly_cache: true,
        files,
    }
}

/// Filters an already-collected [`ReviewData`] in memory using `exclude_globs` and categories.
pub fn apply_exclude_filters(
    base: &ReviewData,
    exclude_globs: &[String],
    with_preview_files: bool,
) -> Result<(ReviewData, Vec<PreviewFileSummary>), CollectError> {
    let globs = normalize_exclude_globs(exclude_globs);
    let mut excluded_keys: HashSet<(String, String)> = HashSet::new();
    if !globs.is_empty() {
        let known_repo_ids: HashSet<String> =
            base.repos.iter().map(|r| r.repo_id.clone()).collect();
        let known_refs: HashSet<&str> = known_repo_ids.iter().map(String::as_str).collect();
        let mut per_repo = HashMap::new();
        for repo in &base.repos {
            per_repo.insert(
                repo.repo_id.as_str(),
                build_repo_exclusions(&repo.repo_id, &known_refs, &repo.root, &globs)?,
            );
        }
        for file in &base.ledger.files {
            if let Some(rules) = per_repo.get(file.repo_id.0.as_str())
                && is_file_excluded_by_rules(rules, &file.rel_path, file.noise, file.role)
            {
                excluded_keys.insert((file.repo_id.0.clone(), file.rel_path.clone()));
            }
        }
    }
    let preview_files = if with_preview_files {
        summarize_preview_files(&base.ledger, &base.repos, &excluded_keys)
    } else {
        Vec::new()
    };
    let mut filtered = base.clone();
    if !excluded_keys.is_empty() {
        filtered.ledger.files.retain(|file| {
            !excluded_keys.contains(&(file.repo_id.0.clone(), file.rel_path.clone()))
        });
    }
    Ok((filtered, preview_files))
}

fn collect_review_data_inner(
    selection: &ReviewSelection,
    config: &Config,
    with_preview_files: bool,
) -> Result<(ReviewData, Vec<PreviewFileSummary>), CollectError> {
    let unfiltered = collect_unfiltered_review_data(selection, config)?;
    apply_exclude_filters(&unfiltered, &selection.exclude_globs, with_preview_files)
}

fn summarize_preview_files(
    ledger: &HunkLedger,
    repos: &[RepoInput],
    excluded_keys: &HashSet<(String, String)>,
) -> Vec<PreviewFileSummary> {
    let name_by_id: HashMap<&str, String> = repos
        .iter()
        .map(|r| {
            let name = r
                .root
                .file_name()
                .and_then(|n| n.to_str())
                .filter(|s| !s.is_empty())
                .unwrap_or(&r.repo_id)
                .to_string();
            (r.repo_id.as_str(), name)
        })
        .collect();
    ledger
        .files
        .iter()
        .map(|f| {
            let repo_id = f.repo_id.as_str();
            let excluded = excluded_keys.contains(&(repo_id.to_string(), f.rel_path.clone()));
            PreviewFileSummary {
                repo_id: repo_id.to_string(),
                repo_name: name_by_id
                    .get(repo_id)
                    .cloned()
                    .unwrap_or_else(|| repo_id.to_string()),
                rel_path: f.rel_path.clone(),
                role: f.role,
                noise: f.noise,
                is_sensitive: f.is_sensitive,
                added: f.added_lines,
                removed: f.removed_lines,
                excluded,
            }
        })
        .collect()
}

fn is_git_work_tree(root: &std::path::Path) -> bool {
    Command::new("git")
        .arg("-C")
        .arg(root)
        .args(["rev-parse", "--is-inside-work-tree"])
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .is_ok_and(|out| out.status.success())
}

/// Recent commit subjects of each target range, as context for the AI.
pub fn collect_commit_subjects(repos: &[RepoInput]) -> Vec<String> {
    let multi_repo = repos.len() > 1;
    let mut subjects = Vec::new();
    for repo in repos {
        let range_expr = match &repo.scope {
            DiffScope::Range(r) | DiffScope::RangePlusWorkingTree(r) => Some(log_range_for(r)),
            DiffScope::CommitRefs { base_sha, head_sha } => Some(format!("{base_sha}..{head_sha}")),
            DiffScope::WorkingTree { .. } | DiffScope::Unstaged => None,
        };
        let Some(expr) = range_expr else {
            continue;
        };
        if expr.is_empty()
            || expr.starts_with('-')
            || expr.contains('\0')
            || expr.chars().any(char::is_whitespace)
            || expr.chars().any(char::is_control)
        {
            continue;
        }
        let Ok(out) = Command::new("git")
            .arg("-C")
            .arg(&repo.root)
            .args([
                "log",
                "--format=%s",
                "-n",
                "50",
                "--end-of-options",
                &expr,
                "--",
            ])
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
        else {
            continue;
        };
        if !out.status.success() {
            continue;
        }
        for line in String::from_utf8_lossy(&out.stdout)
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
        {
            if multi_repo {
                subjects.push(format!("[{}] {line}", repo.repo_id));
            } else {
                subjects.push(line.to_string());
            }
        }
    }
    subjects
}

/// `A...B` diffs from the merge base, so its own commits are `A..B`; a bare rev means `rev..HEAD`.
pub fn log_range_for(range: &str) -> String {
    let range = range.trim();
    if range.contains("...") {
        range.replacen("...", "..", 1)
    } else if range.contains("..") {
        range.to_string()
    } else {
        format!("{range}..HEAD")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ordered_exclude_rules_support_child_and_category_negations_and_multi_repo_prefixes() {
        let root = Path::new("/tmp/hunkweave-exclude-test");
        let known_repos: HashSet<&str> = ["web", "api"].into_iter().collect();

        let web_rules = build_repo_exclusions(
            "web",
            &known_repos,
            root,
            &[
                "web/src/**".to_string(),
                "!web/src/components/diff/HunkViewer.tsx".to_string(),
                "@tests".to_string(),
                "!web/src/App.test.tsx".to_string(),
                "api:src/lib.rs".to_string(),
                "!api:src/secret.rs".to_string(),
            ],
        )
        .unwrap();

        assert!(is_file_excluded_by_rules(
            &web_rules,
            "web/src/App.tsx",
            NoiseClass::HandWritten,
            FileRole::Source
        ));
        assert!(!is_file_excluded_by_rules(
            &web_rules,
            "web/src/components/diff/HunkViewer.tsx",
            NoiseClass::HandWritten,
            FileRole::Source
        ));
        assert!(is_file_excluded_by_rules(
            &web_rules,
            "web/src/Other.test.tsx",
            NoiseClass::HandWritten,
            FileRole::Test
        ));
        assert!(!is_file_excluded_by_rules(
            &web_rules,
            "web/src/App.test.tsx",
            NoiseClass::HandWritten,
            FileRole::Test
        ));

        let api_rules = build_repo_exclusions(
            "api",
            &known_repos,
            root,
            &[
                "**".to_string(),
                "!api:src/main.rs".to_string(),
                "api:!src/lib.rs".to_string(),
            ],
        )
        .unwrap();

        assert!(!is_file_excluded_by_rules(
            &api_rules,
            "src/main.rs",
            NoiseClass::HandWritten,
            FileRole::Source
        ));
        assert!(!is_file_excluded_by_rules(
            &api_rules,
            "src/lib.rs",
            NoiseClass::HandWritten,
            FileRole::Source
        ));
        assert!(is_file_excluded_by_rules(
            &api_rules,
            "src/other.rs",
            NoiseClass::HandWritten,
            FileRole::Source
        ));
    }

    #[test]
    fn parse_context_item_strips_saved_file_prefix_for_sensitive_guard() {
        let (path, line) = parse_context_item_path_and_line("File (saved file): id_rsa:12-20");
        assert_eq!(path, "id_rsa");
        assert_eq!(line, 12);
        assert!(crate::noise::is_sensitive_path(&path, &[]));
    }
}
