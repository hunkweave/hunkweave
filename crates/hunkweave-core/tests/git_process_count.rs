//! One test per binary: it sets `GIT_TRACE` for the whole process.

use std::fs;
use std::path::Path;
use std::process::Command;

use hunkweave_core::git::{DiffScope, RepoInput, collect_repo_diff};
use tempfile::TempDir;

const FILES: usize = 60;

fn git(root: &Path, args: &[&str]) {
    let status = Command::new("git")
        .arg("-C")
        .arg(root)
        .args(args)
        .env("GIT_AUTHOR_NAME", "Test User")
        .env("GIT_AUTHOR_EMAIL", "test@example.com")
        .env("GIT_COMMITTER_NAME", "Test User")
        .env("GIT_COMMITTER_EMAIL", "test@example.com")
        .status()
        .expect("git spawns");
    assert!(status.success(), "git {args:?}");
}

fn body(i: usize, version: &str) -> String {
    (0..40)
        .map(|l| format!("file {i} line {l} {version}\n"))
        .collect()
}

#[test]
fn range_collection_reads_head_previews_with_a_bounded_number_of_git_processes() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path().join("repo");
    fs::create_dir_all(root.join("src")).expect("mkdir");
    git(&root, &["init", "-q", "-b", "main"]);
    for i in 0..FILES {
        fs::write(root.join(format!("src/f{i:03}.txt")), body(i, "old")).expect("write");
    }
    fs::write(root.join("latin1.txt"), b"caf\xe9 old\n").expect("write");
    git(&root, &["add", "."]);
    git(&root, &["commit", "-q", "-m", "base"]);
    git(&root, &["checkout", "-q", "-b", "feature"]);
    for i in 0..FILES {
        fs::write(root.join(format!("src/f{i:03}.txt")), body(i, "new")).expect("write");
    }
    fs::write(root.join("latin1.txt"), b"caf\xe9 new\n").expect("write");
    git(&root, &["commit", "-q", "-am", "edit"]);
    // The working tree must not leak into a committed range's previews.
    fs::write(root.join("src/f000.txt"), "uncommitted\n").expect("write");

    let trace = dir.path().join("trace.log");
    // SAFETY: this binary holds a single test, so no other thread reads the environment.
    unsafe { std::env::set_var("GIT_TRACE", &trace) };
    let raw = collect_repo_diff(&RepoInput {
        repo_id: "repo".to_string(),
        root: root.clone(),
        scope: DiffScope::Range("main...HEAD".to_string()),
        branch_hint: None,
        pr_url: None,
        is_readonly_cache: false,
        exclude_untracked: false,
    })
    .expect("collect");
    unsafe { std::env::remove_var("GIT_TRACE") };

    assert_eq!(raw.files.len(), FILES + 1);
    let first = raw
        .files
        .iter()
        .find(|f| f.rel_path == "src/f000.txt")
        .expect("f000");
    let expected: Vec<String> = (0..32).map(|l| format!("file 0 line {l} new")).collect();
    assert_eq!(first.head_lines, expected);
    // Not UTF-8: falls back to the hunk's new-side lines, as before.
    let latin = raw
        .files
        .iter()
        .find(|f| f.rel_path == "latin1.txt")
        .expect("latin1");
    let fallback: Vec<String> = latin
        .hunks
        .iter()
        .flat_map(|h| h.lines.iter())
        .filter_map(|l| l.strip_prefix('+').or_else(|| l.strip_prefix(' ')))
        .map(str::to_string)
        .collect();
    assert_eq!(latin.head_lines, fallback);

    let log = fs::read_to_string(&trace).expect("trace log");
    let commands: Vec<&str> = log
        .lines()
        .filter_map(|l| l.split_once("trace: built-in: git ").map(|(_, cmd)| cmd))
        .collect();
    let shows = commands.iter().filter(|c| c.starts_with("show")).count();
    assert_eq!(shows, 0, "one git show per file: {commands:#?}");
    assert!(
        commands.len() <= 15,
        "{} git processes: {commands:#?}",
        commands.len()
    );
}
