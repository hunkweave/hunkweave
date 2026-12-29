use std::fs;
use std::path::Path;

use hunkweave_core::config::{Config, IgnoreMatcher};
use hunkweave_core::types::{
    BulkSummary, Chapter, ChapterEdge, ChapterKind, ContentHash, CoverageStats, DecisionCard,
    EdgeKind, ExplainMode, ExplainPayload, FileEntry, FileRole, FileStatus, HunkEntry, HunkId,
    HunkLedger, NoiseClass, RepoId, RepoInfo, ReviewNote, ReviewNoteDraft, ReviewPlan, RiskLevel,
    SpecTraceItem,
};
use serde_json::Value;
use tempfile::TempDir;

#[test]
fn config_default_has_expected_values() {
    let cfg = Config::default();
    assert_eq!(cfg.editor_uri_template, "vscode://file/{abs_path}:{line}");
    assert_eq!(cfg.claude_bin, "claude");
    assert_eq!(cfg.codex_bin, "codex");
    assert_eq!(cfg.agy_bin, "agy");
    assert_eq!(cfg.copilot_bin, "copilot");
    assert_eq!(cfg.cli_timeout_secs, 300);
    assert_eq!(cfg.bulk_line_threshold, 1500);
    assert_eq!(cfg.default_strategy, "digest-ai");
    assert_eq!(cfg.default_provider, "auto");
    assert!(cfg.custom_sensitive_globs.is_empty());
}

#[test]
fn config_from_toml_str_overrides_expected_fields() {
    let raw = r#"
default_strategy = "ast-hybrid"
editor_uri_template = "cursor://file/{abs_path}:{line}"
custom_sensitive_globs = ["**/internal_keys/*.json", "*.vault"]
copilot_bin = "/opt/copilot"
"#;

    let cfg = Config::from_toml_str(raw).expect("valid TOML config should parse");
    assert_eq!(cfg.default_strategy, "ast-hybrid");
    assert_eq!(cfg.editor_uri_template, "cursor://file/{abs_path}:{line}");
    assert_eq!(cfg.copilot_bin, "/opt/copilot");
    assert_eq!(
        cfg.custom_sensitive_globs,
        vec!["**/internal_keys/*.json".to_string(), "*.vault".to_string()]
    );
    // Unspecified fields retain defaults
    assert_eq!(cfg.agy_bin, "agy");
    assert_eq!(cfg.cli_timeout_secs, 300);
    assert_eq!(cfg.bulk_line_threshold, 1500);
}

#[test]
fn config_load_or_default_reads_override_path_and_handles_missing_default() {
    let dir = TempDir::new().expect("tempdir");
    let cfg_path = dir.path().join("custom.toml");
    fs::write(
        &cfg_path,
        r#"
default_strategy = "none"
bulk_line_threshold = 2000
"#,
    )
    .expect("write config");

    let loaded = Config::load_or_default(Some(&cfg_path)).expect("load override config");
    assert_eq!(loaded.default_strategy, "none");
    assert_eq!(loaded.bulk_line_threshold, 2000);
    assert_eq!(
        loaded.editor_uri_template,
        "vscode://file/{abs_path}:{line}"
    );

    let missing_override = dir.path().join("does-not-exist.toml");
    assert!(Config::load_or_default(Some(&missing_override)).is_err());
}

#[test]
fn review_plan_round_trips_canonical_json_schema() {
    let plan = ReviewPlan {
        schema_version: 1,
        strategy: "digest-ai".to_string(),
        overview: "Adds deterministic core domain types.".to_string(),
        chapters: vec![Chapter {
            id: "ch-core-types".to_string(),
            order: 1,
            title: "Core Types".to_string(),
            risk: RiskLevel::High,
            kind: ChapterKind::Feature,
            summary: "Defines canonical types and config.".to_string(),
            key_decisions: vec![DecisionCard {
                title: "Use blake3 fingerprints".to_string(),
                rationale: "Fast deterministic hashing across runs.".to_string(),
                hunk_ids: vec!["repo:a1b2c3d4:0".to_string()],
            }],
            verification_questions: Vec::new(),
            drift_alerts: Vec::new(),
            hunk_ids: vec!["repo:a1b2c3d4:0".to_string()],
            spec_refs: vec!["M1: Core Types".to_string()],
        }],
        edges: vec![ChapterEdge {
            from_chapter: "ch-core-types".to_string(),
            to_chapter: "ch-config".to_string(),
            kind: EdgeKind::Static,
            label: "provides CoreError".to_string(),
        }],
        spec_traceability: vec![SpecTraceItem {
            requirement: "M1: Core Types".to_string(),
            status: "covered".to_string(),
            chapter_ids: vec!["ch-core-types".to_string()],
        }],
        orphan_hunk_ids: vec![],
        unassigned_hunk_ids: vec!["repo:a1b2c3d4:1".to_string()],
        coverage_stats: CoverageStats {
            total_handwritten_hunks: 2,
            assigned_handwritten_hunks: 1,
            folded_noise_files: 1,
        },
    };

    let json_str = serde_json::to_string(&plan).expect("serialize ReviewPlan");
    let raw_value: Value = serde_json::from_str(&json_str).expect("parse JSON value");
    let obj = raw_value
        .as_object()
        .expect("ReviewPlan must be JSON object");

    for key in [
        "schema_version",
        "strategy",
        "overview",
        "chapters",
        "edges",
        "spec_traceability",
        "orphan_hunk_ids",
        "unassigned_hunk_ids",
        "coverage_stats",
    ] {
        assert!(obj.contains_key(key), "missing canonical field {key}");
    }

    assert_eq!(raw_value["chapters"][0]["risk"], "high");
    assert_eq!(raw_value["chapters"][0]["kind"], "feature");
    assert_eq!(raw_value["edges"][0]["kind"], "static");

    let round_tripped: ReviewPlan =
        serde_json::from_str(&json_str).expect("deserialize ReviewPlan");
    assert_eq!(round_tripped, plan);
}

