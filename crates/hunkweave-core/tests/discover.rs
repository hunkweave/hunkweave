use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::process::Command;

use hunkweave_core::config::IgnoreMatcher;
use hunkweave_core::discover::{
    CommitSummary, ScopeChoice, SendSummary, UncommittedPart, WorkingState, branches,
    detect_default_scope, ledger_size, quick_size, recent_commits, repo_toplevel, send_summary,
    working_state,
};
use hunkweave_core::git::{
    DiffScope, RepoInput, collect_repo_diff, read_file_context, resolve_scope_endpoints,
};
use hunkweave_core::ledger::build_hunk_ledger;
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

const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

fn init_repo(root: &Path) {
    fs::create_dir_all(root).expect("mkdir repo");
    git(root, &["init", "-b", "main"]);
    git(root, &["config", "user.name", "Test User"]);
    git(root, &["config", "user.email", "test@example.com"]);
}

fn commit_file(root: &Path, name: &str, body: &str, message: &str) {
    fs::write(root.join(name), body).expect("write file");
    git(root, &["add", name]);
    git(root, &["commit", "-m", message]);
}

fn head_sha(root: &Path, rev: &str) -> String {
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(root)
        .args(["rev-parse", rev])
        .output()
        .expect("rev-parse");
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn input(root: &Path, scope: DiffScope, exclude_untracked: bool) -> RepoInput {
    RepoInput {
        repo_id: "repo".to_string(),
        root: root.to_path_buf(),
        scope,
        branch_hint: None,
        pr_url: None,
        is_readonly_cache: false,
        exclude_untracked,
    }
}

fn invalid_config_message(err: CoreError) -> String {
    match err {
        CoreError::InvalidConfig(msg) => msg,
        other => panic!("expected InvalidConfig, got {other:?}"),
    }
}

#[test]
fn repo_toplevel_canonicalizes_a_subdirectory_and_rejects_non_repos() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path().join("repo");
    init_repo(&root);
    fs::create_dir_all(root.join("src/deep")).expect("mkdir sub");
    fs::write(root.join("file.txt"), "x\n").expect("write file");

    let top = repo_toplevel(&root.join("src/deep")).expect("toplevel");
    assert_eq!(top, fs::canonicalize(&root).expect("canonical root"));

    let plain = dir.path().join("plain");
    fs::create_dir_all(&plain).expect("mkdir plain");
    let msg = invalid_config_message(repo_toplevel(&plain).expect_err("plain folder"));
    assert!(msg.contains("not a git repository:"), "{msg}");
    assert!(msg.contains(&plain.display().to_string()), "{msg}");

    let file = root.join("file.txt");
    let msg = invalid_config_message(repo_toplevel(&file).expect_err("file path"));
    assert!(msg.contains("not a git repository:"), "{msg}");
    assert!(msg.contains(&file.display().to_string()), "{msg}");
}

#[test]
fn default_scope_is_uncommitted_when_dirty_else_branch_vs_default() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path().join("repo");
    init_repo(&root);
    commit_file(&root, "a.txt", "one\n", "first");
    git(&root, &["checkout", "-b", "feature"]);
    commit_file(&root, "b.txt", "two\n", "second");

    assert_eq!(
        detect_default_scope(&root).expect("clean scope"),
        DiffScope::Range("main...HEAD".to_string())
    );

    fs::write(root.join("a.txt"), "changed\n").expect("dirty a.txt");
    assert_eq!(
        detect_default_scope(&root).expect("dirty scope"),
        DiffScope::WorkingTree { staged_only: false }
    );
}

#[test]
fn working_state_counts_staged_unstaged_and_untracked() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path().join("repo");
    init_repo(&root);
    commit_file(&root, "staged.txt", "s\n", "s");
    commit_file(&root, "unstaged.txt", "u\n", "u");
    commit_file(&root, "both.txt", "b\n", "b");

    fs::write(root.join("staged.txt"), "s2\n").expect("edit staged");
    git(&root, &["add", "staged.txt"]);
    fs::write(root.join("unstaged.txt"), "u2\n").expect("edit unstaged");
    fs::write(root.join("new.txt"), "n\n").expect("write untracked");

    assert_eq!(
        working_state(&root).expect("state"),
        WorkingState {
            staged: 1,
            unstaged: 1,
            untracked: 1
        }
    );

    fs::write(root.join("both.txt"), "b2\n").expect("edit both");
    git(&root, &["add", "both.txt"]);
    fs::write(root.join("both.txt"), "b3\n").expect("edit both again");
    assert_eq!(
        working_state(&root).expect("state"),
        WorkingState {
            staged: 2,
            unstaged: 2,
            untracked: 1
        }
    );
}

