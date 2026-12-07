use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use hunkweave_core::config::IgnoreMatcher;
use hunkweave_core::git::{
    DiffScope, RawFileDiff, RawHunk, RawRepoDiff, RepoInput, collect_repo_diff,
    compute_repo_stream_key, read_file_context, read_full_blob, resolve_full_diff_args,
    resolve_scope_endpoints,
};
use hunkweave_core::ledger::build_hunk_ledger;
use hunkweave_core::types::{
    CoreError, CoverageStats, FileStatus, HunkLedger, NoiseClass, ReviewPlan,
};
use hunkweave_core::verifier::verify_and_repair_plan;
use tempfile::TempDir;

fn git(root: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .arg("-C")
        .arg(root)
        .args(args)
        .env("GIT_AUTHOR_NAME", "Test User")
        .env("GIT_AUTHOR_EMAIL", "test@example.com")
        .env("GIT_COMMITTER_NAME", "Test User")
        .env("GIT_COMMITTER_EMAIL", "test@example.com")
        .output()
        .expect("git command should spawn");
    assert!(
        output.status.success(),
        "git {:?} failed: stdout={}, stderr={}",
        args,
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

fn init_repo(root: &Path) {
    git(root, &["init", "-b", "main"]);
    git(root, &["config", "user.name", "Test User"]);
    git(root, &["config", "user.email", "test@example.com"]);
}

fn make_input(repo_id: &str, root: &Path, scope: DiffScope) -> RepoInput {
    RepoInput {
        repo_id: repo_id.to_string(),
        root: root.to_path_buf(),
        scope,
        branch_hint: None,
        pr_url: None,
        is_readonly_cache: false,
        exclude_untracked: false,
    }
}

#[test]
fn working_tree_collects_modified_staged_renamed_deleted_binary_and_untracked() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path();
    init_repo(root);

    fs::write(
        root.join(".gitattributes"),
        "*.gen.rs linguist-generated=true\n",
    )
    .expect("gitattributes");
    fs::write(root.join(".hunkweaveignore"), "ignored.log\n").expect("hunkweaveignore");
    fs::write(root.join("mod.txt"), "line1\nline2\nline3\n").expect("mod");
    fs::write(root.join("staged.txt"), "alpha\nbeta\n").expect("staged");
    fs::write(
        root.join("to_rename.txt"),
        "rename line 1\nrename line 2\nrename line 3\nrename line 4\n",
    )
    .expect("to_rename");
    fs::write(root.join("to_delete.txt"), "bye\n").expect("to_delete");
    git(root, &["add", "."]);
    git(root, &["commit", "-m", "initial"]);

    // Unstaged modification
    fs::write(root.join("mod.txt"), "line1\nline2-edited\nline3\n").expect("edit mod");
    // Staged modification
    fs::write(root.join("staged.txt"), "alpha\nbeta-staged\n").expect("edit staged");
    git(root, &["add", "staged.txt"]);
    // Staged rename
    git(root, &["mv", "to_rename.txt", "renamed.txt"]);
    // Staged delete
    git(root, &["rm", "to_delete.txt"]);
    // Untracked text file
    fs::write(root.join("untracked.txt"), "hello\nworld\n").expect("untracked");
    // Untracked generated file matching .gitattributes
    fs::write(root.join("foo.gen.rs"), "// generated\npub fn x() {}\n").expect("gen");
    // Untracked binary file (with NUL byte)
    fs::write(
        root.join("blob.bin"),
        [0x89, 0x50, 0x4E, 0x47, 0x00, 0x01, 0x02],
    )
    .expect("bin");
    // Staged binary file
    fs::write(root.join("staged.bin"), [0x00, 0xFF, 0x10, 0x20]).expect("staged bin");
    git(root, &["add", "staged.bin"]);
    // Ignored file via .hunkweaveignore
    fs::write(root.join("ignored.log"), "should be filtered by ledger\n").expect("ignored");

    // Full WorkingTree (staged + unstaged + untracked)
    let raw = collect_repo_diff(&make_input(
        "app",
        root,
        DiffScope::WorkingTree { staged_only: false },
    ))
    .expect("collect working tree diff");

    let by_path: HashMap<&str, _> = raw.files.iter().map(|f| (f.rel_path.as_str(), f)).collect();

    assert_eq!(by_path["mod.txt"].status, FileStatus::Modified);
    assert!(!by_path["mod.txt"].is_binary);
    assert!(!by_path["mod.txt"].git_attr_generated);
    assert_eq!(by_path["mod.txt"].hunks.len(), 1);

    assert_eq!(by_path["staged.txt"].status, FileStatus::Modified);
    assert_eq!(by_path["staged.txt"].hunks.len(), 1);

    assert_eq!(by_path["renamed.txt"].status, FileStatus::Renamed);
    assert_eq!(
        by_path["renamed.txt"].old_path.as_deref(),
        Some("to_rename.txt")
    );

    assert_eq!(by_path["to_delete.txt"].status, FileStatus::Deleted);
    assert_eq!(by_path["to_delete.txt"].removed_lines, 1);

    assert_eq!(by_path["untracked.txt"].status, FileStatus::Untracked);
    assert!(!by_path["untracked.txt"].is_binary);
    assert_eq!(by_path["untracked.txt"].added_lines, 2);
    assert_eq!(by_path["untracked.txt"].hunks.len(), 1);
    assert_eq!(
        by_path["untracked.txt"].hunks[0].lines,
        vec!["+hello".to_string(), "+world".to_string()]
    );

    assert_eq!(by_path["foo.gen.rs"].status, FileStatus::Untracked);
    assert!(by_path["foo.gen.rs"].git_attr_generated);

    assert_eq!(by_path["blob.bin"].status, FileStatus::Untracked);
    assert!(by_path["blob.bin"].is_binary);
    assert!(by_path["blob.bin"].hunks.is_empty());

    assert_eq!(by_path["staged.bin"].status, FileStatus::Added);
    assert!(by_path["staged.bin"].is_binary);
    assert!(by_path["staged.bin"].hunks.is_empty());

    // Build ledger and verify .hunkweaveignore filtering and HunkId format
    let mut ignores = HashMap::new();
    ignores.insert(
        "app".to_string(),
        IgnoreMatcher::from_repo_root(root).expect("ignore matcher"),
    );
    let ledger = build_hunk_ledger(vec![raw], &ignores, 1500, &[]).expect("build ledger");
    let ignored_entry = ledger
        .files
        .iter()
        .find(|f| f.rel_path == "ignored.log")
        .expect("ignored.log stays in the ledger (folded, not dropped)");
    assert_eq!(ignored_entry.noise, NoiseClass::Generated);
    let ignored_digest = hunkweave_core::ledger::build_ai_input_digests(&ledger)
        .into_iter()
        .find(|d| d.rel_path == "ignored.log")
        .expect("ignored.log digest");
    assert!(
        ignored_digest.hunks.is_empty(),
        "ignored files expose no hunks to AI"
    );
    let mod_entry = ledger
        .files
        .iter()
        .find(|f| f.rel_path == "mod.txt")
        .expect("mod.txt in ledger");
    let id_str = mod_entry.hunks[0].id.as_str();
    let parts: Vec<&str> = id_str.split(':').collect();
    assert_eq!(parts.len(), 3, "HunkId must be <repo_id>:<hash8>:<idx>");
    assert_eq!(parts[0], "app");
    assert_eq!(parts[1].len(), 8);
    assert!(parts[1].chars().all(|c| c.is_ascii_hexdigit()));
    assert_eq!(parts[2], "0");

    let bin_entry = ledger
        .files
        .iter()
        .find(|f| f.rel_path == "blob.bin")
        .expect("blob.bin in ledger");
    assert!(bin_entry.is_binary);
    assert!(
        bin_entry
            .bulk_summary
            .as_ref()
            .is_some_and(|summary| summary.is_binary)
    );

    // Staged-only should exclude untracked & unstaged-only files
    let staged_only = collect_repo_diff(&make_input(
        "app",
        root,
        DiffScope::WorkingTree { staged_only: true },
    ))
    .expect("collect staged only");
    let staged_paths: Vec<&str> = staged_only
        .files
        .iter()
        .map(|f| f.rel_path.as_str())
        .collect();
    assert!(staged_paths.contains(&"staged.txt"));
    assert!(staged_paths.contains(&"renamed.txt"));
    assert!(staged_paths.contains(&"to_delete.txt"));
    assert!(staged_paths.contains(&"staged.bin"));
    assert!(!staged_paths.contains(&"mod.txt"));
    assert!(!staged_paths.contains(&"untracked.txt"));
    assert!(!staged_paths.contains(&"blob.bin"));
}

#[test]
fn test_content_hash_stable_across_shifts_and_distinct_for_duplicates() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path();
    init_repo(root);

    let mut base_lines: Vec<String> = (1..=10).map(|i| format!("// preamble {i}")).collect();
    base_lines.extend([
        "fn helper() -> i32 {".to_string(),
        "    1".to_string(),
        "}".to_string(),
    ]);
    for i in 0..40 {
        base_lines.push(format!("// spacer {i}"));
    }
    base_lines.push("fn helper() -> i32 {".to_string());
    base_lines.push("    1".to_string());
    base_lines.push("}".to_string());

    fs::write(root.join("lib.rs"), format!("{}\n", base_lines.join("\n"))).expect("write base");
    git(root, &["add", "lib.rs"]);
    git(root, &["commit", "-m", "base with duplicate helpers"]);

    // Modify both identical helper blocks in the same way
    let edited_lines: Vec<String> = base_lines
        .iter()
        .map(|l| {
            if l == "    1" {
                "    42".to_string()
            } else {
                l.clone()
            }
        })
        .collect();
    fs::write(
        root.join("lib.rs"),
        format!("{}\n", edited_lines.join("\n")),
    )
    .expect("write edit");

    let raw1 = collect_repo_diff(&make_input(
        "repo",
        root,
        DiffScope::WorkingTree { staged_only: false },
    ))
    .expect("diff 1");
    let ledger1 = build_hunk_ledger(vec![raw1], &HashMap::new(), 1500, &[]).expect("ledger 1");
    let file1 = &ledger1.files[0];
    assert_eq!(file1.hunks.len(), 2, "expected 2 hunks for the two helpers");

    let h0 = file1.hunks[0].content_hash.clone();
    let h1 = file1.hunks[1].content_hash.clone();
    assert_ne!(
        h0, h1,
        "duplicate identical hunks in the same file must have distinct content_hash via occurrence_idx"
    );
    let orig_new_start_0 = file1.hunks[0].new_start;
    let orig_new_start_1 = file1.hunks[1].new_start;

    // Now insert 25 new lines at line 1 above h0 (shifting @@ line numbers for both hunks)
    let mut shifted_lines = (1..=25)
        .map(|i| format!("// header line {i}"))
        .collect::<Vec<_>>();
    shifted_lines.extend(edited_lines);
    fs::write(
        root.join("lib.rs"),
        format!("{}\n", shifted_lines.join("\n")),
    )
    .expect("write shifted");

    let raw2 = collect_repo_diff(&make_input(
        "repo",
        root,
        DiffScope::WorkingTree { staged_only: false },
    ))
    .expect("diff 2");
    let ledger2 = build_hunk_ledger(vec![raw2], &HashMap::new(), 1500, &[]).expect("ledger 2");
    let file2 = &ledger2.files[0];
    assert_eq!(
        file2.hunks.len(),
        3,
        "expected top insertion hunk + 2 shifted helper hunks"
    );

    // Downstream unchanged hunks shifted by +25 lines and keep exact same content_hash
    assert_eq!(file2.hunks[1].new_start, orig_new_start_0 + 25);
    assert_eq!(file2.hunks[2].new_start, orig_new_start_1 + 25);
    assert_eq!(file2.hunks[1].content_hash, h0);
    assert_eq!(file2.hunks[2].content_hash, h1);
}