#[test]
fn hunk_ledger_fingerprint_and_handwritten_ids_work_deterministically() {
    let ledger = HunkLedger {
        repos: vec![RepoInfo {
            repo_id: RepoId("backend".to_string()),
            root: "/tmp/backend".to_string(),
            branch: Some("main".to_string()),
            range_label: "main..HEAD".to_string(),
            stream_key: "stream-1".to_string(),
            pr_url: None,
            is_readonly_cache: false,
        }],
        files: vec![
            FileEntry {
                repo_id: RepoId("backend".to_string()),
                rel_path: "src/lib.rs".to_string(),
                old_path: None,
                status: FileStatus::Modified,
                role: FileRole::Source,
                noise: NoiseClass::HandWritten,
                is_sensitive: false,
                is_binary: false,
                added_lines: 3,
                removed_lines: 1,
                head_line_count: None,
                bulk_summary: None,
                hunks: vec![HunkEntry {
                    id: HunkId("backend:12345678:0".to_string()),
                    content_hash: ContentHash("chash-0".to_string()),
                    repo_id: RepoId("backend".to_string()),
                    file_path: "src/lib.rs".to_string(),
                    old_start: 10,
                    old_count: 4,
                    new_start: 10,
                    new_count: 6,
                    header: "@@ -10,4 +10,6 @@ pub fn run".to_string(),
                    context_hint: Some("pub fn run".to_string()),
                    added_lines: 3,
                    removed_lines: 1,
                    is_bulk_placeholder: false,
                    lines: vec![
                        " fn run() {".to_string(),
                        "+    println!(\"ok\");".to_string(),
                    ],
                }],
            },
            FileEntry {
                repo_id: RepoId("backend".to_string()),
                rel_path: ".env.local".to_string(),
                old_path: None,
                status: FileStatus::Modified,
                role: FileRole::Config,
                noise: NoiseClass::HandWritten,
                is_sensitive: true,
                is_binary: false,
                added_lines: 1,
                removed_lines: 0,
                head_line_count: None,
                bulk_summary: None,
                hunks: vec![HunkEntry {
                    id: HunkId("backend:deadbeef:0".to_string()),
                    content_hash: ContentHash("chash-secret".to_string()),
                    repo_id: RepoId("backend".to_string()),
                    file_path: ".env.local".to_string(),
                    old_start: 1,
                    old_count: 0,
                    new_start: 1,
                    new_count: 1,
                    header: "@@ -0,0 +1,1 @@".to_string(),
                    context_hint: None,
                    added_lines: 1,
                    removed_lines: 0,
                    is_bulk_placeholder: false,
                    lines: vec!["+API_KEY=secret".to_string()],
                }],
            },
            FileEntry {
                repo_id: RepoId("backend".to_string()),
                rel_path: "migrations/001_seed.sql".to_string(),
                old_path: None,
                status: FileStatus::Added,
                role: FileRole::Migration,
                noise: NoiseClass::BulkData,
                is_sensitive: false,
                is_binary: false,
                added_lines: 5000,
                removed_lines: 0,
                head_line_count: None,
                bulk_summary: Some(BulkSummary {
                    added_lines: 5000,
                    removed_lines: 0,
                    is_binary: false,
                    detected_statements_or_keys: vec!["INSERT INTO words".to_string()],
                    head_preview: vec!["INSERT INTO words VALUES (1);".to_string()],
                    tail_preview: vec!["INSERT INTO words VALUES (5000);".to_string()],
                    summary_note: "Bulk SQL seed (5000 added lines)".to_string(),
                }),
                hunks: vec![HunkEntry {
                    id: HunkId("backend:cafebabe:bulk".to_string()),
                    content_hash: ContentHash("chash-bulk".to_string()),
                    repo_id: RepoId("backend".to_string()),
                    file_path: "migrations/001_seed.sql".to_string(),
                    old_start: 0,
                    old_count: 0,
                    new_start: 1,
                    new_count: 5000,
                    header: "@@ bulk @@".to_string(),
                    context_hint: None,
                    added_lines: 5000,
                    removed_lines: 0,
                    is_bulk_placeholder: true,
                    lines: vec![],
                }],
            },
        ],
    };

    assert_eq!(
        ledger.handwritten_hunk_ids(),
        vec!["backend:12345678:0".to_string()]
    );
    let fp1 = ledger.ledger_fingerprint();
    let fp2 = ledger.ledger_fingerprint();
    assert_eq!(fp1, fp2);
    assert_eq!(fp1.len(), 64);

    let mut modified_noise = ledger.clone();
    modified_noise.files[0].noise = NoiseClass::Generated;
    assert_ne!(modified_noise.ledger_fingerprint(), fp1);

    // Note & explain types serialize cleanly
    let draft = ReviewNoteDraft {
        chapter_id: Some("ch-core-types".to_string()),
        hunk_id: Some("backend:12345678:0".to_string()),
        content_hash: Some("chash-0".to_string()),
        repo_id: Some("backend".to_string()),
        file_path: Some("src/lib.rs".to_string()),
        line_start: Some(10),
        line_end: Some(12),
        body: "Check error handling".to_string(),
        severity: Some("warning".to_string()),
    };
    let note = ReviewNote {
        id: "note-1".to_string(),
        session_id: "sess-1".to_string(),
        repo_stream_key: "stream-1".to_string(),
        origin_note_id: None,
        chapter_id: draft.chapter_id.clone(),
        hunk_id: draft.hunk_id.clone(),
        content_hash: draft.content_hash.clone(),
        repo_id: draft.repo_id.clone(),
        file_path: draft.file_path.clone(),
        line_start: draft.line_start,
        line_end: draft.line_end,
        body: draft.body.clone(),
        severity: draft.severity.clone(),
        resolved: false,
        created_at: 1_700_000_000,
    };
    let payload = ExplainPayload {
        format: ExplainMode::InteractiveHtml,
        markdown: None,
        mermaid: None,
        sanitized_html: Some("<div>ok</div>".to_string()),
        widget_url: None,
        cached: false,
    };
    assert!(serde_json::to_string(&note).is_ok());
    let payload_val = serde_json::to_value(&payload).expect("serialize ExplainPayload");
    assert_eq!(payload_val["format"], "interactive_html");
}