#[test]
fn working_state_skips_the_original_path_of_short_and_worktree_renames() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path().join("repo");
    init_repo(&root);
    commit_file(&root, "a", "a file long enough to be a rename\n", "a");
    commit_file(&root, "zzz.txt", "z\n", "z");

    git(&root, &["mv", "a", "b"]);
    fs::write(root.join("zzz.txt"), "z2\n").expect("edit zzz");
    assert_eq!(
        working_state(&root).expect("staged rename"),
        WorkingState {
            staged: 1,
            unstaged: 1,
            untracked: 0
        }
    );

    commit_file(
        &root,
        "orig.txt",
        "another file long enough to rename\n",
        "o",
    );
    fs::rename(root.join("orig.txt"), root.join("moved.txt")).expect("move orig");
    git(&root, &["add", "-N", "moved.txt"]);
    assert_eq!(
        working_state(&root).expect("worktree rename"),
        WorkingState {
            staged: 0,
            unstaged: 2,
            untracked: 0
        }
    );
}

#[test]
fn branches_list_remote_branches_but_not_the_remote_head() {
    let dir = TempDir::new().expect("tempdir");
    let upstream = dir.path().join("upstream");
    init_repo(&upstream);
    commit_file(&upstream, "a.txt", "1\n", "first");
    git(&upstream, &["branch", "release"]);
    git(
        dir.path(),
        &["clone", "-q", upstream.to_str().expect("utf8"), "clone"],
    );

    let mut listed = branches(&dir.path().join("clone"));
    listed.sort();
    assert_eq!(listed, ["main", "origin/main", "origin/release"]);
}

#[test]
fn branches_and_recent_commits_are_listed_newest_first() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path().join("repo");
    init_repo(&root);
    commit_file(&root, "a.txt", "1\n", "first commit");
    commit_file(&root, "a.txt", "2\n", "second commit");
    commit_file(&root, "a.txt", "3\n", "third commit");
    git(&root, &["branch", "feature/x"]);

    let mut listed = branches(&root);
    listed.sort();
    assert_eq!(listed, vec!["feature/x".to_string(), "main".to_string()]);

    let commits = recent_commits(&root, 30);
    let subjects: Vec<&str> = commits.iter().map(|c| c.subject.as_str()).collect();
    assert_eq!(subjects, ["third commit", "second commit", "first commit"]);
    let head = head_sha(&root, "HEAD");
    let CommitSummary {
        sha,
        short_sha,
        author,
        unix_time,
        ..
    } = &commits[0];
    assert_eq!(sha, &head);
    assert!(short_sha.len() >= 7 && head.starts_with(short_sha.as_str()));
    assert_eq!(author, "Test User");
    assert!(*unix_time > 0);

    let limited = recent_commits(&root, 2);
    assert_eq!(limited.len(), 2);
    assert_eq!(limited[0].subject, "third commit");
}