#[test]
fn repo_id_slug_collision_disambiguates_backend_and_backend_2() {
    let parent = TempDir::new().expect("tempdir");
    let root_a = parent.path().join("org_a").join("backend");
    let root_b = parent.path().join("org_b").join("backend");
    fs::create_dir_all(&root_a).expect("mkdir a");
    fs::create_dir_all(&root_b).expect("mkdir b");

    init_repo(&root_a);
    fs::write(root_a.join("a.rs"), "pub fn a() {}\n").expect("a.rs");
    git(&root_a, &["add", "."]);
    git(&root_a, &["commit", "-m", "init a"]);
    fs::write(root_a.join("a.rs"), "pub fn a() { /* v2 */ }\n").expect("edit a.rs");

    init_repo(&root_b);
    fs::write(root_b.join("b.rs"), "pub fn b() {}\n").expect("b.rs");
    git(&root_b, &["add", "."]);
    git(&root_b, &["commit", "-m", "init b"]);
    fs::write(root_b.join("b.rs"), "pub fn b() { /* v2 */ }\n").expect("edit b.rs");

    let diff_a = collect_repo_diff(&make_input(
        "backend",
        &root_a,
        DiffScope::WorkingTree { staged_only: false },
    ))
    .expect("diff a");
    let diff_b = collect_repo_diff(&make_input(
        "backend",
        &root_b,
        DiffScope::WorkingTree { staged_only: false },
    ))
    .expect("diff b");

    let ledger =
        build_hunk_ledger(vec![diff_a, diff_b], &HashMap::new(), 1500, &[]).expect("ledger");
    assert_eq!(ledger.repos.len(), 2);
    assert_eq!(ledger.repos[0].repo_id.as_str(), "backend");
    assert_eq!(ledger.repos[1].repo_id.as_str(), "backend-2");

    assert_eq!(ledger.files[0].repo_id.as_str(), "backend");
    assert!(ledger.files[0].hunks[0].id.as_str().starts_with("backend:"));
    assert_eq!(ledger.files[1].repo_id.as_str(), "backend-2");
    assert!(
        ledger.files[1].hunks[0]
            .id
            .as_str()
            .starts_with("backend-2:")
    );
}

