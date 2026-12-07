use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use hunkweave_core::collect::{CollectError, collect_review_data};
use hunkweave_core::config::Config;
use hunkweave_core::git::{DiffScope, RepoInput};
use hunkweave_core::selection::ReviewSelection;
use hunkweave_core::types::CoreError;
use tempfile::TempDir;

fn git(root: &Path, args: &[&str]) {
    let out = Command::new("git")
        .arg("-C")
        .arg(root)
        .args(args)
        .output()
        .expect("run git");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
}

fn repo(id: &str, root: &str, scope: DiffScope) -> RepoInput {
    RepoInput {
        repo_id: id.to_string(),
        root: PathBuf::from(root),
        scope,
        branch_hint: None,
        pr_url: None,
        is_readonly_cache: false,
        exclude_untracked: false,
    }
}

fn range(r: &str) -> DiffScope {
    DiffScope::Range(r.to_string())
}

fn selection(repos: Vec<RepoInput>) -> ReviewSelection {
    ReviewSelection {
        repos,
        strategy: "digest-ai".to_string(),
        ..ReviewSelection::default()
    }
}

/// A repo on `feat` with one commit after `main`.
fn repo_with_feature_commit(dir: &Path) -> PathBuf {
    let root = dir.join("app");
    fs::create_dir_all(root.join("src")).expect("mkdir src");
    git(&root, &["init", "-q", "-b", "main"]);
    git(&root, &["config", "user.name", "Test User"]);
    git(&root, &["config", "user.email", "test@example.com"]);
    fs::write(root.join("src/lib.rs"), "pub fn a() {}\n").expect("write lib.rs");
    git(&root, &["add", "."]);
    git(&root, &["commit", "-q", "-m", "initial"]);
    git(&root, &["checkout", "-q", "-b", "feat"]);
    fs::write(
        root.join("src/feature.rs"),
        "pub fn feature() -> u8 {\n    7\n}\n",
    )
    .expect("write feature.rs");
    git(&root, &["add", "."]);
    git(&root, &["commit", "-q", "-m", "add the feature"]);
    root
}

#[test]
fn review_id_is_stable_and_ignores_repo_order_strategy_and_provider() {
    let a = repo("app", "/w/app", range("main...HEAD"));
    let b = repo(
        "lib",
        "/w/lib",
        DiffScope::WorkingTree { staged_only: false },
    );

    let first = selection(vec![a.clone(), b.clone()]);
    let mut second = selection(vec![b, a]);
    second.strategy = "ast-hybrid".to_string();
    second.provider = Some("codex".to_string());
    second.model = Some("big".to_string());

    let id = first.review_id();
    assert_eq!(id, second.review_id());
    assert_eq!(id, first.review_id());
    assert_eq!(id.len(), 19, "id {id}");
    assert!(id.starts_with("rv-"), "id {id}");
    assert!(
        id[3..]
            .chars()
            .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c)),
        "id {id}"
    );
}

#[test]
fn review_id_changes_with_scope_spec_path_intent_and_session_name() {
    let base = selection(vec![repo("app", "/w/app", range("main...HEAD"))]);
    let base_id = base.review_id();

    let mut scope = base.clone();
    scope.repos[0].scope = range("dev...HEAD");
    let mut spec = base.clone();
    spec.spec_paths = vec![PathBuf::from("/w/spec.md")];
    let mut intent = base.clone();
    intent.intent = Some("fix the bug".to_string());
    let mut session = base.clone();
    session.session_name = Some("second look".to_string());

    for changed in [&scope, &spec, &intent, &session] {
        assert_ne!(changed.review_id(), base_id, "{changed:?}");
    }

    let staged = selection(vec![repo(
        "app",
        "/w/app",
        DiffScope::WorkingTree { staged_only: true },
    )]);
    let unstaged = selection(vec![repo(
        "app",
        "/w/app",
        DiffScope::WorkingTree { staged_only: false },
    )]);
    assert_ne!(staged.review_id(), unstaged.review_id());
}

