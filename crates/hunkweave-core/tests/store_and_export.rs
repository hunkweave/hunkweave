use std::collections::HashSet;

use hunkweave_core::export::{build_agent_fix_prompt, build_review_markdown};
use hunkweave_core::store::{GroupRow, LoadedNotes, RecentReviewRow, StateStore};
use hunkweave_core::types::{
    Chapter, ChapterKind, ContentHash, CoverageStats, DecisionCard, ExplainMode, ExplainPayload,
    FileEntry, FileRole, FileStatus, HunkEntry, HunkId, HunkLedger, NoiseClass, RepoId, RepoInfo,
    ReviewNote, ReviewNoteDraft, ReviewPlan, RiskLevel, SpecTraceItem,
};
use rusqlite::Connection;
use tempfile::TempDir;

fn assert_send_sync<T: Send + Sync>() {}

fn sample_ledger(repo_stream_key: &str, hunks: Vec<(&str, &str, &str, Vec<&str>)>) -> HunkLedger {
    let entries = hunks
        .into_iter()
        .enumerate()
        .map(|(idx, (hash, file_path, header, lines))| HunkEntry {
            id: HunkId::from(format!("repoA:file{idx}:{idx}")),
            content_hash: ContentHash::from(hash),
            repo_id: RepoId::from("repoA"),
            file_path: file_path.to_string(),
            old_start: 10 + idx,
            old_count: 2,
            new_start: 40 + idx,
            new_count: lines.len().max(1),
            header: header.to_string(),
            context_hint: Some("fn score".to_string()),
            added_lines: 1,
            removed_lines: 0,
            is_bulk_placeholder: false,
            lines: lines.into_iter().map(str::to_string).collect(),
        })
        .collect::<Vec<_>>();

    let files = entries
        .into_iter()
        .map(|hunk| FileEntry {
            repo_id: RepoId::from("repoA"),
            rel_path: hunk.file_path.clone(),
            old_path: None,
            status: FileStatus::Modified,
            role: FileRole::Source,
            noise: NoiseClass::HandWritten,
            is_sensitive: false,
            is_binary: false,
            added_lines: hunk.added_lines,
            removed_lines: hunk.removed_lines,
            head_line_count: None,
            bulk_summary: None,
            hunks: vec![hunk],
        })
        .collect();

    HunkLedger {
        repos: vec![RepoInfo {
            repo_id: RepoId::from("repoA"),
            root: "/workspace/repoA".to_string(),
            branch: Some("feat/one".to_string()),
            range_label: "main..HEAD".to_string(),
            stream_key: repo_stream_key.to_string(),
            pr_url: None,
            is_readonly_cache: false,
        }],
        files,
    }
}

fn sample_plan() -> ReviewPlan {
    ReviewPlan {
        schema_version: 1,
        strategy: "digest-ai".to_string(),
        overview: "Improves grading clamp behavior and adds store persistence.".to_string(),
        chapters: vec![Chapter {
            id: "ch-1".to_string(),
            order: 1,
            title: "Core Grading Logic".to_string(),
            risk: RiskLevel::Medium,
            kind: ChapterKind::Feature,
            summary: "Clamps token scores between 0 and 1.".to_string(),
            key_decisions: vec![DecisionCard {
                title: "Clamp after normalization".to_string(),
                rationale: "Avoids floating-point drift above 1.0.".to_string(),
                hunk_ids: vec!["repoA:file0:0".to_string()],
            }],
            verification_questions: Vec::new(),
            drift_alerts: Vec::new(),
            hunk_ids: vec!["repoA:file0:0".to_string()],
            spec_refs: vec!["M2".to_string()],
        }],
        edges: Vec::new(),
        spec_traceability: vec![SpecTraceItem {
            requirement: "M2: Bounded score".to_string(),
            status: "covered".to_string(),
            chapter_ids: vec!["ch-1".to_string()],
        }],
        orphan_hunk_ids: Vec::new(),
        unassigned_hunk_ids: Vec::new(),
        coverage_stats: CoverageStats {
            total_handwritten_hunks: 1,
            assigned_handwritten_hunks: 1,
            folded_noise_files: 0,
        },
    }
}