#[test]
fn scope_choice_maps_to_diff_scopes() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path().join("repo");
    init_repo(&root);
    commit_file(&root, "a.txt", "1\n", "first");

    let cases = [
        (
            ScopeChoice::Uncommitted {
                part: UncommittedPart::All,
                untracked: false,
            },
            (DiffScope::WorkingTree { staged_only: false }, true),
        ),
        (
            ScopeChoice::Uncommitted {
                part: UncommittedPart::All,
                untracked: true,
            },
            (DiffScope::WorkingTree { staged_only: false }, false),
        ),
        (
            ScopeChoice::Uncommitted {
                part: UncommittedPart::Staged,
                untracked: false,
            },
            (DiffScope::WorkingTree { staged_only: true }, false),
        ),
        (
            ScopeChoice::Uncommitted {
                part: UncommittedPart::Unstaged,
                untracked: true,
            },
            (DiffScope::Unstaged, false),
        ),
        (
            ScopeChoice::Uncommitted {
                part: UncommittedPart::Unstaged,
                untracked: false,
            },
            (DiffScope::Unstaged, true),
        ),
        (
            ScopeChoice::Branch {
                base: "main".to_string(),
                include_uncommitted: false,
            },
            (DiffScope::Range("main...HEAD".to_string()), false),
        ),
        (
            ScopeChoice::Branch {
                base: "main".to_string(),
                include_uncommitted: true,
            },
            (
                DiffScope::RangePlusWorkingTree("main...HEAD".to_string()),
                false,
            ),
        ),
        (
            ScopeChoice::Custom {
                range: "v1..HEAD".to_string(),
                include_uncommitted: false,
            },
            (DiffScope::Range("v1..HEAD".to_string()), false),
        ),
        (
            ScopeChoice::Custom {
                range: "v1..HEAD".to_string(),
                include_uncommitted: true,
            },
            (
                DiffScope::RangePlusWorkingTree("v1..HEAD".to_string()),
                false,
            ),
        ),
    ];
    for (choice, expected) in cases {
        assert_eq!(
            choice.to_scope(&root).expect("to_scope"),
            expected,
            "{choice:?}"
        );
    }
}

#[test]
fn recent_choice_diffs_from_the_parent_of_the_oldest_commit() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path().join("repo");
    init_repo(&root);
    commit_file(&root, "a.txt", "1\n", "first");
    commit_file(&root, "b.txt", "2\n", "second");
    commit_file(&root, "c.txt", "3\n", "third");
    let commits = recent_commits(&root, 30);
    let (second, first) = (&commits[1].sha, &commits[2].sha);

    let picked = ScopeChoice::Recent {
        oldest: second.clone(),
        include_uncommitted: false,
    };
    assert_eq!(
        picked.to_scope(&root).expect("recent"),
        (DiffScope::Range(format!("{first}..HEAD")), false)
    );

    let with_uncommitted = ScopeChoice::Recent {
        oldest: second.clone(),
        include_uncommitted: true,
    };
    assert_eq!(
        with_uncommitted
            .to_scope(&root)
            .expect("recent + uncommitted"),
        (
            DiffScope::RangePlusWorkingTree(format!("{first}..HEAD")),
            false
        )
    );

    let root_pick = ScopeChoice::Recent {
        oldest: first.clone(),
        include_uncommitted: false,
    };
    let (scope, _) = root_pick.to_scope(&root).expect("root commit");
    assert_eq!(scope, DiffScope::Range(format!("{EMPTY_TREE}..HEAD")));

    let raw = collect_repo_diff(&input(&root, scope, false)).expect("collect");
    let mut paths: Vec<String> = raw.files.iter().map(|f| f.rel_path.clone()).collect();
    paths.sort();
    assert_eq!(paths, ["a.txt", "b.txt", "c.txt"]);
}

#[test]
fn scope_choice_rejects_option_like_and_empty_values() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path().join("repo");
    init_repo(&root);
    commit_file(&root, "a.txt", "1\n", "first");

    let rejected = [
        ScopeChoice::Branch {
            base: "-x".to_string(),
            include_uncommitted: false,
        },
        ScopeChoice::Branch {
            base: "main dev".to_string(),
            include_uncommitted: false,
        },
        ScopeChoice::Branch {
            base: "main..dev".to_string(),
            include_uncommitted: false,
        },
        ScopeChoice::Custom {
            range: String::new(),
            include_uncommitted: false,
        },
        ScopeChoice::Custom {
            range: "--output=x".to_string(),
            include_uncommitted: true,
        },
        ScopeChoice::Recent {
            oldest: "zz".to_string(),
            include_uncommitted: false,
        },
        ScopeChoice::Recent {
            oldest: "deadbeefdeadbeef".to_string(),
            include_uncommitted: false,
        },
    ];
    for choice in rejected {
        let err = choice.to_scope(&root).expect_err("rejected");
        assert!(
            matches!(err, CoreError::InvalidConfig(_)),
            "{choice:?}: {err:?}"
        );
    }
}