#[test]
fn pr_target_id_uses_the_pr_url_not_the_commits() {
    let pr = |base: &str, head: &str| {
        let mut r = repo(
            "app",
            "/cache/app",
            DiffScope::CommitRefs {
                base_sha: base.to_string(),
                head_sha: head.to_string(),
            },
        );
        r.pr_url = Some("https://github.com/acme/app/pull/12".to_string());
        selection(vec![r])
    };
    assert_eq!(
        pr("aaaa", "bbbb").review_id(),
        pr("cccc", "dddd").review_id()
    );
}

#[test]
fn title_names_each_repo_and_its_scope() {
    let app = repo("app", "/w/app", range("main...HEAD"));
    assert_eq!(selection(vec![app.clone()]).title(), "app main...HEAD");

    let lib = repo(
        "lib",
        "/w/lib",
        DiffScope::WorkingTree { staged_only: true },
    );
    assert_eq!(
        selection(vec![app, lib]).title(),
        "app main...HEAD + lib staged"
    );

    let mut pr = repo(
        "app",
        "/cache/app",
        DiffScope::CommitRefs {
            base_sha: "a".repeat(40),
            head_sha: "b".repeat(40),
        },
    );
    pr.pr_url = Some("https://github.com/acme/app/pull/12".to_string());
    assert_eq!(selection(vec![pr]).title(), "app pull/12");
}

#[test]
fn collect_builds_ledger_specs_and_commit_subjects() {
    let dir = TempDir::new().expect("tempdir");
    let root = repo_with_feature_commit(dir.path());
    let spec_path = dir.path().join("spec.md");
    fs::write(&spec_path, "# Spec\nAdd a feature.\n").expect("write spec");

    let mut sel = selection(vec![repo(
        "app",
        root.to_str().expect("utf-8 path"),
        range("main...HEAD"),
    )]);
    sel.spec_paths = vec![spec_path];
    sel.intent = Some("  ship the feature  ".to_string());

    let data = collect_review_data(&sel, &Config::default()).expect("collect");

    let paths: Vec<&str> = data
        .ledger
        .files
        .iter()
        .map(|f| f.rel_path.as_str())
        .collect();
    assert_eq!(paths, vec!["src/feature.rs"]);
    assert_eq!(
        data.spec_texts,
        vec![
            (
                "spec.md".to_string(),
                "# Spec\nAdd a feature.\n".to_string()
            ),
            ("intent".to_string(), "ship the feature".to_string()),
        ]
    );
    assert_eq!(data.commit_subjects, vec!["add the feature".to_string()]);
    assert_eq!(data.repos, sel.repos);
}

#[test]
fn collect_reports_a_missing_repository_by_path() {
    let dir = TempDir::new().expect("tempdir");
    let missing = dir.path().join("gone");
    let sel = selection(vec![repo(
        "gone",
        missing.to_str().expect("utf-8 path"),
        range("main...HEAD"),
    )]);

    match collect_review_data(&sel, &Config::default()) {
        Err(CollectError::MissingRepo(path)) => {
            assert!(path.contains(missing.to_str().unwrap()), "{path}");
        }
        other => panic!("expected MissingRepo, got {other:?}"),
    }
}

#[test]
fn collect_reports_a_missing_spec_file_by_path() {
    let dir = TempDir::new().expect("tempdir");
    let root = repo_with_feature_commit(dir.path());
    let missing = dir.path().join("no-spec.md");
    let mut sel = selection(vec![repo(
        "app",
        root.to_str().expect("utf-8 path"),
        range("main...HEAD"),
    )]);
    sel.spec_paths = vec![missing.clone()];

    match collect_review_data(&sel, &Config::default()) {
        Err(err @ CollectError::MissingSpec(_)) => {
            assert_eq!(
                err.to_string(),
                format!("spec file not found: {}", missing.display())
            );
        }
        other => panic!("expected MissingSpec, got {other:?}"),
    }
}

#[test]
fn collect_reports_a_folder_that_is_no_longer_a_repository_as_missing() {
    let dir = TempDir::new().expect("tempdir");
    let folder = dir.path().join("was-a-repo");
    std::fs::create_dir_all(&folder).expect("mkdir");
    std::fs::write(folder.join("file.txt"), "left behind\n").expect("write");
    let sel = selection(vec![repo(
        "was",
        folder.to_str().expect("utf-8 path"),
        DiffScope::WorkingTree { staged_only: false },
    )]);

    match collect_review_data(&sel, &Config::default()) {
        Err(CollectError::MissingRepo(path)) => {
            assert!(path.contains(folder.to_str().unwrap()), "{path}");
        }
        other => panic!("expected MissingRepo, got {other:?}"),
    }
}