#[test]
fn schema_initialization_creates_all_tables_with_wal_enabled() {
    assert_send_sync::<StateStore>();

    let dir = TempDir::new().expect("tempdir");
    let db_path = dir.path().join("nested").join("state.db");

    // Idempotent initialization across repeated opens.
    let store = StateStore::open(&db_path).expect("open store");
    store
        .upsert_session("sess-1", "key-1", r#"["repoA"]"#, r#"["spec-a"]"#)
        .expect("upsert session");
    store
        .upsert_session("sess-1", "key-1-updated", r#"["repoA","repoB"]"#, r#"[]"#)
        .expect("update session");
    drop(store);

    let _reopened = StateStore::open(&db_path).expect("reopen store idempotently");

    let conn = Connection::open(&db_path).expect("raw sqlite connection");
    let journal_mode: String = conn
        .query_row("PRAGMA journal_mode;", [], |row| row.get(0))
        .expect("journal_mode");
    assert_eq!(journal_mode.to_lowercase(), "wal");

    let mut stmt = conn
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .expect("prepare sqlite_master");
    let tables: HashSet<String> = stmt
        .query_map([], |row| row.get(0))
        .expect("query tables")
        .collect::<Result<HashSet<String>, _>>()
        .expect("collect tables");

    for expected in [
        "review_sessions",
        "hunk_reviews",
        "review_notes",
        "analysis_cache",
        "explain_cache",
    ] {
        assert!(
            tables.contains(expected),
            "missing expected SQLite table {expected}; found {tables:?}"
        );
    }

    let updated_key: String = conn
        .query_row(
            "SELECT session_key FROM review_sessions WHERE id = 'sess-1'",
            [],
            |row| row.get(0),
        )
        .expect("query updated session");
    assert_eq!(updated_key, "key-1-updated");
}

#[test]
fn test_notes_survive_agent_fix_via_changed_notes_and_isolate_branches() {
    let dir = TempDir::new().expect("tempdir");
    let db_path = dir.path().join("state.db");
    let store = StateStore::open(&db_path).expect("open store");

    let note_1 = store
        .create_note(
            "sess-1",
            "repoA#feat/one",
            &ReviewNoteDraft {
                chapter_id: Some("ch-1".to_string()),
                hunk_id: Some("repoA:file0:0".to_string()),
                content_hash: Some("hash_1".to_string()),
                repo_id: Some("repoA".to_string()),
                file_path: Some("src/grader.rs".to_string()),
                line_start: Some(40),
                line_end: Some(44),
                body: "Double check lower bound clamping.".to_string(),
                severity: Some("warn".to_string()),
            },
        )
        .expect("create note 1");

    let note_2 = store
        .create_note(
            "sess-1",
            "repoA#feat/one",
            &ReviewNoteDraft {
                chapter_id: Some("ch-1".to_string()),
                hunk_id: Some("repoA:file1:1".to_string()),
                content_hash: Some("hash_2".to_string()),
                repo_id: Some("repoA".to_string()),
                file_path: Some("src/parser.rs".to_string()),
                line_start: Some(12),
                line_end: Some(18),
                body: "Handle empty input without panic.".to_string(),
                severity: Some("must-fix".to_string()),
            },
        )
        .expect("create note 2");

    let _unrelated_note = store
        .create_note(
            "sess-2",
            "repoA#feat/other",
            &ReviewNoteDraft {
                chapter_id: None,
                hunk_id: None,
                content_hash: Some("hash_1".to_string()),
                repo_id: Some("repoA".to_string()),
                file_path: Some("src/grader.rs".to_string()),
                line_start: Some(1),
                line_end: Some(2),
                body: "Unrelated branch note must never leak.".to_string(),
                severity: None,
            },
        )
        .expect("create unrelated note");

    store
        .set_hunk_reviewed("hash_1", "repoA", "src/grader.rs", true)
        .expect("mark hash_1 reviewed");
    store
        .bulk_set_reviewed(&[("hash_temp", "repoA", "src/temp.rs")], true)
        .expect("bulk set reviewed");
    store
        .bulk_set_reviewed(&[("hash_temp", "repoA", "src/temp.rs")], false)
        .expect("bulk clear reviewed");
    drop(store);

    // Reopen store to verify persistence across runs.
    let store = StateStore::open(&db_path).expect("reopen store");

    let next_ledger = sample_ledger(
        "repoA#feat/one",
        vec![
            (
                "hash_1",
                "src/grader.rs",
                "@@ -10,2 +40,3 @@ fn score",
                vec!["+    score.clamp(0.0, 1.0)"],
            ),
            (
                "hash_2_edited",
                "src/parser.rs",
                "@@ -11,2 +41,3 @@ fn parse",
                vec!["+    if input.is_empty() { return Ok(Vec::new()); }"],
            ),
        ],
    );

    let LoadedNotes {
        attached,
        changed_notes,
    } = store
        .load_notes_for_ledger(&["repoA#feat/one".to_string()], &next_ledger)
        .expect("load notes for ledger");

    assert_eq!(attached, vec![note_1.clone()]);
    assert_eq!(changed_notes, vec![note_2.clone()]);
    assert!(
        attached
            .iter()
            .chain(changed_notes.iter())
            .all(|n| n.repo_stream_key == "repoA#feat/one")
    );

    let reviewed = store
        .load_reviewed_hashes(&[
            "hash_1".to_string(),
            "hash_2_edited".to_string(),
            "hash_temp".to_string(),
        ])
        .expect("load reviewed hashes");
    assert_eq!(reviewed, HashSet::from(["hash_1".to_string()]));

    // Update, resolve, and delete note lifecycle.
    let updated = store
        .update_note(&note_2.id, Some("Verified fixed after edit."), Some(true))
        .expect("update note 2");
    assert_eq!(updated.body, "Verified fixed after edit.");
    assert!(updated.resolved);

    let after_resolve = store
        .load_notes_for_ledger(&["repoA#feat/one".to_string()], &next_ledger)
        .expect("reload after resolving note 2");
    assert_eq!(after_resolve.attached, vec![note_1.clone()]);
    assert!(after_resolve.changed_notes.is_empty());

    let resolved_count = store
        .resolve_all_notes(&["repoA#feat/one".to_string()])
        .expect("resolve all notes on stream");
    assert_eq!(resolved_count, 1);

    let after_resolve_all = store
        .load_notes_for_ledger(&["repoA#feat/one".to_string()], &next_ledger)
        .expect("reload after resolve_all");
    assert!(after_resolve_all.attached.is_empty());
    assert!(after_resolve_all.changed_notes.is_empty());

    // Unrelated stream still has its unresolved note untouched.
    let other_notes = store
        .load_notes_for_ledger(&["repoA#feat/other".to_string()], &next_ledger)
        .expect("load unrelated stream notes");
    assert_eq!(other_notes.attached.len(), 1);

    store.delete_note(&note_1.id).expect("delete note 1");
    assert!(store.delete_note(&note_1.id).is_err());
}

#[test]
fn notes_are_isolated_per_session_and_clone_with_origin_lineage() {
    let dir = TempDir::new().expect("tempdir");
    let store = StateStore::open(&dir.path().join("state.db")).expect("open store");
    let shared_stream = "repoA#main";
    let ledger = sample_ledger(shared_stream, vec![("hash_a", "src/a.rs", "@@ -1 +1 @@", vec!["+a"])]);
    let draft = |body: &str, hash: Option<&str>| ReviewNoteDraft {
        chapter_id: None,
        hunk_id: None,
        content_hash: hash.map(str::to_string),
        repo_id: Some("repoA".to_string()),
        file_path: Some("src/a.rs".to_string()),
        line_start: Some(1),
        line_end: Some(1),
        body: body.to_string(),
        severity: None,
    };

    let n_a = store
        .create_note("review-a", shared_stream, &draft("note in A", Some("hash_a")))
        .expect("note a");
    let _n_a_stale = store
        .create_note("review-a", shared_stream, &draft("stale in A", Some("hash_missing")))
        .expect("stale note a");
    let n_b = store
        .create_note("review-b", shared_stream, &draft("note in B", None))
        .expect("note b");

    let loaded_a = store
        .load_notes_for_session("review-a", &ledger)
        .expect("load A");
    assert_eq!(loaded_a.attached.len(), 1);
    assert_eq!(loaded_a.attached[0].id, n_a.id);
    assert_eq!(loaded_a.changed_notes.len(), 1);

    let loaded_b = store
        .load_notes_for_session("review-b", &ledger)
        .expect("load B");
    assert_eq!(loaded_b.attached.len(), 1);
    assert_eq!(loaded_b.attached[0].id, n_b.id);
    assert!(loaded_b.changed_notes.is_empty());

    // Resolve-all only affects review-a.
    assert_eq!(store.resolve_all_notes_for_session("review-a").expect("resolve A"), 2);
    assert_eq!(store.load_notes_for_session("review-b", &ledger).expect("load B").attached.len(), 1);

    // Clone notes from review-b into a forked child session (idempotent on second call).
    assert_eq!(store.clone_notes_to_session("review-b", "review-b-fork").expect("clone"), 1);
    assert_eq!(store.clone_notes_to_session("review-b", "review-b-fork").expect("re-clone"), 0);
    let fork_notes = store
        .load_notes_for_session("review-b-fork", &ledger)
        .expect("load fork")
        .attached;
    assert_eq!(fork_notes.len(), 1);
    assert_ne!(fork_notes[0].id, n_b.id);
    assert_eq!(fork_notes[0].origin_note_id.as_deref(), Some(n_b.id.as_str()));

    // Mutating the cloned note leaves the parent review untouched.
    store
        .update_note(&fork_notes[0].id, Some("updated in fork"), Some(true))
        .expect("update fork note");
    let parent_note = store.get_note(&n_b.id).expect("get parent").expect("parent exists");
    assert_eq!(parent_note.body, "note in B");
    assert!(!parent_note.resolved);
}

#[test]
fn hunk_reviews_are_isolated_per_session_clone_and_reset() {
    let dir = TempDir::new().expect("tempdir");
    let store = StateStore::open(&dir.path().join("state.db")).expect("open store");
    let hashes = vec!["h1".to_string(), "h2".to_string()];

    store
        .set_hunk_reviewed_for_session("session-a", "h1", "repoA", "src/a.rs", true)
        .expect("mark h1 in session-a");
    store
        .bulk_set_reviewed_for_session(
            "session-a",
            &[("h2", "repoA", "src/b.rs")],
            true,
        )
        .expect("bulk mark h2 in session-a");

    // Session B must not see Session A's reviewed hunks.
    assert_eq!(
        store
            .load_reviewed_hashes_for_session("session-a", &hashes)
            .expect("load session-a"),
        HashSet::from(["h1".to_string(), "h2".to_string()])
    );
    assert!(
        store
            .load_reviewed_hashes_for_session("session-b", &hashes)
            .expect("load session-b")
            .is_empty()
    );

    // Clone copies reviewed hashes into fork; unmarking in fork does not affect session-a.
    assert_eq!(
        store
            .clone_reviewed_to_session("session-a", "session-a-fork")
            .expect("clone reviewed"),
        2
    );
    store
        .set_hunk_reviewed_for_session("session-a-fork", "h1", "repoA", "src/a.rs", false)
        .expect("unmark in fork");
    assert_eq!(
        store
            .load_reviewed_hashes_for_session("session-a", &hashes)
            .expect("reload session-a"),
        HashSet::from(["h1".to_string(), "h2".to_string()])
    );
    assert_eq!(
        store
            .load_reviewed_hashes_for_session("session-a-fork", &hashes)
            .expect("reload fork"),
        HashSet::from(["h2".to_string()])
    );

    // Reset clears only session-a.
    assert_eq!(
        store
            .reset_reviewed_for_session("session-a")
            .expect("reset session-a"),
        2
    );
    assert!(
        store
            .load_reviewed_hashes_for_session("session-a", &hashes)
            .expect("reload session-a after reset")
            .is_empty()
    );
    assert_eq!(
        store
            .load_reviewed_hashes_for_session("session-a-fork", &hashes)
            .expect("fork unaffected by reset"),
        HashSet::from(["h2".to_string()])
    );
}

#[test]
fn migrates_legacy_hunk_reviews_table_without_leaking_to_named_sessions() {
    let dir = TempDir::new().expect("tempdir");
    let db_path = dir.path().join("legacy.db");
    {
        let conn = Connection::open(&db_path).expect("open legacy db");
        conn.execute_batch(
            "CREATE TABLE hunk_reviews (
                 content_hash TEXT PRIMARY KEY,
                 repo_id TEXT,
                 file_path TEXT,
                 reviewed INTEGER NOT NULL,
                 updated_at INTEGER
             );
             INSERT INTO hunk_reviews (content_hash, repo_id, file_path, reviewed, updated_at)
             VALUES ('legacy_hash', 'repoA', 'src/lib.rs', 1, 100);",
        )
        .expect("seed legacy table");
    }

    let store = StateStore::open(&db_path).expect("migrate legacy db");
    let hashes = vec!["legacy_hash".to_string()];

    // Legacy rows live under '' and do not leak into named review sessions.
    assert!(
        store
            .load_reviewed_hashes_for_session("new-review", &hashes)
            .expect("named session")
            .is_empty()
    );
    assert_eq!(
        store
            .load_reviewed_hashes(&hashes)
            .expect("legacy unscoped"),
        HashSet::from(["legacy_hash".to_string()])
    );
}

#[test]
fn build_agent_fix_prompt_formats_context_and_specs_cleanly() {
    let ledger = sample_ledger(
        "repoA#feat/one",
        vec![(
            "hash_1",
            "src/grader.rs",
            "@@ -10,2 +40,3 @@ fn score",
            vec![
                " fn score(val: f64) -> f64 {",
                "+    val.clamp(0.0, 1.0)",
                " }",
            ],
        )],
    );

    let notes = vec![
        ReviewNote {
            id: "note-open".to_string(),
            session_id: "sess-1".to_string(),
            repo_stream_key: "repoA#feat/one".to_string(),
            origin_note_id: None,
            chapter_id: Some("ch-1".to_string()),
            hunk_id: Some("repoA:file0:0".to_string()),
            content_hash: Some("hash_1".to_string()),
            repo_id: Some("repoA".to_string()),
            file_path: Some("src/grader.rs".to_string()),
            line_start: Some(40),
            line_end: Some(43),
            body: "Return an explicit error when NaN is passed instead of clamping silently."
                .to_string(),
            severity: Some("must-fix".to_string()),
            resolved: false,
            created_at: 1_700_000_000,
        },
        ReviewNote {
            id: "note-resolved".to_string(),
            session_id: "sess-1".to_string(),
            repo_stream_key: "repoA#feat/one".to_string(),
            origin_note_id: None,
            chapter_id: Some("ch-1".to_string()),
            hunk_id: None,
            content_hash: Some("hash_1".to_string()),
            repo_id: Some("repoA".to_string()),
            file_path: Some("src/grader.rs".to_string()),
            line_start: Some(40),
            line_end: Some(40),
            body: "ALREADY_RESOLVED_SHOULD_NOT_APPEAR".to_string(),
            severity: None,
            resolved: true,
            created_at: 1_700_000_001,
        },
    ];

    let prompt =
        build_agent_fix_prompt(&notes, &ledger, &["specs/M2-testing-engine.md".to_string()]);

    assert!(
        prompt.contains("/workspace/repoA"),
        "missing repo path: {prompt}"
    );
    assert!(
        prompt.contains("src/grader.rs"),
        "missing file path: {prompt}"
    );
    assert!(
        prompt.contains("40") && prompt.contains("43"),
        "missing line range: {prompt}"
    );
    assert!(
        prompt.contains("@@ -10,2 +40,3 @@ fn score")
            && prompt.contains("+    val.clamp(0.0, 1.0)"),
        "missing hunk snippet: {prompt}"
    );
    assert!(
        prompt
            .contains("Return an explicit error when NaN is passed instead of clamping silently."),
        "missing note body: {prompt}"
    );
    assert!(
        prompt.contains("specs/M2-testing-engine.md"),
        "missing spec reference: {prompt}"
    );
    assert!(
        !prompt.contains("ALREADY_RESOLVED_SHOULD_NOT_APPEAR"),
        "resolved note should be excluded from agent fix prompt"
    );
}

#[test]
fn build_review_markdown_renders_plan_notes_and_coverage() {
    let ledger = sample_ledger(
        "repoA#feat/one",
        vec![(
            "hash_1",
            "src/grader.rs",
            "@@ -10,2 +40,3 @@ fn score",
            vec!["+    val.clamp(0.0, 1.0)"],
        )],
    );
    let plan = sample_plan();
    let notes = vec![ReviewNote {
        id: "note-1".to_string(),
        session_id: "sess-1".to_string(),
        repo_stream_key: "repoA#feat/one".to_string(),
        origin_note_id: None,
        chapter_id: Some("ch-1".to_string()),
        hunk_id: Some("repoA:file0:0".to_string()),
        content_hash: Some("hash_1".to_string()),
        repo_id: Some("repoA".to_string()),
        file_path: Some("src/grader.rs".to_string()),
        line_start: Some(40),
        line_end: Some(41),
        body: "Verify NaN handling.".to_string(),
        severity: Some("warn".to_string()),
        resolved: false,
        created_at: 1_700_000_000,
    }];

    let md = build_review_markdown(&plan, &notes, &ledger);
    assert!(md.contains("Core Grading Logic"));
    assert!(md.contains("1/1"));
    assert!(md.contains("M2: Bounded score"));
    assert!(md.contains("Clamp after normalization"));
    assert!(md.contains("Verify NaN handling."));
}

#[test]
fn analysis_cache_and_explain_cache_round_trip() {
    let dir = TempDir::new().expect("tempdir");
    let store = StateStore::open(&dir.path().join("state.db")).expect("open store");

    assert_eq!(
        store
            .get_cached_analysis("missing-key")
            .expect("query missing analysis"),
        None
    );

    let plan = sample_plan();
    let metrics = r#"{"duration_ms":142,"tokens":1200}"#;
    store
        .put_cached_analysis(
            "analysis-k1",
            "digest-ai",
            "claude",
            "sonnet",
            &plan,
            Some(metrics),
        )
        .expect("put cached analysis");

    let cached_analysis = store
        .get_cached_analysis("analysis-k1")
        .expect("get cached analysis")
        .expect("analysis cache hit");
    assert_eq!(cached_analysis.0, plan);
    assert_eq!(cached_analysis.1.as_deref(), Some(metrics));

    assert_eq!(
        store
            .get_cached_explain("missing-explain")
            .expect("query missing explain"),
        None
    );

    let payload = ExplainPayload {
        format: ExplainMode::Diagram,
        markdown: Some("Explains score clamping flow.".to_string()),
        mermaid: Some("flowchart LR\n  A[Score] --> B[Clamp]".to_string()),
        sanitized_html: None,
        widget_url: None,
        cached: false,
    };
    store
        .put_cached_explain("explain-k1", &payload)
        .expect("put cached explain");

    let cached_explain = store
        .get_cached_explain("explain-k1")
        .expect("get cached explain")
        .expect("explain cache hit");
    assert_eq!(cached_explain, payload);
}

fn note_on(hunk_id: Option<&str>, content_hash: Option<&str>, body: &str) -> ReviewNote {
    ReviewNote {
        id: format!("note-{body}"),
        session_id: "sess-1".to_string(),
        repo_stream_key: "repoA#feat/one".to_string(),
        origin_note_id: None,
        chapter_id: None,
        hunk_id: hunk_id.map(str::to_string),
        content_hash: content_hash.map(str::to_string),
        repo_id: Some("repoA".to_string()),
        file_path: Some("src/old.rs".to_string()),
        line_start: None,
        line_end: None,
        body: body.to_string(),
        severity: None,
        resolved: false,
        created_at: 1_700_000_000,
    }
}

#[test]
fn agent_fix_prompt_fence_outgrows_backtick_runs_in_the_hunk() {
    let ledger = sample_ledger(
        "repoA#feat/one",
        vec![(
            "hash_md",
            "docs/guide.md",
            "@@ -1,2 +1,5 @@",
            vec!["+```rust", "+let x = 1;", "+```", "+````nested````"],
        )],
    );
    let prompt = build_agent_fix_prompt(&[note_on(None, Some("hash_md"), "FIX_DOC")], &ledger, &[]);

    let fence = "`".repeat(5);
    let open = format!("\n{fence}diff\n");
    let start = prompt.find(&open).expect("5-backtick opening fence") + open.len();
    let body_len = prompt[start..]
        .find(&format!("\n{fence}\n"))
        .expect("matching closing fence");
    let body = &prompt[start..start + body_len];
    assert_eq!(
        body,
        "@@ -1,2 +1,5 @@\n+```rust\n+let x = 1;\n+```\n+````nested````"
    );
    assert!(prompt.ends_with(&format!("{fence}\n")));

    // Plain hunks keep the ordinary three-backtick fence.
    let plain = sample_ledger("k", vec![("h", "a.rs", "@@ -1 +1 @@", vec!["+x"])]);
    let prompt = build_agent_fix_prompt(&[note_on(None, Some("h"), "P")], &plain, &[]);
    assert!(prompt.contains("\n```diff\n@@ -1 +1 @@\n+x\n```\n"));
}

#[test]
fn note_with_stale_content_hash_never_borrows_the_hunk_at_its_old_position() {
    let ledger = sample_ledger(
        "repoA#feat/one",
        vec![(
            "hash_now",
            "src/unrelated.rs",
            "@@ -10,2 +40,1 @@",
            vec!["+UNRELATED_DIFF_LINE"],
        )],
    );
    // `repoA:file0:0` now names a different hunk than the one the stale note was written on.
    let stale = note_on(Some("repoA:file0:0"), Some("hash_gone"), "STALE_NOTE");
    let positional = note_on(Some("repoA:file0:0"), None, "POSITIONAL_NOTE");

    let prompt = build_agent_fix_prompt(std::slice::from_ref(&stale), &ledger, &[]);
    assert!(prompt.contains("STALE_NOTE"));
    assert!(prompt.contains("Changed since last run"));
    assert!(!prompt.contains("UNRELATED_DIFF_LINE"), "{prompt}");
    assert!(prompt.contains("`src/old.rs` (file-level)"), "{prompt}");

    let prompt = build_agent_fix_prompt(std::slice::from_ref(&positional), &ledger, &[]);
    assert!(
        prompt.contains("UNRELATED_DIFF_LINE"),
        "no hash: hunk_id still resolves"
    );

    let markdown = build_review_markdown(&sample_plan(), &[stale, positional], &ledger);
    assert!(
        markdown.contains("`src/old.rs` (file-level): STALE_NOTE"),
        "{markdown}"
    );
    assert!(
        markdown.contains("`src/old.rs` (L40): POSITIONAL_NOTE"),
        "{markdown}"
    );
}

#[test]
fn review_selection_round_trips_and_is_updated_in_place() {
    let dir = TempDir::new().expect("tempdir");
    let db_path = dir.path().join("state.db");
    let store = StateStore::open(&db_path).expect("open store");

    store
        .save_review_selection("rv-1", "a", r#"{"x":1}"#)
        .expect("first save");
    store
        .save_review_selection("rv-1", "b", r#"{"x":2}"#)
        .expect("second save");

    assert_eq!(
        store.load_review_selection("rv-1").expect("load"),
        Some(r#"{"x":2}"#.to_string())
    );
    let conn = Connection::open(&db_path).expect("raw sqlite connection");
    let (rows, title): (i64, String) = conn
        .query_row(
            "SELECT COUNT(*), MAX(title) FROM review_sessions WHERE id = 'rv-1'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("count rows");
    assert_eq!(rows, 1);
    assert_eq!(title, "b");
}

#[test]
fn review_selection_is_none_for_unknown_id_and_for_legacy_rows() {
    let dir = TempDir::new().expect("tempdir");
    let store = StateStore::open(&dir.path().join("state.db")).expect("open store");

    assert_eq!(store.load_review_selection("nope").expect("load"), None);
    store
        .upsert_session("legacy", "key", "[]", "[]")
        .expect("upsert legacy session");
    assert_eq!(store.load_review_selection("legacy").expect("load"), None);
}

#[test]
fn selection_columns_are_added_to_a_database_created_before_them() {
    let dir = TempDir::new().expect("tempdir");
    let db_path = dir.path().join("state.db");
    {
        let conn = Connection::open(&db_path).expect("raw sqlite connection");
        conn.execute_batch(
            "CREATE TABLE review_sessions (
                 id TEXT PRIMARY KEY,
                 session_key TEXT NOT NULL,
                 targets_json TEXT,
                 spec_hashes_json TEXT,
                 last_opened_at INTEGER
             );",
        )
        .expect("create legacy table");
    }

    let store = StateStore::open(&db_path).expect("open legacy store");
    store
        .save_review_selection("rv-old", "title", r#"{"x":1}"#)
        .expect("save into upgraded table");
    assert_eq!(
        store.load_review_selection("rv-old").expect("load"),
        Some(r#"{"x":1}"#.to_string())
    );
}

#[test]
fn get_note_returns_the_note_or_none() {
    let dir = TempDir::new().expect("tempdir");
    let store = StateStore::open(&dir.path().join("state.db")).expect("open store");
    let created = store
        .create_note(
            "sess-1",
            "repoA#feat/one",
            &ReviewNoteDraft {
                chapter_id: Some("ch-1".to_string()),
                hunk_id: Some("repoA:file0:0".to_string()),
                content_hash: Some("hash_1".to_string()),
                repo_id: Some("repoA".to_string()),
                file_path: Some("src/grader.rs".to_string()),
                line_start: Some(4),
                line_end: Some(6),
                body: "Check this.".to_string(),
                severity: Some("major".to_string()),
            },
        )
        .expect("create note");

    let found = store
        .get_note(&created.id)
        .expect("get note")
        .expect("note exists");
    assert_eq!(found, created);
    assert_eq!(found.repo_stream_key, "repoA#feat/one");
    assert_eq!(store.get_note("missing").expect("get missing"), None);

    let bare = store
        .create_note(
            "sess-1",
            "repoA#feat/one",
            &ReviewNoteDraft {
                chapter_id: None,
                hunk_id: None,
                content_hash: None,
                repo_id: None,
                file_path: None,
                line_start: None,
                line_end: None,
                body: "General remark.".to_string(),
                severity: None,
            },
        )
        .expect("create bare note");
    let found_bare = store
        .get_note(&bare.id)
        .expect("get bare note")
        .expect("bare note exists");
    assert_eq!(found_bare, bare);
}

fn group_repos(store: &StateStore, id: &str) -> Vec<String> {
    let group = store
        .list_groups()
        .expect("list groups")
        .into_iter()
        .find(|g| g.id == id)
        .expect("group exists");
    serde_json::from_str(&group.repos_json).expect("repos json")
}

#[test]
fn remembered_repos_are_listed_in_order_added_and_forgotten_once() {
    let dir = TempDir::new().expect("tempdir");
    let store = StateStore::open(&dir.path().join("state.db")).expect("open store");

    store.remember_repo("/a").expect("remember a");
    store.remember_repo("/b").expect("remember b");
    store.remember_repo("/a").expect("remember a again");
    // Sorts before both alphabetically but was added last.
    store.remember_repo("/0").expect("remember 0");
    assert_eq!(
        store.list_remembered_repos().expect("list"),
        vec!["/a".to_string(), "/b".to_string(), "/0".to_string()]
    );

    assert!(store.forget_repo("/a").expect("forget a"));
    assert!(!store.forget_repo("/a").expect("forget a again"));
    assert_eq!(
        store.list_remembered_repos().expect("list"),
        vec!["/b".to_string(), "/0".to_string()]
    );
}

#[test]
fn forgetting_a_repo_removes_it_from_every_group() {
    let dir = TempDir::new().expect("tempdir");
    let store = StateStore::open(&dir.path().join("state.db")).expect("open store");
    store.remember_repo("/a").expect("remember a");
    store
        .create_group("g1", "One", r#"["/a","/b"]"#)
        .expect("create g1");
    store
        .create_group("g2", "Two", r#"["/a"]"#)
        .expect("create g2");
    store
        .create_group("g3", "Three", r#"["/b"]"#)
        .expect("create g3");

    store.forget_repo("/a").expect("forget a");

    assert_eq!(group_repos(&store, "g1"), vec!["/b".to_string()]);
    assert_eq!(group_repos(&store, "g2"), Vec::<String>::new());
    assert_eq!(group_repos(&store, "g3"), vec!["/b".to_string()]);
}

#[test]
fn groups_create_update_list_and_delete() {
    let dir = TempDir::new().expect("tempdir");
    let store = StateStore::open(&dir.path().join("state.db")).expect("open store");
    store
        .create_group("g-z", "zeta", r#"["/z"]"#)
        .expect("create zeta");
    store
        .create_group("g-a", "alpha", r#"["/a"]"#)
        .expect("create alpha");

    assert!(
        store
            .update_group("g-z", "Beta", r#"["/b","/c"]"#)
            .expect("update existing")
    );
    assert!(
        !store
            .update_group("missing", "x", "[]")
            .expect("update missing")
    );
    store
        .set_group_last_options("g-a", r#"{"strategy":"none"}"#)
        .expect("set options");

    assert_eq!(
        store.list_groups().expect("list"),
        vec![
            GroupRow {
                id: "g-a".to_string(),
                name: "alpha".to_string(),
                repos_json: r#"["/a"]"#.to_string(),
                last_options_json: Some(r#"{"strategy":"none"}"#.to_string()),
            },
            GroupRow {
                id: "g-z".to_string(),
                name: "Beta".to_string(),
                repos_json: r#"["/b","/c"]"#.to_string(),
                last_options_json: None,
            },
        ]
    );

    assert!(store.delete_group("g-a").expect("delete"));
    assert!(!store.delete_group("g-a").expect("delete again"));
    let left: Vec<String> = store
        .list_groups()
        .expect("list")
        .into_iter()
        .map(|g| g.id)
        .collect();
    assert_eq!(left, vec!["g-z".to_string()]);
}

#[test]
fn settings_round_trip_and_overwrite() {
    let dir = TempDir::new().expect("tempdir");
    let store = StateStore::open(&dir.path().join("state.db")).expect("open store");

    assert_eq!(store.get_setting("x").expect("get"), None);
    store.set_setting("x", "1").expect("set 1");
    assert_eq!(store.get_setting("x").expect("get"), Some("1".to_string()));
    store.set_setting("x", "2").expect("set 2");
    assert_eq!(store.get_setting("x").expect("get"), Some("2".to_string()));
    assert_eq!(store.get_setting("y").expect("get other"), None);
}

#[test]
fn recent_reviews_list_only_rows_with_a_selection_newest_first_with_progress() {
    let dir = TempDir::new().expect("tempdir");
    let db_path = dir.path().join("state.db");
    let store = StateStore::open(&db_path).expect("open store");
    store
        .upsert_session("legacy", "key", "[]", "[]")
        .expect("legacy row");
    store
        .save_review_selection("rv-old", "Old", r#"{"o":1}"#)
        .expect("save old");
    store
        .save_review_selection("rv-new", "New", r#"{"n":1}"#)
        .expect("save new");
    {
        let conn = Connection::open(&db_path).expect("raw sqlite connection");
        conn.execute_batch(
            "UPDATE review_sessions SET last_opened_at = 100 WHERE id = 'rv-old';
             UPDATE review_sessions SET last_opened_at = 200 WHERE id = 'rv-new';
             UPDATE review_sessions SET last_opened_at = 300 WHERE id = 'legacy';",
        )
        .expect("set timestamps");
    }
    store
        .save_review_progress("rv-old", 3, 10, 2)
        .expect("save progress");

    let rows = store.list_recent_reviews(10).expect("list recent");
    assert_eq!(
        rows,
        vec![
            RecentReviewRow {
                id: "rv-new".to_string(),
                title: Some("New".to_string()),
                selection_json: r#"{"n":1}"#.to_string(),
                last_opened_at: Some(200),
                progress_reviewed: None,
                progress_total: None,
                open_notes: None,
            },
            RecentReviewRow {
                id: "rv-old".to_string(),
                title: Some("Old".to_string()),
                selection_json: r#"{"o":1}"#.to_string(),
                last_opened_at: Some(100),
                progress_reviewed: Some(3),
                progress_total: Some(10),
                open_notes: Some(2),
            },
        ]
    );

    let limited: Vec<String> = store
        .list_recent_reviews(1)
        .expect("list limited")
        .into_iter()
        .map(|r| r.id)
        .collect();
    assert_eq!(limited, vec!["rv-new".to_string()]);
}

#[test]
fn search_recent_reviews_and_verification_links_use_structured_fields_and_index() {
    let dir = TempDir::new().expect("tempdir");
    let db_path = dir.path().join("state.db");
    let store = StateStore::open(&db_path).expect("open store");

    let parent_json = serde_json::to_string(&hunkweave_core::selection::ReviewSelection {
        repos: vec![hunkweave_core::git::RepoInput {
            repo_id: "app".to_string(),
            root: std::path::PathBuf::from("/tmp/app"),
            scope: hunkweave_core::git::DiffScope::WorkingTree { staged_only: false },
            branch_hint: None,
            is_readonly_cache: false,
            pr_url: None,
            exclude_untracked: false,
        }],
        strategy: "none".to_string(),
        context_items: vec![hunkweave_core::selection::ReviewContextItem {
            name: "Spec notes".to_string(),
            content: "remember auth".to_string(),
        }],
        ..Default::default()
    })
    .expect("serialize parent");
    let child_json = serde_json::to_string(&hunkweave_core::selection::ReviewSelection {
        strategy: "none".to_string(),
        verification_parent_id: Some("rv-parent".to_string()),
        ..Default::default()
    })
    .expect("serialize child");

    store
        .save_review_selection("rv-parent", "Default Title", &parent_json)
        .expect("save parent");
    assert!(store
        .rename_recent_review("rv-parent", "Custom Title")
        .expect("rename"));

    store
        .save_review_selection("rv-child-z", "Verify 1", &child_json)
        .expect("save child z");
    store
        .save_review_selection("rv-child-a", "Verify 2", &child_json)
        .expect("save child a");
    {
        let conn = Connection::open(&db_path).expect("raw sqlite connection");
        conn.execute_batch(
            "UPDATE review_sessions SET last_opened_at = 100 WHERE id = 'rv-child-z';
             UPDATE review_sessions SET last_opened_at = 200 WHERE id = 'rv-child-a';",
        )
        .expect("set timestamps");
    }

    let (parent, children) = store
        .load_verification_links("rv-parent", None)
        .expect("load parent links");
    assert!(parent.is_none());
    let child_ids: Vec<_> = children.iter().map(|c| c.id.as_str()).collect();
    // Chronological order, not alphabetical by id.
    assert_eq!(child_ids, vec!["rv-child-z", "rv-child-a"]);

    let (child_parent, _) = store
        .load_verification_links("rv-child-z", Some("rv-parent"))
        .expect("load child links");
    assert_eq!(child_parent.expect("parent").title.as_deref(), Some("Custom Title"));

    // Raw JSON keys like "repos" or ":" must not match search.
    assert!(
        store
            .search_recent_reviews("repos", 10)
            .expect("search repos")
            .is_empty()
    );
    assert!(
        store
            .search_recent_reviews(":", 10)
            .expect("search colon")
            .is_empty()
    );
    // Structured metadata (context item name & custom title) still matches.
    let by_context = store
        .search_recent_reviews("Spec notes", 10)
        .expect("search context");
    assert_eq!(
        by_context.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
        vec!["rv-parent"]
    );
    let limited_none = store
        .search_recent_reviews("none", 1)
        .expect("search limited");
    assert_eq!(limited_none.len(), 1);
}

#[test]
fn new_columns_are_added_to_an_older_database() {
    let dir = TempDir::new().expect("tempdir");
    let db_path = dir.path().join("state.db");
    {
        let conn = Connection::open(&db_path).expect("raw sqlite connection");
        conn.execute_batch(
            "CREATE TABLE review_sessions (
                 id TEXT PRIMARY KEY,
                 session_key TEXT NOT NULL,
                 targets_json TEXT,
                 spec_hashes_json TEXT,
                 last_opened_at INTEGER,
                 selection_json TEXT,
                 title TEXT
             );
             INSERT INTO review_sessions (id, session_key, selection_json, title, last_opened_at)
             VALUES ('rv-p1', 'rv-p1', '{\"x\":1}', 'Plan one', 50);",
        )
        .expect("create plan-1 table");
    }

    let store = StateStore::open(&db_path).expect("open older store");
    store
        .save_review_progress("rv-p1", 1, 4, 0)
        .expect("save progress into upgraded table");
    let row = store
        .list_recent_reviews(5)
        .expect("list recent")
        .into_iter()
        .next()
        .expect("row");
    assert_eq!(
        (row.progress_reviewed, row.progress_total, row.open_notes),
        (Some(1), Some(4), Some(0))
    );
}

#[test]
fn prune_caches_removes_expired_and_excess_rows() {
    let dir = TempDir::new().expect("tempdir");
    let db_path = dir.path().join("state.db");
    let store = StateStore::open(&db_path).expect("open store");
    {
        let conn = Connection::open(&db_path).expect("raw sqlite");
        let old_ts = 1_000i64;
        conn.execute(
            "INSERT INTO analysis_cache (cache_key, strategy, provider, model, plan_json, created_at)
             VALUES ('stale', 'digest', 'p', 'm', '{}', ?1)",
            rusqlite::params![old_ts],
        )
        .unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;
        let tx = conn.unchecked_transaction().unwrap();
        for i in 0..520 {
            tx.execute(
                "INSERT INTO analysis_cache (cache_key, strategy, provider, model, plan_json, created_at)
                 VALUES (?1, 'digest', 'p', 'm', '{}', ?2)",
                rusqlite::params![format!("k-{i:04}"), now - (520 - i)],
            )
            .unwrap();
        }
        tx.execute(
            "INSERT INTO explain_cache (cache_key, format, payload_json, created_at)
             VALUES ('stale-explain', 'plain', '{}', ?1)",
            rusqlite::params![old_ts],
        )
        .unwrap();
        tx.commit().unwrap();
    }

    store.prune_caches().expect("prune caches");
    let conn = Connection::open(&db_path).expect("raw sqlite");
    let analysis_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM analysis_cache", [], |r| r.get(0))
        .unwrap();
    assert_eq!(analysis_count, 500);
    let has_stale_analysis: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM analysis_cache WHERE cache_key = 'stale'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(has_stale_analysis, 0);
    let explain_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM explain_cache", [], |r| r.get(0))
        .unwrap();
    assert_eq!(explain_count, 0);
}