#[test]
fn from_scope_round_trips_the_choices() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path().join("repo");
    init_repo(&root);
    commit_file(&root, "a.txt", "1\n", "first");
    commit_file(&root, "b.txt", "2\n", "second");

    let choices = [
        ScopeChoice::Uncommitted {
            part: UncommittedPart::All,
            untracked: true,
        },
        ScopeChoice::Uncommitted {
            part: UncommittedPart::All,
            untracked: false,
        },
        ScopeChoice::Uncommitted {
            part: UncommittedPart::Staged,
            untracked: true,
        },
        ScopeChoice::Uncommitted {
            part: UncommittedPart::Unstaged,
            untracked: false,
        },
        ScopeChoice::Branch {
            base: "main".to_string(),
            include_uncommitted: false,
        },
        ScopeChoice::Branch {
            base: "origin/main".to_string(),
            include_uncommitted: true,
        },
        ScopeChoice::Custom {
            range: "v1..HEAD".to_string(),
            include_uncommitted: false,
        },
        ScopeChoice::Custom {
            range: "v1..HEAD".to_string(),
            include_uncommitted: true,
        },
    ];
    for choice in choices {
        let (scope, exclude) = choice.to_scope(&root).expect("to_scope");
        assert_eq!(ScopeChoice::from_scope(&scope, exclude), choice);
    }

    assert_eq!(
        ScopeChoice::from_scope(&DiffScope::Range("a..b...HEAD".to_string()), false),
        ScopeChoice::Custom {
            range: "a..b...HEAD".to_string(),
            include_uncommitted: false,
        }
    );

    let commits = recent_commits(&root, 30);
    for include_uncommitted in [false, true] {
        let recent = ScopeChoice::Recent {
            oldest: commits[0].sha.clone(),
            include_uncommitted,
        };
        let (scope, exclude) = recent.to_scope(&root).expect("recent");
        let back = ScopeChoice::from_scope(&scope, exclude);
        assert_eq!(
            back,
            ScopeChoice::Custom {
                range: format!("{}..HEAD", commits[1].sha),
                include_uncommitted,
            }
        );
        assert_eq!(back.to_scope(&root).expect("again"), (scope, exclude));
    }
}

#[test]
fn send_summary_counts_handwritten_generated_bulk_and_sensitive() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path().join("repo");
    init_repo(&root);
    fs::write(root.join("lib.rs"), "fn a() {}\nfn b() {}\n").expect("write lib.rs");
    fs::write(root.join("Cargo.lock"), "version = 3\n").expect("write lock");
    fs::write(root.join(".env"), "SECRET=1\n").expect("write env");
    git(&root, &["add", "."]);
    git(&root, &["commit", "-m", "init"]);

    fs::write(
        root.join("lib.rs"),
        "fn a() {}\nfn c() {}\nfn d() {}\nfn e() {}\n",
    )
    .expect("edit lib.rs");
    fs::write(root.join("Cargo.lock"), "version = 4\n").expect("edit lock");
    fs::write(root.join(".env"), "SECRET=2\n").expect("edit env");

    let raw = collect_repo_diff(&input(
        &root,
        DiffScope::WorkingTree { staged_only: false },
        false,
    ))
    .expect("collect");
    let mut ignore = HashMap::new();
    ignore.insert(
        "repo".to_string(),
        IgnoreMatcher::from_repo_root(&root).expect("ignore"),
    );
    let ledger = build_hunk_ledger(vec![raw], &ignore, 1500, &[]).expect("ledger");

    assert_eq!(
        send_summary(&ledger),
        SendSummary {
            handwritten_files: 1,
            handwritten_lines: 4,
            generated_files: 1,
            bulk_files: 0,
            sensitive_files: 1,
        }
    );
    let size = ledger_size(&ledger);
    assert_eq!((size.files, size.added, size.removed), (3, 5, 3));
}