#[test]
fn pr_target_id_ignores_the_checkout_path() {
    let pr = |root: &str| {
        let mut r = repo(
            "app",
            root,
            DiffScope::CommitRefs {
                base_sha: "aaaa".to_string(),
                head_sha: "bbbb".to_string(),
            },
        );
        r.pr_url = Some("https://github.com/acme/app/pull/12".to_string());
        selection(vec![r])
    };
    assert_eq!(
        pr("/home/me/src/app").review_id(),
        pr("/home/me/.cache/hunkweave/app").review_id()
    );
    let other_pr = {
        let mut s = pr("/home/me/src/app");
        s.repos[0].pr_url = Some("https://github.com/acme/app/pull/13".to_string());
        s
    };
    assert_ne!(pr("/home/me/src/app").review_id(), other_pr.review_id());
}

#[test]
fn same_roots_with_swapped_repo_ids_get_different_ids() {
    let first = selection(vec![
        repo("app", "/w/one/app", range("main...HEAD")),
        repo("app-2", "/w/two/app", range("main...HEAD")),
    ]);
    let swapped = selection(vec![
        repo("app-2", "/w/one/app", range("main...HEAD")),
        repo("app", "/w/two/app", range("main...HEAD")),
    ]);
    assert_ne!(first.review_id(), swapped.review_id());
}

#[test]
fn collect_reports_unreadable_spec_as_an_error_not_missing() {
    let dir = TempDir::new().expect("tempdir");
    let root = repo_with_feature_commit(dir.path());
    let spec_dir = dir.path().join("specs");
    fs::create_dir_all(&spec_dir).expect("mkdir specs");
    let mut sel = selection(vec![repo(
        "app",
        root.to_str().expect("utf-8 path"),
        range("main...HEAD"),
    )]);
    sel.spec_paths = vec![spec_dir];

    match collect_review_data(&sel, &Config::default()) {
        Err(CollectError::Core(CoreError::Io(err))) => {
            assert_ne!(err.kind(), std::io::ErrorKind::NotFound);
        }
        other => panic!("expected Core(Io), got {other:?}"),
    }
}

#[test]
fn plan1_selection_json_round_trips_with_the_same_id() {
    let json = r#"{"repos":[{"repo_id":"app","root":"/home/me/src/app","scope":{"working_tree":{"staged_only":false}},"branch_hint":null,"pr_url":null,"is_readonly_cache":false}],"strategy":"digest-ai"}"#;
    let saved: ReviewSelection = serde_json::from_str(json).expect("plan-1 selection");
    let built = selection(vec![repo(
        "app",
        "/home/me/src/app",
        DiffScope::WorkingTree { staged_only: false },
    )]);

    assert!(!saved.repos[0].exclude_untracked);
    assert_eq!(saved, built);
    // Produced by the Plan-1 code for this selection.
    assert_eq!(saved.review_id(), "rv-e13885568e463ef8");
    assert_eq!(built.review_id(), "rv-e13885568e463ef8");
}

#[test]
fn unstaged_and_tracked_only_change_the_id_and_title() {
    let worktree = selection(vec![repo(
        "app",
        "/w/app",
        DiffScope::WorkingTree { staged_only: false },
    )]);
    let unstaged = selection(vec![repo("app", "/w/app", DiffScope::Unstaged)]);
    assert_ne!(worktree.review_id(), unstaged.review_id());
    assert_eq!(unstaged.title(), "app unstaged");

    for base in [&worktree, &unstaged] {
        let mut tracked_only = base.clone();
        tracked_only.repos[0].exclude_untracked = true;
        assert_ne!(tracked_only.review_id(), base.review_id(), "{base:?}");
    }
    let mut worktree_tracked = worktree.clone();
    worktree_tracked.repos[0].exclude_untracked = true;
    assert_eq!(worktree_tracked.title(), "app uncommitted (tracked only)");
}