#[test]
fn compute_repo_stream_key_matches_across_scopes_on_same_branch_and_changes_on_branch_switch() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path();
    init_repo(root);

    fs::write(root.join("README.md"), "init\n").expect("readme");
    git(root, &["add", "."]);
    git(root, &["commit", "-m", "initial"]);

    git(root, &["checkout", "-b", "feat/auth"]);
    fs::write(root.join("auth.rs"), "pub fn login() {}\n").expect("auth");
    git(root, &["add", "."]);
    git(root, &["commit", "-m", "add auth"]);

    let wt_key = compute_repo_stream_key(&make_input(
        "repo",
        root,
        DiffScope::WorkingTree { staged_only: false },
    ))
    .expect("wt stream key");
    let staged_key = compute_repo_stream_key(&make_input(
        "repo",
        root,
        DiffScope::WorkingTree { staged_only: true },
    ))
    .expect("staged stream key");
    let range_key = compute_repo_stream_key(&make_input(
        "repo",
        root,
        DiffScope::Range("main..HEAD".to_string()),
    ))
    .expect("range stream key");
    let range_wt_key = compute_repo_stream_key(&make_input(
        "repo",
        root,
        DiffScope::RangePlusWorkingTree("main..HEAD".to_string()),
    ))
    .expect("range+wt stream key");

    assert_eq!(wt_key, range_key);
    assert_eq!(wt_key, staged_key);
    assert_eq!(wt_key, range_wt_key);

    git(root, &["checkout", "-b", "feat/billing"]);
    let other_branch_key = compute_repo_stream_key(&make_input(
        "repo",
        root,
        DiffScope::WorkingTree { staged_only: false },
    ))
    .expect("other branch stream key");

    assert_ne!(wt_key, other_branch_key);
}