#[test]
fn serde_shape_of_scope_choice_is_tagged_by_kind() {
    let unstaged = r#"{"kind":"uncommitted","part":"unstaged","untracked":true}"#;
    let parsed: ScopeChoice = serde_json::from_str(unstaged).expect("uncommitted");
    assert_eq!(
        parsed,
        ScopeChoice::Uncommitted {
            part: UncommittedPart::Unstaged,
            untracked: true
        }
    );
    assert_eq!(serde_json::to_string(&parsed).expect("ser"), unstaged);

    let branch = r#"{"kind":"branch","base":"main","include_uncommitted":false}"#;
    let parsed: ScopeChoice = serde_json::from_str(branch).expect("branch");
    assert_eq!(
        parsed,
        ScopeChoice::Branch {
            base: "main".to_string(),
            include_uncommitted: false
        }
    );
    assert_eq!(serde_json::to_string(&parsed).expect("ser"), branch);

    let custom: ScopeChoice =
        serde_json::from_str(r#"{"kind":"custom","range":"v1..HEAD"}"#).expect("custom");
    assert_eq!(
        custom,
        ScopeChoice::Custom {
            range: "v1..HEAD".to_string(),
            include_uncommitted: false
        }
    );

    let defaulted: ScopeChoice =
        serde_json::from_str(r#"{"kind":"uncommitted","part":"all"}"#).expect("defaults");
    assert_eq!(
        defaulted,
        ScopeChoice::Uncommitted {
            part: UncommittedPart::All,
            untracked: true
        }
    );
}

#[test]
fn unstaged_review_reads_its_old_side_from_the_index() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path().join("repo");
    init_repo(&root);
    commit_file(&root, "a.txt", "committed\n", "first");
    fs::write(root.join("a.txt"), "staged\n").expect("stage edit");
    git(&root, &["add", "a.txt"]);
    fs::write(root.join("a.txt"), "working\n").expect("working edit");

    let endpoints = resolve_scope_endpoints(&root, &DiffScope::Unstaged).expect("endpoints");
    let old =
        read_file_context(&root, endpoints.base_ref.as_deref(), "a.txt", 1, 10).expect("old side");
    let new =
        read_file_context(&root, endpoints.head_ref.as_deref(), "a.txt", 1, 10).expect("new side");
    assert_eq!(old, ["staged"]);
    assert_eq!(new, ["working"]);
}

fn full_size(repo: &RepoInput) -> hunkweave_core::discover::DiffSize {
    let raw = collect_repo_diff(repo).expect("collect");
    let ledger = build_hunk_ledger(vec![raw], &HashMap::new(), 1500, &[]).expect("ledger");
    ledger_size(&ledger)
}

/// main: a, b, gone, logo.bin; feature: edit a, rename b->c with an edit, delete gone, edit
/// logo.bin; then a staged edit, an unstaged edit, untracked text, binary and symlink files.
fn mixed_fixture(root: &Path) {
    init_repo(root);
    commit_file(root, "a.txt", "1\n2\n3\n", "a");
    commit_file(root, "b.txt", "b1\nb2\nb3\nb4\nb5\nb6\nb7\nb8\n", "b");
    commit_file(root, "gone.txt", "x\ny\n", "gone");
    fs::write(root.join("logo.bin"), [0u8, 1, 2, 3]).expect("bin");
    git(root, &["add", "logo.bin"]);
    git(root, &["commit", "-m", "bin"]);
    git(root, &["checkout", "-b", "feature"]);
    fs::write(root.join("a.txt"), "1\ntwo\n3\n4\n").expect("edit a");
    git(root, &["mv", "b.txt", "c.txt"]);
    fs::write(root.join("c.txt"), "b1\nb2\nb3\nb4\nb5\nb6\nb7\nB8\n").expect("edit c");
    git(root, &["rm", "-q", "gone.txt"]);
    fs::write(root.join("logo.bin"), [0u8, 9, 9]).expect("edit bin");
    git(root, &["add", "-A"]);
    git(root, &["commit", "-m", "feature"]);
    fs::write(root.join("a.txt"), "1\ntwo\n3\n4\nstaged\n").expect("staged");
    git(root, &["add", "a.txt"]);
    fs::write(root.join("c.txt"), "b1\nunstaged\n").expect("unstaged");
    fs::write(root.join("new.txt"), "n1\nn2\nn3").expect("untracked");
    fs::write(root.join("blob.dat"), [7u8, 0, 7]).expect("untracked bin");
    #[cfg(unix)]
    std::os::unix::fs::symlink("a.txt", root.join("link")).expect("symlink");
}

#[test]
fn quick_size_matches_the_full_ledger_for_every_scope() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path().join("repo");
    mixed_fixture(&root);
    let main = head_sha(&root, "main");
    let feature = head_sha(&root, "feature");
    let scopes = [
        (DiffScope::WorkingTree { staged_only: false }, false),
        (DiffScope::WorkingTree { staged_only: false }, true),
        (DiffScope::WorkingTree { staged_only: true }, false),
        (DiffScope::Unstaged, false),
        (DiffScope::Unstaged, true),
        (DiffScope::Range("main...HEAD".to_string()), false),
        (DiffScope::Range("main..HEAD".to_string()), false),
        (DiffScope::Range("main".to_string()), false),
        (
            DiffScope::RangePlusWorkingTree("main...HEAD".to_string()),
            false,
        ),
        (
            DiffScope::CommitRefs {
                base_sha: main,
                head_sha: feature,
            },
            false,
        ),
    ];
    for (scope, exclude_untracked) in scopes {
        let repo = input(&root, scope.clone(), exclude_untracked);
        let quick = quick_size(&repo).expect("quick size");
        assert_eq!(
            quick,
            full_size(&repo),
            "{scope:?} exclude_untracked={exclude_untracked}"
        );
    }
}

