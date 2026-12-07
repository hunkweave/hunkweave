use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};

use async_trait::async_trait;
use hunkweave_ai::analyzer::AnalysisInput;
use hunkweave_ai::provider::{
    AiError, AiJsonResponse, AiProvider, AiTextResponse, AiUsage, ProviderKind,
};
use hunkweave_cli::bench::run_benchmark;
use hunkweave_cli::targets::{parse_target_arg, resolve_targets};
use hunkweave_cli::{
    confirm_from_reader, format_preflight_banner,
    pr::{
        PrMetadata, PrMetadataFetcher, PrRef, parse_pr_ref, pr_cache_repo_path, resolve_pr_targets,
    },
};
use hunkweave_core::config::IgnoreMatcher;
use hunkweave_core::git::{DiffScope, collect_repo_diff};
use hunkweave_core::ledger::{build_ai_input_digests, build_hunk_ledger};
use hunkweave_core::types::{
    CoreError, FileEntry, FileRole, FileStatus, HunkLedger, NoiseClass, RepoId,
};
use serde_json::{Value, json};
use tempfile::TempDir;

fn git(repo: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .expect("git command should spawn");
    assert!(
        out.status.success(),
        "git {:?} failed in {}: {}",
        args,
        repo.display(),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn init_git_repo(dir: &Path, default_branch: &str) {
    git(dir, &["init", "-b", default_branch]);
    git(dir, &["config", "user.name", "Hunkweave Test"]);
    git(dir, &["config", "user.email", "test@hunkweave.local"]);
}

fn commit_file(repo: &Path, rel_path: &str, contents: &str, msg: &str) -> String {
    let full = repo.join(rel_path);
    if let Some(parent) = full.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(&full, contents).unwrap();
    git(repo, &["add", rel_path]);
    git(repo, &["commit", "-m", msg]);
    git(repo, &["rev-parse", "HEAD"])
}

#[test]
fn parse_target_arg_handles_range_repo_colon_and_dirty_vs_clean_checkout() {
    let ws = TempDir::new().unwrap();

    // 1. `main..HEAD` when not an existing directory -> path = ".", scope = Range("main..HEAD")
    let parsed_range = parse_target_arg("main..HEAD", Path::new("."), false, false).unwrap();
    assert_eq!(parsed_range.path, PathBuf::from("."));
    assert_eq!(
        parsed_range.scope,
        DiffScope::Range("main..HEAD".to_string())
    );

    // 2. `./acme-backend:main..HEAD` -> path = "./acme-backend", scope = Range("main..HEAD")
    let backend_dir = ws.path().join("acme-backend");
    fs::create_dir_all(&backend_dir).unwrap();
    init_git_repo(&backend_dir, "main");
    commit_file(
        &backend_dir,
        "src/lib.rs",
        "pub fn a() -> i32 { 1 }\n",
        "init",
    );

    let parsed_colon =
        parse_target_arg("./acme-backend:main..HEAD", ws.path(), false, false).unwrap();
    assert_eq!(parsed_colon.path, ws.path().join("./acme-backend"));
    assert_eq!(
        parsed_colon.scope,
        DiffScope::Range("main..HEAD".to_string())
    );

    // 3a. Clean `./acme-backend` on feature branch -> `<default_branch>...HEAD` (`main...HEAD`)
    git(&backend_dir, &["checkout", "-b", "feat/story"]);
    commit_file(
        &backend_dir,
        "src/lib.rs",
        "pub fn a() -> i32 { 2 }\n",
        "feat: bump",
    );
    let parsed_clean = parse_target_arg("./acme-backend", ws.path(), false, false).unwrap();
    assert_eq!(parsed_clean.path, ws.path().join("./acme-backend"));
    assert_eq!(
        parsed_clean.scope,
        DiffScope::Range("main...HEAD".to_string())
    );

    // 3b. Dirty `./acme-backend` -> WorkingTree { staged_only: false }
    fs::write(backend_dir.join("src/lib.rs"), "pub fn a() -> i32 { 3 }\n").unwrap();
    let parsed_dirty = parse_target_arg("./acme-backend", ws.path(), false, false).unwrap();
    assert_eq!(parsed_dirty.path, ws.path().join("./acme-backend"));
    assert_eq!(
        parsed_dirty.scope,
        DiffScope::WorkingTree { staged_only: false }
    );
}

struct MockPrFetcher {
    entries: HashMap<String, PrMetadata>,
}

#[async_trait]
impl PrMetadataFetcher for MockPrFetcher {
    async fn fetch_pr_metadata(
        &self,
        pr_ref: &PrRef,
        _cwd: &Path,
    ) -> Result<PrMetadata, CoreError> {
        let key = match pr_ref {
            PrRef::Number(n) => n.to_string(),
            PrRef::Url { url, .. } => url.clone(),
        };
        self.entries
            .get(&key)
            .cloned()
            .ok_or_else(|| CoreError::NotFound(format!("missing mock PR metadata for {key}")))
    }
}

fn setup_remote_with_pr_commits(base_dir: &Path, name: &str) -> (PathBuf, PathBuf, String, String) {
    let bare_remote = base_dir.join(format!("{name}-remote.git"));
    fs::create_dir_all(&bare_remote).unwrap();
    git(&bare_remote, &["init", "--bare", "-b", "main"]);

    let seed_work = base_dir.join(format!("{name}-seed"));
    fs::create_dir_all(&seed_work).unwrap();
    init_git_repo(&seed_work, "main");
    let base_sha = commit_file(
        &seed_work,
        "src/lib.rs",
        "pub fn base() -> i32 { 1 }\n",
        "base",
    );
    git(
        &seed_work,
        &["remote", "add", "origin", bare_remote.to_str().unwrap()],
    );
    git(&seed_work, &["push", "-u", "origin", "main"]);

    git(&seed_work, &["checkout", "-b", "feat/pr"]);
    let head_sha = commit_file(
        &seed_work,
        "src/lib.rs",
        "pub fn base() -> i32 { 1 }\npub fn added() -> i32 { 2 }\n",
        "feat: pr change",
    );
    git(&seed_work, &["push", "origin", "HEAD:refs/pull/42/head"]);
    git(&seed_work, &["push", "origin", "feat/pr"]);

    (bare_remote, seed_work, base_sha, head_sha)
}

#[tokio::test]
async fn resolve_pr_targets_uses_local_non_branch_refs_when_checkout_matches() {
    let tmp = TempDir::new().unwrap();
    let (bare_remote, _seed, base_sha, head_sha) = setup_remote_with_pr_commits(tmp.path(), "api");

    // Local checkout cloned from bare_remote, currently on a local branch with dirty worktree
    let local_checkout = tmp.path().join("local-api");
    let clone_out = Command::new("git")
        .args([
            "clone",
            bare_remote.to_str().unwrap(),
            local_checkout.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(clone_out.status.success());
    // Set remote URL to GitHub HTTPS so remote matching works against owner/repo
    git(
        &local_checkout,
        &[
            "remote",
            "set-url",
            "origin",
            "https://github.com/acme/api.git",
        ],
    );
    // Point a separate fetch URL or keep origin pointing at bare_remote? Wait:
    // If origin URL is https://github.com/acme/api.git, git fetch origin would hit GitHub unless
    // we also set url.insteadOf or use a local bare_remote URL in clone_url!
    // Wait: let's keep origin as file:// or path matching, OR set remote.origin.url to https and
    // test matching via remote URL; to allow offline fetch in test, put bare_remote in another remote
    // OR use `git config remote.origin.url`? No: in real life origin IS https://github.com/acme/api.git
    // and clone_url is the same; in offline test we can configure `git config --local url.<bare>.insteadOf https://github.com/acme/api.git`!
    let instead_key = format!("url.{}.insteadOf", bare_remote.display());
    git(
        &local_checkout,
        &[
            "config",
            "--local",
            &instead_key,
            "https://github.com/acme/api.git",
        ],
    );
    git(&local_checkout, &["checkout", "-b", "my-wip-branch"]);
    fs::write(local_checkout.join("UNTRACKED.txt"), "do not touch\n").unwrap();
    let head_before = git(&local_checkout, &["rev-parse", "HEAD"]);
    let branch_before = git(&local_checkout, &["symbolic-ref", "--short", "HEAD"]);

    let pr_url = "https://github.com/acme/api/pull/42".to_string();
    let mut entries = HashMap::new();
    entries.insert(
        pr_url.clone(),
        PrMetadata {
            host: "github.com".to_string(),
            owner: "acme".to_string(),
            repo: "api".to_string(),
            number: 42,
            url: pr_url.clone(),
            clone_url: bare_remote.to_string_lossy().to_string(),
            title: "Add PR endpoint".to_string(),
            author: String::new(),
            body: "Implements feature X".to_string(),
            base_ref_name: "main".to_string(),
            head_ref_name: "feat/pr".to_string(),
            base_sha: base_sha.clone(),
            head_sha: head_sha.clone(),
        },
    );

    let fetcher = MockPrFetcher { entries };
    let cache_base = tmp.path().join("xdg-cache");
    let resolved = resolve_pr_targets(
        &[pr_url],
        &fetcher,
        std::slice::from_ref(&local_checkout),
        &cache_base,
        true,
    )
    .await
    .unwrap();

    assert_eq!(resolved.repos.len(), 1);
    let repo = &resolved.repos[0];
    assert!(!repo.is_readonly_cache);
    assert_eq!(
        repo.scope,
        DiffScope::CommitRefs {
            base_sha: base_sha.clone(),
            head_sha: head_sha.clone(),
        },
        "a review keeps the commits it opened on, not the movable refs"
    );

    // Non-branch ref namespace created and points to expected SHAs
    assert_eq!(
        git(&local_checkout, &["rev-parse", "refs/hunkweave/pr/42/base"]),
        base_sha
    );
    assert_eq!(
        git(&local_checkout, &["rev-parse", "refs/hunkweave/pr/42/head"]),
        head_sha
    );
    // HEAD, current branch, and working tree untouched
    assert_eq!(git(&local_checkout, &["rev-parse", "HEAD"]), head_before);
    assert_eq!(
        git(&local_checkout, &["symbolic-ref", "--short", "HEAD"]),
        branch_before
    );
    assert!(local_checkout.join("UNTRACKED.txt").exists());
    // Spec entry injected
    assert_eq!(resolved.spec_texts.len(), 1);
    assert!(resolved.spec_texts[0].1.contains("Add PR endpoint"));
}

#[tokio::test]
async fn resolve_pr_targets_standalone_caches_partial_clones_and_aggregates_multi_pr() {
    let tmp = TempDir::new().unwrap();
    let (remote_a, _seed_a, base_a, head_a) = setup_remote_with_pr_commits(tmp.path(), "backend");
    let (remote_b, _seed_b, base_b, head_b) = setup_remote_with_pr_commits(tmp.path(), "web");

    let url_a = "https://github.com/acme/backend/pull/42".to_string();
    let url_b = "https://gitlab.com/acme/web/-/merge_requests/7".to_string();

    let mut entries = HashMap::new();
    entries.insert(
        url_a.clone(),
        PrMetadata {
            host: "github.com".to_string(),
            owner: "acme".to_string(),
            repo: "backend".to_string(),
            number: 42,
            url: url_a.clone(),
            clone_url: format!("file://{}", remote_a.display()),
            title: "Backend PR".to_string(),
            author: String::new(),
            body: "Backend changes".to_string(),
            base_ref_name: "main".to_string(),
            head_ref_name: "feat/pr".to_string(),
            base_sha: base_a,
            head_sha: head_a,
        },
    );
    entries.insert(
        url_b.clone(),
        PrMetadata {
            host: "gitlab.com".to_string(),
            owner: "acme".to_string(),
            repo: "web".to_string(),
            number: 7,
            url: url_b.clone(),
            clone_url: format!("file://{}", remote_b.display()),
            title: "Web MR".to_string(),
            author: String::new(),
            body: "Frontend changes".to_string(),
            base_ref_name: "main".to_string(),
            head_ref_name: "feat/pr".to_string(),
            base_sha: base_b,
            head_sha: head_b,
        },
    );

    let fetcher = MockPrFetcher { entries };
    let cache_base = tmp.path().join("xdg-cache");
    let expected_a = pr_cache_repo_path(&cache_base, "github.com", "acme", "backend");
    let expected_b = pr_cache_repo_path(&cache_base, "gitlab.com", "acme", "web");
    assert_eq!(
        expected_a,
        cache_base.join("hunkweave/pr-cache/github.com/acme/backend.git")
    );
    assert_eq!(
        expected_b,
        cache_base.join("hunkweave/pr-cache/gitlab.com/acme/web.git")
    );

    let resolved = resolve_pr_targets(&[url_a, url_b], &fetcher, &[], &cache_base, true)
        .await
        .unwrap();

    assert_eq!(resolved.repos.len(), 2);
    assert!(resolved.repos[0].is_readonly_cache);
    assert!(resolved.repos[1].is_readonly_cache);
    assert_eq!(resolved.repos[0].root, expected_a);
    assert_eq!(resolved.repos[1].root, expected_b);

    // Diff collection works directly from the partial no-checkout caches
    for repo in &resolved.repos {
        let raw = collect_repo_diff(repo).unwrap();
        assert!(!raw.files.is_empty());
        assert!(raw.is_readonly_cache);
    }

    // Concatenated synthetic specs for both PRs
    assert_eq!(resolved.spec_texts.len(), 2);
    assert!(resolved.spec_texts[0].1.contains("Backend PR"));
    assert!(resolved.spec_texts[1].1.contains("Web MR"));
}

struct MockBenchProvider {
    calls: AtomicUsize,
}

#[async_trait]
impl AiProvider for MockBenchProvider {
    fn name(&self) -> &str {
        "mock-bench"
    }

    fn kind(&self) -> ProviderKind {
        ProviderKind::CliPassthrough
    }

    async fn health_check(&self) -> Result<(), AiError> {
        Ok(())
    }

    async fn complete_json(
        &self,
        _system: &str,
        user: &str,
        schema: &Value,
    ) -> Result<AiJsonResponse, AiError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let is_map = schema
            .get("required")
            .and_then(Value::as_array)
            .is_some_and(|arr| arr.iter().any(|v| v == "file_summaries"));

        let value = if is_map {
            json!({
                "file_summaries": [
                    { "rel_path": "src/a.rs", "intent": "helper fn", "subsystem": "core" },
                    { "rel_path": "src/b.rs", "intent": "caller fn", "subsystem": "core" }
                ]
            })
        } else {
            let parsed: Value = serde_json::from_str(user).unwrap_or(Value::Null);
            let hunks: Vec<String> = parsed
                .get("handwritten_hunk_ids")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            json!({
                "overview": "Bench plan overview",
                "chapters": [
                    {
                        "id": "ch-core",
                        "order": 1,
                        "title": "Core Logic",
                        "risk": "low",
                        "kind": "feature",
                        "summary": "Core changes",
                        "key_decisions": [
                            { "title": "Split helper", "rationale": "Cleaner reuse", "hunk_ids": hunks }
                        ],
                        "hunk_ids": hunks
                    },
                    {
                        "id": "ch-caller",
                        "order": 2,
                        "title": "Caller Integration",
                        "risk": "low",
                        "kind": "feature",
                        "summary": "Caller integration",
                        "key_decisions": [],
                        "hunk_ids": []
                    }
                ],
                "edges": [
                    {
                        "from_chapter": "ch-caller",
                        "to_chapter": "ch-core",
                        "kind": "semantic",
                        "label": "delegates"
                    }
                ]
            })
        };

        Ok(AiJsonResponse {
            value,
            usage: AiUsage {
                input_tokens: Some(100),
                output_tokens: Some(50),
                prompt_bytes: user.len(),
            },
            repair_attempts: 0,
        })
    }

    async fn complete_text(&self, _system: &str, _user: &str) -> Result<AiTextResponse, AiError> {
        Ok(AiTextResponse {
            text: "ok".to_string(),
            usage: AiUsage::default(),
            session_id: None,
        })
    }
}

#[tokio::test]
async fn bench_runner_prints_markdown_table_and_writes_json_report() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("bench-repo");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo, "main");
    commit_file(
        &repo,
        "src/a.rs",
        "pub fn helper() -> i32 { 1 }\n",
        "init a",
    );
    commit_file(
        &repo,
        "src/b.rs",
        "use crate::a::helper;\npub fn run() -> i32 { helper() }\n",
        "init b",
    );
    git(&repo, &["checkout", "-b", "feat/bench"]);
    commit_file(
        &repo,
        "src/a.rs",
        "pub fn helper() -> i32 { 42 }\n",
        "update a",
    );
    commit_file(
        &repo,
        "src/b.rs",
        "use crate::a::helper;\npub fn run() -> i32 { helper() + 1 }\n",
        "update b",
    );

    let targets = resolve_targets(&["main..HEAD".to_string()], &repo, false, false).unwrap();
    let diffs: Vec<_> = targets
        .iter()
        .map(|t| collect_repo_diff(t).unwrap())
        .collect();
    let ignores: HashMap<String, IgnoreMatcher> = HashMap::new();
    let ledger = build_hunk_ledger(diffs, &ignores, 1500, &[]).unwrap();
    let input = AnalysisInput {
        digests: build_ai_input_digests(&ledger),
        ledger,
        commit_subjects: vec!["update a".into(), "update b".into()],
        spec_texts: Vec::new(),
        repos: targets,
    };

    let out_dir = tmp.path().join("bench-out");
    let provider = MockBenchProvider {
        calls: AtomicUsize::new(0),
    };
    let report = run_benchmark(&input, &provider, Some(&out_dir))
        .await
        .unwrap();

    assert_eq!(report.entries.len(), 2);
    assert_eq!(report.entries[0].strategy, "digest-ai");
    assert_eq!(report.entries[1].strategy, "ast-hybrid");
    assert!(report.markdown_table.contains("| Strategy"));
    assert!(report.markdown_table.contains("digest-ai"));
    assert!(report.markdown_table.contains("ast-hybrid"));

    let json_path = out_dir.join("bench-report.json");
    let md_path = out_dir.join("bench-report.md");
    assert!(json_path.exists());
    assert!(md_path.exists());

    let parsed: Value = serde_json::from_str(&fs::read_to_string(&json_path).unwrap()).unwrap();
    assert_eq!(parsed["entries"].as_array().unwrap().len(), 2);
}

#[test]
fn preflight_banner_and_pr_ref_parsing_match_spec() {
    assert_eq!(parse_pr_ref("42").unwrap(), PrRef::Number(42));
    assert_eq!(parse_pr_ref("#99").unwrap(), PrRef::Number(99));
    assert!(matches!(
        parse_pr_ref("https://github.com/acme/api/pull/42/files").unwrap(),
        PrRef::Url {
            number: 42,
            is_gitlab: false,
            ..
        }
    ));
    assert!(matches!(
        parse_pr_ref("https://gitlab.com/acme/sub/web/-/merge_requests/7").unwrap(),
        PrRef::Url {
            number: 7,
            is_gitlab: true,
            ..
        }
    ));

    let ledger = HunkLedger {
        repos: Vec::new(),
        files: vec![
            FileEntry {
                repo_id: RepoId::from("api"),
                rel_path: "src/lib.rs".into(),
                old_path: None,
                status: FileStatus::Modified,
                role: FileRole::Source,
                noise: NoiseClass::HandWritten,
                is_sensitive: false,
                is_binary: false,
                added_lines: 10,
                removed_lines: 4,
                head_line_count: None,
                bulk_summary: None,
                hunks: Vec::new(),
            },
            FileEntry {
                repo_id: RepoId::from("api"),
                rel_path: "Cargo.lock".into(),
                old_path: None,
                status: FileStatus::Modified,
                role: FileRole::Config,
                noise: NoiseClass::BulkData,
                is_sensitive: false,
                is_binary: false,
                added_lines: 500,
                removed_lines: 100,
                head_line_count: None,
                bulk_summary: None,
                hunks: Vec::new(),
            },
            FileEntry {
                repo_id: RepoId::from("api"),
                rel_path: ".env".into(),
                old_path: None,
                status: FileStatus::Modified,
                role: FileRole::Config,
                noise: NoiseClass::HandWritten,
                is_sensitive: true,
                is_binary: false,
                added_lines: 2,
                removed_lines: 0,
                head_line_count: None,
                bulk_summary: None,
                hunks: Vec::new(),
            },
        ],
    };

    let banner = format_preflight_banner(&ledger, "claude", Some("claude-sonnet-4"));
    assert_eq!(
        banner,
        "Ready to analyze 1 hand-written files (~14 lines; 1 generated/bulk + 1 sensitive files excluded) via claude/claude-sonnet-4.\nThe diff is sent to the provider together with any spec files, commit subjects and PR descriptions.\nContinue? [Y/n]"
    );
}

#[test]
fn confirm_from_reader_treats_eof_as_false_and_respects_yes_no_default() {
    assert!(!confirm_from_reader(&b""[..], "Continue?").unwrap());
    assert!(confirm_from_reader(&b"\n"[..], "Continue?").unwrap());
    assert!(confirm_from_reader(&b"y\n"[..], "Continue?").unwrap());
    assert!(confirm_from_reader(&b"YES\n"[..], "Continue?").unwrap());
    assert!(!confirm_from_reader(&b"n\n"[..], "Continue?").unwrap());
    assert!(!confirm_from_reader(&b"no\n"[..], "Continue?").unwrap());
}

#[test]
fn parse_target_arg_rejects_missing_relative_parent_path_as_not_found() {
    let ws = TempDir::new().unwrap();
    let err = parse_target_arg("../nonexistent-repo", ws.path(), false, false).unwrap_err();
    assert!(
        matches!(err, CoreError::NotFound(_)),
        "expected CoreError::NotFound, got {err:?}"
    );
}

#[tokio::test]
async fn resolve_pr_targets_handles_force_pushed_non_fast_forward_pr_head() {
    let tmp = TempDir::new().unwrap();
    let (bare_remote, seed_work, base_sha, old_head_sha) =
        setup_remote_with_pr_commits(tmp.path(), "force");

    let local_checkout = tmp.path().join("local-force");
    let clone_out = Command::new("git")
        .args([
            "clone",
            bare_remote.to_str().unwrap(),
            local_checkout.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(clone_out.status.success());
    git(
        &local_checkout,
        &[
            "remote",
            "set-url",
            "origin",
            "https://github.com/acme/force.git",
        ],
    );
    let instead_key = format!("url.{}.insteadOf", bare_remote.display());
    git(
        &local_checkout,
        &[
            "config",
            "--local",
            &instead_key,
            "https://github.com/acme/force.git",
        ],
    );

    let pr_url = "https://github.com/acme/force/pull/42".to_string();
    let cache_base = tmp.path().join("xdg-cache");

    // First fetch of PR #42 at old_head_sha
    let mut entries1 = HashMap::new();
    entries1.insert(
        pr_url.clone(),
        PrMetadata {
            host: "github.com".to_string(),
            owner: "acme".to_string(),
            repo: "force".to_string(),
            number: 42,
            url: pr_url.clone(),
            clone_url: bare_remote.to_string_lossy().to_string(),
            title: "Force push test".to_string(),
            author: String::new(),
            body: "Initial".to_string(),
            base_ref_name: "main".to_string(),
            head_ref_name: "feat/pr".to_string(),
            base_sha: base_sha.clone(),
            head_sha: old_head_sha.clone(),
        },
    );
    let fetcher1 = MockPrFetcher { entries: entries1 };
    resolve_pr_targets(
        std::slice::from_ref(&pr_url),
        &fetcher1,
        std::slice::from_ref(&local_checkout),
        &cache_base,
        false,
    )
    .await
    .unwrap();
    assert_eq!(
        git(&local_checkout, &["rev-parse", "refs/hunkweave/pr/42/head"]),
        old_head_sha
    );

    // Amend/rewrite PR branch (non-fast-forward force-push to remote)
    git(&seed_work, &["reset", "--hard", &base_sha]);
    let new_head_sha = commit_file(
        &seed_work,
        "src/lib.rs",
        "pub fn base() -> i32 { 1 }\npub fn rewritten() -> i32 { 99 }\n",
        "feat: rewritten pr change",
    );
    assert_ne!(new_head_sha, old_head_sha);
    git(
        &seed_work,
        &["push", "--force", "origin", "HEAD:refs/pull/42/head"],
    );

    let mut entries2 = HashMap::new();
    entries2.insert(
        pr_url.clone(),
        PrMetadata {
            host: "github.com".to_string(),
            owner: "acme".to_string(),
            repo: "force".to_string(),
            number: 42,
            url: pr_url.clone(),
            clone_url: bare_remote.to_string_lossy().to_string(),
            title: "Force push test".to_string(),
            author: String::new(),
            body: "Rewritten".to_string(),
            base_ref_name: "main".to_string(),
            head_ref_name: "feat/pr".to_string(),
            base_sha: base_sha.clone(),
            head_sha: new_head_sha.clone(),
        },
    );
    let fetcher2 = MockPrFetcher { entries: entries2 };
    resolve_pr_targets(
        std::slice::from_ref(&pr_url),
        &fetcher2,
        std::slice::from_ref(&local_checkout),
        &cache_base,
        false,
    )
    .await
    .unwrap();
    assert_eq!(
        git(&local_checkout, &["rev-parse", "refs/hunkweave/pr/42/head"]),
        new_head_sha
    );
}

#[test]
fn parse_target_arg_supports_colon_prefixed_range_shorthand() {
    let parsed = parse_target_arg(":main..HEAD", Path::new("."), false, false).unwrap();
    assert_eq!(parsed.path, PathBuf::from("."));
    assert_eq!(parsed.scope, DiffScope::Range("main..HEAD".to_string()));
}