#[test]
fn read_file_context_reads_plus_minus_150_lines_from_disk_and_git_sha() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path();
    init_repo(root);

    let committed_lines: Vec<String> = (1..=400).map(|i| format!("committed line {i}")).collect();
    fs::write(
        root.join("big.txt"),
        format!("{}\n", committed_lines.join("\n")),
    )
    .expect("write committed");
    git(root, &["add", "big.txt"]);
    git(root, &["commit", "-m", "400 lines"]);
    let sha = git(root, &["rev-parse", "HEAD"]);

    let mut working_lines = committed_lines.clone();
    working_lines[199] = "working tree line 200".to_string();
    fs::write(
        root.join("big.txt"),
        format!("{}\n", working_lines.join("\n")),
    )
    .expect("write working");

    // 200 +- 150 => lines 50..=350 (301 lines)
    let from_sha =
        read_file_context(root, Some(&sha), "big.txt", 50, 350).expect("context from sha");
    assert_eq!(from_sha.len(), 301);
    assert_eq!(from_sha[0], "committed line 50");
    assert_eq!(from_sha[150], "committed line 200");
    assert_eq!(from_sha[300], "committed line 350");

    let from_disk = read_file_context(root, None, "big.txt", 50, 350).expect("context from disk");
    assert_eq!(from_disk.len(), 301);
    assert_eq!(from_disk[0], "committed line 50");
    assert_eq!(from_disk[150], "working tree line 200");
    assert_eq!(from_disk[300], "committed line 350");

    let full_sha = read_full_blob(root, Some(&sha), "big.txt").expect("full blob sha");
    assert!(full_sha.contains("committed line 200"));
    assert!(!full_sha.contains("working tree line 200"));

    let full_disk = read_full_blob(root, None, "big.txt").expect("full blob disk");
    assert!(full_disk.contains("working tree line 200"));

    // Out-of-bounds clamping and path traversal rejection
    let clamped = read_file_context(root, None, "big.txt", 395, 500).expect("clamped");
    assert_eq!(clamped.len(), 6);
    assert_eq!(clamped[0], "committed line 395");
    assert_eq!(clamped[5], "committed line 400");

    assert!(read_full_blob(root, None, "../etc/passwd").is_err());
    assert!(read_full_blob(root, Some(&sha), "does_not_exist.txt").is_err());
}

#[test]
fn range_range_plus_working_tree_commit_refs_and_spaces_in_filename() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path();
    init_repo(root);

    fs::write(root.join("my file.txt"), "one\ntwo\n").expect("write");
    git(root, &["add", "."]);
    git(root, &["commit", "-m", "base"]);
    let base_sha = git(root, &["rev-parse", "HEAD"]);

    git(root, &["checkout", "-b", "feat/range"]);
    fs::write(root.join("my file.txt"), "one\ntwo-committed\n").expect("write");
    git(root, &["add", "."]);
    git(root, &["commit", "-m", "feat commit"]);
    let head_sha = git(root, &["rev-parse", "HEAD"]);

    // Add untracked working tree file on top
    fs::write(root.join("extra.txt"), "untracked line\n").expect("extra");

    let range_diff = collect_repo_diff(&make_input(
        "repo",
        root,
        DiffScope::Range("main..HEAD".to_string()),
    ))
    .expect("range diff");
    assert_eq!(range_diff.files.len(), 1);
    assert_eq!(range_diff.files[0].rel_path, "my file.txt");

    let commit_refs_diff = collect_repo_diff(&make_input(
        "repo",
        root,
        DiffScope::CommitRefs {
            base_sha: base_sha.clone(),
            head_sha: head_sha.clone(),
        },
    ))
    .expect("commit refs diff");
    assert_eq!(commit_refs_diff.files.len(), 1);
    assert_eq!(commit_refs_diff.files[0].rel_path, "my file.txt");

    let range_plus_wt = collect_repo_diff(&make_input(
        "repo",
        root,
        DiffScope::RangePlusWorkingTree("main..HEAD".to_string()),
    ))
    .expect("range+wt diff");
    let paths: Vec<&str> = range_plus_wt
        .files
        .iter()
        .map(|f| f.rel_path.as_str())
        .collect();
    assert_eq!(paths, vec!["extra.txt", "my file.txt"]);
}

fn raw_file_at(rel_path: &str, status: FileStatus, lines: &[&str]) -> RawFileDiff {
    let hunks = if lines.is_empty() {
        Vec::new()
    } else {
        vec![RawHunk {
            old_start: 0,
            old_count: 0,
            new_start: 1,
            new_count: lines.len(),
            header: format!("@@ -0,0 +1,{} @@", lines.len()),
            context_hint: None,
            added_lines: lines.len(),
            removed_lines: 0,
            lines: lines.iter().map(|l| format!("+{l}")).collect(),
        }]
    };
    RawFileDiff {
        rel_path: rel_path.to_string(),
        old_path: None,
        status,
        is_binary: false,
        git_attr_generated: false,
        head_lines: lines.iter().map(|l| l.to_string()).collect(),
        head_line_count: Some(lines.len()),
        added_lines: lines.len(),
        removed_lines: 0,
        hunks,
    }
}

fn all_hunk_ids(ledger: &HunkLedger) -> Vec<String> {
    ledger
        .files
        .iter()
        .flat_map(|f| f.hunks.iter().map(|h| h.id.0.clone()))
        .collect()
}