#[test]
fn quick_size_counts_unstaged_edits_and_untracked_lines() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path().join("repo");
    mixed_fixture(&root);
    // c.txt: 8 lines -> 2 (b1 kept): +1 -7; untracked new.txt +3, link +1, blob.dat binary.
    let tracked = quick_size(&input(&root, DiffScope::Unstaged, true)).expect("tracked only");
    assert_eq!((tracked.files, tracked.added, tracked.removed), (1, 1, 7));
    let all = quick_size(&input(&root, DiffScope::Unstaged, false)).expect("with untracked");
    assert_eq!((all.files, all.added, all.removed), (4, 5, 7));
}

#[test]
fn quick_size_of_an_unborn_repository_counts_staged_and_untracked_files() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path().join("repo");
    init_repo(&root);
    fs::write(root.join("first.txt"), "a\nb\n").expect("write");
    git(&root, &["add", "first.txt"]);
    fs::write(root.join("loose.txt"), "c\n").expect("write");
    let repo = input(&root, DiffScope::WorkingTree { staged_only: false }, false);
    let quick = quick_size(&repo).expect("quick size");
    assert_eq!((quick.files, quick.added, quick.removed), (2, 3, 0));
    assert_eq!(quick, full_size(&repo));
}

#[test]
fn list_commits_page_paginates_parses_refs_and_filters() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path().join("repo");
    init_repo(&root);
    commit_file(&root, "a.txt", "1\n", "alpha initial");
    git(&root, &["tag", "v0.1.0"]);
    commit_file(&root, "b.txt", "2\n", "beta feature");
    commit_file(&root, "c.txt", "3\n", "gamma fixup");
    commit_file(&root, "d.txt", "4\n", "delta polish");

    let page1 = hunkweave_core::discover::list_commits_page(&root, None, 0, 2);
    assert_eq!(page1.commits.len(), 2);
    assert!(page1.has_more);
    assert_eq!(page1.commits[0].subject, "delta polish");
    assert_eq!(page1.commits[1].subject, "gamma fixup");
    assert!(page1.commits[0].refs.iter().any(|r| r.contains("HEAD")));

    let page2 = hunkweave_core::discover::list_commits_page(&root, None, 2, 2);
    assert_eq!(page2.commits.len(), 2);
    assert!(!page2.has_more);
    assert_eq!(page2.commits[0].subject, "beta feature");
    assert_eq!(page2.commits[1].subject, "alpha initial");
    assert!(page2.commits[1].refs.contains(&"v0.1.0".to_string()));

    let by_subject = hunkweave_core::discover::list_commits_page(&root, Some("beta"), 0, 10);
    assert_eq!(by_subject.commits.len(), 1);
    assert_eq!(by_subject.commits[0].subject, "beta feature");
    assert!(!by_subject.has_more);

    let short = &page2.commits[1].short_sha;
    let by_sha = hunkweave_core::discover::list_commits_page(&root, Some(short), 0, 10);
    assert_eq!(by_sha.commits.len(), 1);
    assert_eq!(by_sha.commits[0].sha, page2.commits[1].sha);
}