#[test]
fn ignore_matcher_loads_hunkweaveignore_and_matches_generated_outputs() {
    let dir = TempDir::new().expect("tempdir");
    fs::write(
        dir.path().join(".hunkweaveignore"),
        r#"
# Generated API client and bundled outputs
src/lib/api/generated/**
*.generated.ts
dist/
!dist/keep.js
*.min.js
"#,
    )
    .expect("write .hunkweaveignore");

    let matcher = IgnoreMatcher::from_repo_root(dir.path()).expect("load .hunkweaveignore");
    assert!(matcher.is_ignored(Path::new("src/lib/api/generated/client.ts")));
    assert!(matcher.is_ignored(Path::new("src/types.generated.ts")));
    assert!(matcher.is_ignored(Path::new("dist/assets/index.js")));
    assert!(matcher.is_ignored(Path::new("./dist/assets/index.js")));
    assert!(!matcher.is_ignored(Path::new("dist/keep.js")));
    assert!(matcher.is_ignored(Path::new("public/vendor.min.js")));

    assert!(!matcher.is_ignored(Path::new("src/lib/grader/lcs.ts")));
    assert!(!matcher.is_ignored(Path::new("crates/hunkweave-core/src/lib.rs")));

    // Missing .hunkweaveignore should succeed and ignore nothing
    let empty_dir = TempDir::new().expect("empty tempdir");
    let empty_matcher =
        IgnoreMatcher::from_repo_root(empty_dir.path()).expect("missing .hunkweaveignore ok");
    assert!(!empty_matcher.is_ignored(Path::new("src/lib/api/generated/client.ts")));
}

#[test]
fn config_rejects_unsafe_editor_uri_schemes_and_accepts_editor_schemes() {
    for safe in [
        "vscode://file/{abs_path}:{line}",
        "cursor://file/{abs_path}:{line}",
        "ZED://file/{abs_path}:{line}",
    ] {
        let toml = format!("editor_uri_template = \"{safe}\"");
        assert!(
            Config::from_toml_str(&toml).is_ok(),
            "{safe} should succeed"
        );
    }

    for unsafe_tpl in [
        "javascript:alert(1)//{abs_path}:{line}",
        "data:text/html,<script>alert(1)</script>",
        "http://evil.example/{abs_path}",
        "file://{abs_path}",
        "",
    ] {
        let toml = format!("editor_uri_template = \"{unsafe_tpl}\"");
        assert!(
            Config::from_toml_str(&toml).is_err(),
            "{unsafe_tpl} should be rejected"
        );
    }
}