#[test]
fn subdirectory_root_is_normalised_to_the_git_toplevel() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path();
    init_repo(root);
    fs::create_dir_all(root.join("sub")).expect("sub dir");
    fs::write(root.join("sub/a.txt"), "one\ntwo\n").expect("a");
    fs::write(root.join("top.txt"), "top\n").expect("top");
    git(root, &["add", "."]);
    git(root, &["commit", "-m", "base"]);

    fs::write(root.join("sub/a.txt"), "one\ntwo-edited\n").expect("edit a");
    fs::write(root.join("sub/new.txt"), "fresh\n").expect("new");
    fs::write(root.join("outside-sub.txt"), "sibling\n").expect("outside");

    let sub_root = root.join("sub");
    let raw = collect_repo_diff(&make_input(
        "app",
        &sub_root,
        DiffScope::WorkingTree { staged_only: false },
    ))
    .expect("collect from subdirectory");

    assert_eq!(raw.root, fs::canonicalize(root).expect("canonical root"));
    let by_path: HashMap<&str, _> = raw.files.iter().map(|f| (f.rel_path.as_str(), f)).collect();
    assert_eq!(
        by_path.keys().copied().collect::<HashSet<_>>(),
        HashSet::from(["sub/a.txt", "sub/new.txt", "outside-sub.txt"])
    );
    assert_eq!(by_path["sub/new.txt"].hunks[0].lines, vec!["+fresh"]);
    assert_eq!(by_path["outside-sub.txt"].hunks[0].lines, vec!["+sibling"]);
    assert_eq!(by_path["sub/a.txt"].head_lines, vec!["one", "two-edited"]);

    // Disk reads take toplevel-relative paths whichever directory the caller started in.
    assert_eq!(
        read_full_blob(&sub_root, None, "sub/a.txt").expect("disk read"),
        "one\ntwo-edited\n"
    );
}

#[test]
fn bare_rev_range_means_rev_to_head_and_ignores_the_working_tree() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path();
    init_repo(root);
    fs::write(root.join("a.txt"), "one\n").expect("a");
    git(root, &["add", "."]);
    git(root, &["commit", "-m", "base"]);
    git(root, &["checkout", "-b", "feat"]);
    fs::write(root.join("a.txt"), "one\ncommitted\n").expect("a2");
    git(root, &["commit", "-am", "feat"]);
    fs::write(root.join("a.txt"), "one\ncommitted\nDIRTY-UNCOMMITTED\n").expect("dirty");

    let scope = DiffScope::Range("main".to_string());
    let raw = collect_repo_diff(&make_input("repo", root, scope.clone())).expect("bare rev");

    assert_eq!(raw.range_label, "main..HEAD");
    assert_eq!(raw.files.len(), 1);
    assert_eq!(raw.files[0].hunks[0].lines, vec![" one", "+committed"]);
    assert_eq!(raw.files[0].head_lines, vec!["one", "committed"]);

    let endpoints = resolve_scope_endpoints(root, &scope).expect("endpoints");
    assert_eq!(endpoints.base_ref.as_deref(), Some("main"));
    assert_eq!(endpoints.head_ref.as_deref(), Some("HEAD"));
    assert_eq!(
        resolve_full_diff_args(root, &scope).expect("args"),
        vec!["--end-of-options", "main..HEAD"]
    );
}

#[test]
fn option_like_revs_are_rejected_and_branch_named_like_a_file_is_not_ambiguous() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path();
    init_repo(root);
    // A file sharing the base branch's name makes a bare `git diff main` ambiguous.
    fs::write(root.join("main"), "file named like the branch\n").expect("main file");
    fs::write(root.join("a.txt"), "one\n").expect("a");
    git(root, &["add", "."]);
    git(root, &["commit", "-m", "base"]);
    git(root, &["checkout", "-b", "feat"]);
    fs::write(root.join("a.txt"), "one\ntwo\n").expect("a2");
    git(root, &["commit", "-am", "feat"]);

    for scope in [
        DiffScope::Range("main".to_string()),
        DiffScope::Range("main..HEAD".to_string()),
        DiffScope::Range("main...HEAD".to_string()),
        DiffScope::RangePlusWorkingTree("main".to_string()),
        DiffScope::CommitRefs {
            base_sha: "main".to_string(),
            head_sha: "feat".to_string(),
        },
    ] {
        let raw = collect_repo_diff(&make_input("repo", root, scope.clone()))
            .unwrap_or_else(|err| panic!("{scope:?} must not be ambiguous: {err}"));
        let paths: Vec<&str> = raw.files.iter().map(|f| f.rel_path.as_str()).collect();
        assert_eq!(paths, vec!["a.txt"], "{scope:?}");
    }

    let marker = root.join("pwned.txt");
    let injected = format!("--output={}", marker.display());
    for scope in [
        DiffScope::Range(injected.clone()),
        DiffScope::Range(format!("main..{injected}")),
        DiffScope::Range(format!("{injected}...HEAD")),
        DiffScope::RangePlusWorkingTree(injected.clone()),
        DiffScope::CommitRefs {
            base_sha: injected.clone(),
            head_sha: "HEAD".to_string(),
        },
        DiffScope::CommitRefs {
            base_sha: "main".to_string(),
            head_sha: "-p".to_string(),
        },
    ] {
        let err = collect_repo_diff(&make_input("repo", root, scope.clone()))
            .expect_err("option-like rev must be rejected");
        assert!(
            matches!(&err, CoreError::InvalidConfig(msg) if msg.contains("must not start with '-'")),
            "{scope:?} gave {err}"
        );
        assert!(resolve_full_diff_args(root, &scope).is_err(), "{scope:?}");
        assert!(resolve_scope_endpoints(root, &scope).is_err(), "{scope:?}");
    }
    assert!(!marker.exists(), "git must never see the injected option");

    assert!(matches!(
        read_full_blob(root, Some("--textconv"), "a.txt"),
        Err(CoreError::InvalidConfig(_))
    ));
    assert_eq!(
        read_full_blob(root, Some("main"), "a.txt").expect("show"),
        "one\n"
    );
    assert!(matches!(
        read_full_blob(root, Some("main"), "missing.txt"),
        Err(CoreError::NotFound(_))
    ));
}

#[test]
fn textconv_filters_never_run_while_collecting_a_diff() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path();
    init_repo(root);
    fs::write(root.join(".gitattributes"), "*.enc diff=vault\n").expect("attrs");
    git(
        root,
        &["config", "diff.vault.textconv", "echo DECRYPTED-SECRET"],
    );
    fs::write(root.join("db.enc"), "cipher-v1\n").expect("enc");
    git(root, &["add", "."]);
    git(root, &["commit", "-m", "base"]);
    fs::write(root.join("db.enc"), "cipher-v2\n").expect("enc2");

    let raw = collect_repo_diff(&make_input(
        "repo",
        root,
        DiffScope::WorkingTree { staged_only: false },
    ))
    .expect("collect");

    let lines = &raw.files[0].hunks[0].lines;
    assert_eq!(lines, &vec!["-cipher-v1", "+cipher-v2"]);
    assert!(!format!("{raw:?}").contains("DECRYPTED-SECRET"));
}

#[cfg(unix)]
#[test]
fn untracked_symlinks_are_never_read_through_and_huge_untracked_files_are_not_loaded() {
    let dir = TempDir::new().expect("tempdir");
    let outside = dir.path().join("outside-id_rsa");
    fs::write(&outside, "PRIVATE-KEY-MATERIAL\n").expect("outside secret");
    let root = dir.path().join("repo");
    fs::create_dir_all(&root).expect("repo dir");
    let root = root.as_path();
    init_repo(root);
    fs::write(root.join("a.txt"), "one\n").expect("a");
    git(root, &["add", "."]);
    git(root, &["commit", "-m", "base"]);

    std::os::unix::fs::symlink(&outside, root.join("key")).expect("symlink");
    std::os::unix::fs::symlink("a.txt", root.join("inside-link")).expect("inner symlink");
    fs::write(root.join("huge.txt"), "x".repeat(64 * 1024 * 1024 + 1)).expect("huge");
    // A multi-megabyte text seed is still read as text, so it can be previewed and folded as bulk.
    fs::write(
        root.join("seed.sql"),
        "INSERT INTO t VALUES (1);\n".repeat(250_000),
    )
    .expect("seed");

    let raw = collect_repo_diff(&make_input(
        "repo",
        root,
        DiffScope::WorkingTree { staged_only: false },
    ))
    .expect("collect");
    let by_path: HashMap<&str, _> = raw.files.iter().map(|f| (f.rel_path.as_str(), f)).collect();

    let key = by_path["key"];
    assert_eq!(key.status, FileStatus::Untracked);
    assert!(!key.is_binary);
    assert_eq!(
        key.hunks[0].lines,
        vec![format!("+{}", outside.display())],
        "a symlink is shown as its target text, like git does"
    );
    assert_eq!(by_path["inside-link"].hunks[0].lines, vec!["+a.txt"]);
    assert!(!format!("{raw:?}").contains("PRIVATE-KEY-MATERIAL"));

    let huge = by_path["huge.txt"];
    assert!(huge.is_binary, "oversized untracked file folds as binary");
    assert!(huge.hunks.is_empty() && huge.head_lines.is_empty());
    let seed = by_path["seed.sql"];
    assert!(!seed.is_binary);
    assert_eq!(seed.added_lines, 250_000);

    // The working-tree reader refuses a link that leaves the repo but follows one that stays in.
    let err = read_full_blob(root, None, "key").expect_err("escaping symlink");
    assert!(
        matches!(&err, CoreError::InvalidConfig(msg) if msg.contains("outside the repository root")),
        "got {err}"
    );
    assert!(read_file_context(root, None, "key", 1, 10).is_err());
    assert_eq!(
        read_full_blob(root, None, "inside-link").expect("inner link"),
        "one\n"
    );
}

#[cfg(unix)]
#[test]
fn zero_hunk_files_get_a_meta_placeholder_hunk_and_land_in_a_chapter() {
    use std::os::unix::fs::PermissionsExt;

    let dir = TempDir::new().expect("tempdir");
    let root = dir.path();
    init_repo(root);
    git(root, &["config", "core.fileMode", "true"]);
    fs::write(root.join("old_name.txt"), "l1\nl2\nl3\nl4\n").expect("rename src");
    fs::write(root.join("script.sh"), "#!/bin/sh\necho hi\n").expect("script");
    git(root, &["add", "."]);
    git(root, &["commit", "-m", "base"]);

    git(root, &["mv", "old_name.txt", "new_name.txt"]);
    fs::set_permissions(root.join("script.sh"), fs::Permissions::from_mode(0o755)).expect("chmod");
    fs::write(root.join("empty_staged.txt"), "").expect("empty staged");
    git(root, &["add", "empty_staged.txt"]);
    fs::write(root.join("empty_untracked.txt"), "").expect("empty untracked");

    let raw = collect_repo_diff(&make_input(
        "app",
        root,
        DiffScope::WorkingTree { staged_only: false },
    ))
    .expect("collect");
    let ledger = build_hunk_ledger(vec![raw], &HashMap::new(), 1500, &[]).expect("ledger");

    let expected = [
        (
            "new_name.txt",
            "\\ renamed from old_name.txt (no content change)",
        ),
        ("script.sh", "\\ mode change (no content change)"),
        ("empty_staged.txt", "\\ empty file added"),
        ("empty_untracked.txt", "\\ empty file added"),
    ];
    let ledger_paths: Vec<&str> = ledger.files.iter().map(|f| f.rel_path.as_str()).collect();
    assert_eq!(ledger_paths.len(), expected.len(), "{ledger_paths:?}");
    for (path, line) in expected {
        let file = ledger
            .files
            .iter()
            .find(|f| f.rel_path == path)
            .unwrap_or_else(|| panic!("{path} missing from ledger"));
        assert_eq!(file.hunks.len(), 1, "{path}");
        let hunk = &file.hunks[0];
        assert!(hunk.id.as_str().ends_with(":meta"), "{path}: {}", hunk.id);
        assert!(!hunk.is_bulk_placeholder);
        assert_eq!(hunk.header, "@@ meta @@");
        assert_eq!(hunk.lines, vec![line.to_string()], "{path}");
        assert_eq!((hunk.added_lines, hunk.removed_lines), (0, 0));
    }

    let ids = all_hunk_ids(&ledger);
    assert_eq!(ids.iter().collect::<HashSet<_>>().len(), ids.len());

    // An analyzer that assigns nothing must still surface every zero-hunk file.
    let empty_plan = ReviewPlan {
        schema_version: 1,
        strategy: "digest-ai".to_string(),
        overview: String::new(),
        chapters: Vec::new(),
        edges: Vec::new(),
        spec_traceability: Vec::new(),
        orphan_hunk_ids: Vec::new(),
        unassigned_hunk_ids: Vec::new(),
        coverage_stats: CoverageStats::default(),
    };
    let (plan, _) = verify_and_repair_plan(empty_plan, &ledger);
    let in_chapters: Vec<&String> = plan.chapters.iter().flat_map(|c| &c.hunk_ids).collect();
    assert_eq!(
        in_chapters.len(),
        ids.len(),
        "each hunk in exactly one chapter"
    );
    assert_eq!(
        in_chapters.into_iter().collect::<HashSet<_>>(),
        ids.iter().collect::<HashSet<_>>()
    );
    for file in &ledger.files {
        assert_eq!(file.noise, NoiseClass::HandWritten, "{}", file.rel_path);
    }
    assert_eq!(plan.coverage_stats.total_handwritten_hunks, ids.len());
}

#[test]
fn zero_hunk_generated_and_sensitive_files_partition_into_their_own_buckets() {
    let mut renamed_lock = raw_file_at("web/pnpm-lock.yaml", FileStatus::Renamed, &[]);
    renamed_lock.old_path = Some("pnpm-lock.yaml".to_string());
    let files = vec![
        renamed_lock,
        raw_file_at("deploy/.env", FileStatus::Added, &[]),
        raw_file_at("src/empty.rs", FileStatus::Deleted, &[]),
    ];
    let ledger = build_hunk_ledger(wrap_single_repo(files), &HashMap::new(), 1500, &[]).unwrap();

    assert_eq!(ledger.mechanical_hunk_ids().len(), 1);
    assert_eq!(ledger.sensitive_hunk_ids().len(), 1);
    assert_eq!(ledger.handwritten_hunk_ids().len(), 1);
    assert_eq!(
        ledger.files[2].hunks[0].lines,
        vec!["\\ empty file deleted"]
    );
    assert!(all_hunk_ids(&ledger).iter().all(|id| id.ends_with(":meta")));
}

fn wrap_single_repo(files: Vec<RawFileDiff>) -> Vec<RawRepoDiff> {
    vec![RawRepoDiff {
        repo_id: "app".to_string(),
        root: PathBuf::from("/tmp/app"),
        branch: None,
        range_label: "working-tree".to_string(),
        stream_key: "stream".to_string(),
        pr_url: None,
        is_readonly_cache: false,
        files,
    }]
}

#[test]
fn rm_cached_file_still_on_disk_yields_one_entry_and_unique_hunk_ids() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path();
    init_repo(root);
    fs::write(root.join("kept.txt"), "still on disk\n").expect("kept");
    git(root, &["add", "."]);
    git(root, &["commit", "-m", "base"]);
    git(root, &["rm", "--cached", "kept.txt"]);

    let raw = collect_repo_diff(&make_input(
        "app",
        root,
        DiffScope::WorkingTree { staged_only: false },
    ))
    .expect("collect");

    assert_eq!(
        raw.files.len(),
        1,
        "tracked entry wins over the untracked twin"
    );
    assert_eq!(raw.files[0].rel_path, "kept.txt");
    assert_eq!(raw.files[0].status, FileStatus::Deleted);

    let ledger = build_hunk_ledger(vec![raw], &HashMap::new(), 1500, &[]).expect("ledger");
    let ids = all_hunk_ids(&ledger);
    assert_eq!(ids.iter().collect::<HashSet<_>>().len(), ids.len());
}

#[test]
fn ledger_disambiguates_hunk_ids_when_a_path_repeats() {
    let files = vec![
        raw_file_at("dup.txt", FileStatus::Deleted, &["a"]),
        raw_file_at("dup.txt", FileStatus::Untracked, &["a"]),
        raw_file_at("dup.txt", FileStatus::Untracked, &[]),
    ];
    let ledger = build_hunk_ledger(wrap_single_repo(files), &HashMap::new(), 1500, &[]).unwrap();

    let ids = all_hunk_ids(&ledger);
    assert_eq!(ids.len(), 3, "no entry is dropped");
    assert_eq!(ids.iter().collect::<HashSet<_>>().len(), 3, "{ids:?}");
    let key = ids[0]
        .strip_suffix(":0")
        .expect("first id keeps its format");
    assert_eq!(ids[1], format!("{key}-2:0"));
    assert_eq!(ids[2], format!("{key}-3:meta"));
}

/// `a.txt` staged, `b.txt` edited but unstaged, `new.txt` untracked.
fn repo_with_staged_unstaged_and_untracked(root: &Path) {
    init_repo(root);
    fs::write(root.join("a.txt"), "a\n").expect("a");
    fs::write(root.join("b.txt"), "b\n").expect("b");
    git(root, &["add", "."]);
    git(root, &["commit", "-m", "base"]);
    fs::write(root.join("a.txt"), "a\nstaged\n").expect("a2");
    git(root, &["add", "a.txt"]);
    fs::write(root.join("b.txt"), "b\nunstaged\n").expect("b2");
    fs::write(root.join("new.txt"), "new\n").expect("new");
}

fn paths(raw: &RawRepoDiff) -> Vec<&str> {
    raw.files.iter().map(|f| f.rel_path.as_str()).collect()
}

#[test]
fn unstaged_scope_shows_only_unstaged_edits() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path();
    repo_with_staged_unstaged_and_untracked(root);

    let raw = collect_repo_diff(&make_input("repo", root, DiffScope::Unstaged)).expect("unstaged");

    assert_eq!(paths(&raw), vec!["b.txt", "new.txt"]);
    assert_eq!(raw.range_label, "unstaged");
    assert_eq!(raw.files[0].hunks[0].lines, vec![" b", "+unstaged"]);
}

#[test]
fn exclude_untracked_drops_new_files_from_working_tree_and_unstaged() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path();
    repo_with_staged_unstaged_and_untracked(root);
    let worktree = DiffScope::WorkingTree { staged_only: false };

    let mut input = make_input("repo", root, worktree.clone());
    input.exclude_untracked = true;
    let raw = collect_repo_diff(&input).expect("worktree tracked only");
    assert_eq!(paths(&raw), vec!["a.txt", "b.txt"]);
    assert_eq!(raw.range_label, "working-tree (tracked only)");

    let mut input = make_input("repo", root, DiffScope::Unstaged);
    input.exclude_untracked = true;
    let raw = collect_repo_diff(&input).expect("unstaged tracked only");
    assert_eq!(paths(&raw), vec!["b.txt"]);
    assert_eq!(raw.range_label, "unstaged (tracked only)");

    let raw = collect_repo_diff(&make_input("repo", root, worktree)).expect("worktree");
    assert_eq!(paths(&raw), vec!["a.txt", "b.txt", "new.txt"]);
    assert_eq!(raw.range_label, "working-tree");
    let raw = collect_repo_diff(&make_input("repo", root, DiffScope::Unstaged)).expect("unstaged");
    assert_eq!(paths(&raw), vec!["b.txt", "new.txt"]);
    assert_eq!(raw.range_label, "unstaged");
}

#[test]
fn unstaged_endpoints_read_the_index_and_the_working_tree() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path();
    repo_with_staged_unstaged_and_untracked(root);

    let endpoints = resolve_scope_endpoints(root, &DiffScope::Unstaged).expect("endpoints");
    assert_eq!(endpoints.base_ref.as_deref(), Some(":"));
    assert_eq!(endpoints.head_ref, None);
    assert_eq!(
        resolve_full_diff_args(root, &DiffScope::Unstaged).expect("args"),
        vec!["--end-of-options"]
    );
}

#[test]
fn repo_input_without_exclude_untracked_deserializes_as_false() {
    let json = r#"{"repo_id":"app","root":"/w/app","scope":{"working_tree":{"staged_only":false}},"branch_hint":null,"pr_url":null,"is_readonly_cache":false}"#;
    let input: RepoInput = serde_json::from_str(json).expect("plan-1 repo input");
    assert!(!input.exclude_untracked);
    assert_eq!(input.scope, DiffScope::WorkingTree { staged_only: false });
}

#[test]
fn collect_repo_diff_populates_head_line_count_and_ignore_matcher_from_patterns() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path();
    init_repo(root);
    fs::write(root.join("keep.rs"), "line 1\nline 2\nline 3\n").expect("keep");
    fs::write(root.join("drop.rs"), "gone 1\ngone 2\n").expect("drop");
    git(root, &["add", "."]);
    git(root, &["commit", "-q", "-m", "init"]);

    fs::write(
        root.join("keep.rs"),
        "line 1\nline 2 modified\nline 3\nline 4\nline 5\n",
    )
    .expect("modify keep");
    fs::remove_file(root.join("drop.rs")).expect("remove drop");
    fs::write(root.join("new.snap"), "s1\ns2\ns3\ns4\n").expect("untracked snap");

    let raw = collect_repo_diff(&make_input(
        "repo",
        root,
        DiffScope::WorkingTree { staged_only: false },
    ))
    .expect("collect");

    let keep = raw.files.iter().find(|f| f.rel_path == "keep.rs").unwrap();
    let drop = raw.files.iter().find(|f| f.rel_path == "drop.rs").unwrap();
    let snap = raw.files.iter().find(|f| f.rel_path == "new.snap").unwrap();
    assert_eq!(keep.head_line_count, Some(5));
    assert_eq!(drop.head_line_count, Some(0));
    assert_eq!(snap.head_line_count, Some(4));

    let matcher =
        hunkweave_core::config::IgnoreMatcher::from_patterns(root, &["*.snap".to_string()])
            .expect("patterns");
    assert!(matcher.is_ignored(Path::new("new.snap")));
    assert!(!matcher.is_ignored(Path::new("keep.rs")));
}
