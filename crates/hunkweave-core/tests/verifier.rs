use std::collections::HashSet;

use hunkweave_core::types::{
    BulkSummary, Chapter, ChapterEdge, ChapterKind, ContentHash, CoverageStats, DecisionCard,
    EdgeKind, FileEntry, FileRole, FileStatus, HunkEntry, HunkId, HunkLedger, NoiseClass, RepoId,
    RepoInfo, ReviewPlan, RiskLevel, SpecTraceItem,
};
use hunkweave_core::verifier::{VerificationReport, verify_and_repair_plan};

fn make_hunk(repo: &str, file_hash: &str, idx: usize, file_path: &str) -> HunkEntry {
    HunkEntry {
        id: HunkId::from(format!("{repo}:{file_hash}:{idx}")),
        content_hash: ContentHash::from(format!("hash-{file_hash}-{idx}")),
        repo_id: RepoId::from(repo),
        file_path: file_path.to_string(),
        old_start: idx * 10 + 1,
        old_count: 2,
        new_start: idx * 10 + 1,
        new_count: 3,
        header: format!("@@ -{},2 +{},3 @@", idx * 10 + 1, idx * 10 + 1),
        context_hint: None,
        added_lines: 3,
        removed_lines: 2,
        is_bulk_placeholder: false,
        lines: vec!["+added".to_string()],
    }
}

fn make_bulk_hunk(repo: &str, file_hash: &str, file_path: &str) -> HunkEntry {
    HunkEntry {
        id: HunkId::from(format!("{repo}:{file_hash}:bulk")),
        content_hash: ContentHash::from(format!("hash-{file_hash}-bulk")),
        repo_id: RepoId::from(repo),
        file_path: file_path.to_string(),
        old_start: 1,
        old_count: 100,
        new_start: 1,
        new_count: 200,
        header: "@@ bulk @@".to_string(),
        context_hint: None,
        added_lines: 200,
        removed_lines: 100,
        is_bulk_placeholder: true,
        lines: Vec::new(),
    }
}

fn make_feature_chapter(id: &str, order: usize, risk: RiskLevel, hunks: Vec<String>) -> Chapter {
    Chapter {
        id: id.to_string(),
        order,
        title: format!("Chapter {id}"),
        risk,
        kind: ChapterKind::Feature,
        summary: format!("Summary for {id}"),
        key_decisions: Vec::new(),
        verification_questions: Vec::new(),
        drift_alerts: Vec::new(),
        hunk_ids: hunks,
        spec_refs: Vec::new(),
    }
}

fn sample_ledger_with_14_hw_2_noise_1_sensitive() -> HunkLedger {
    let hw_hunks_a: Vec<HunkEntry> = (0..7)
        .map(|i| make_hunk("repo", "11111111", i, "src/a.rs"))
        .collect();
    let hw_hunks_b: Vec<HunkEntry> = (0..7)
        .map(|i| make_hunk("repo", "22222222", i, "src/b.rs"))
        .collect();

    let gen_hunk = make_hunk("repo", "33333333", 0, "src/generated.rs");
    let bulk_hunk = make_bulk_hunk("repo", "44444444", "Cargo.lock");
    let sens_hunk = make_hunk("repo", "55555555", 0, ".env.local");

    HunkLedger {
        repos: vec![RepoInfo {
            repo_id: RepoId::from("repo"),
            root: "/tmp/repo".to_string(),
            branch: Some("main".to_string()),
            range_label: "HEAD".to_string(),
            stream_key: "repo:main".to_string(),
            pr_url: None,
            is_readonly_cache: false,
        }],
        files: vec![
            FileEntry {
                repo_id: RepoId::from("repo"),
                rel_path: "src/a.rs".to_string(),
                old_path: None,
                status: FileStatus::Modified,
                role: FileRole::Source,
                noise: NoiseClass::HandWritten,
                is_sensitive: false,
                is_binary: false,
                added_lines: 21,
                removed_lines: 14,
                head_line_count: None,
                bulk_summary: None,
                hunks: hw_hunks_a,
            },
            FileEntry {
                repo_id: RepoId::from("repo"),
                rel_path: "src/b.rs".to_string(),
                old_path: None,
                status: FileStatus::Modified,
                role: FileRole::Source,
                noise: NoiseClass::HandWritten,
                is_sensitive: false,
                is_binary: false,
                added_lines: 21,
                removed_lines: 14,
                head_line_count: None,
                bulk_summary: None,
                hunks: hw_hunks_b,
            },
            FileEntry {
                repo_id: RepoId::from("repo"),
                rel_path: "src/generated.rs".to_string(),
                old_path: None,
                status: FileStatus::Modified,
                role: FileRole::Source,
                noise: NoiseClass::Generated,
                is_sensitive: false,
                is_binary: false,
                added_lines: 10,
                removed_lines: 2,
                head_line_count: None,
                bulk_summary: None,
                hunks: vec![gen_hunk],
            },
            FileEntry {
                repo_id: RepoId::from("repo"),
                rel_path: "Cargo.lock".to_string(),
                old_path: None,
                status: FileStatus::Modified,
                role: FileRole::Config,
                noise: NoiseClass::BulkData,
                is_sensitive: false,
                is_binary: false,
                added_lines: 200,
                removed_lines: 100,
                head_line_count: None,
                bulk_summary: Some(BulkSummary {
                    added_lines: 200,
                    removed_lines: 100,
                    is_binary: false,
                    detected_statements_or_keys: vec!["serde".to_string()],
                    head_preview: Vec::new(),
                    tail_preview: Vec::new(),
                    summary_note: "Lockfile diff".to_string(),
                }),
                hunks: vec![bulk_hunk],
            },
            FileEntry {
                repo_id: RepoId::from("repo"),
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
                hunks: vec![sens_hunk],
            },
        ],
    }
}

#[test]
fn test_verifier_enforces_100_percent_coverage_and_repairs_malformed_plan() {
    let ledger = sample_ledger_with_14_hw_2_noise_1_sensitive();
    let hw = ledger.handwritten_hunk_ids();
    assert_eq!(hw.len(), 14);
    let mech = ledger.mechanical_hunk_ids();
    assert_eq!(mech.len(), 2);
    let sens = ledger.sensitive_hunk_ids();
    assert_eq!(sens.len(), 1);

    // 12 core Feature chapters covering h1..=h12 (omitting h13, h14),
    // with duplicate h1 in ch-2 and 2 phantom HunkIds ("fake:0000:9", "fake:0000:10").
    let mut chapters = Vec::new();
    for i in 0..12 {
        let ch_id = format!("ch-{}", i + 1);
        let mut hunks = vec![hw[i].clone()];
        if i == 1 {
            // Duplicate placement of h1 across two chapters
            hunks.push(hw[0].clone());
            hunks.push("fake:0000:9".to_string());
        }
        if i == 3 {
            hunks.push("fake:0000:10".to_string());
        }
        chapters.push(make_feature_chapter(&ch_id, i + 1, RiskLevel::Low, hunks));
    }

    let raw_plan = ReviewPlan {
        schema_version: 1,
        strategy: "digest-ai".to_string(),
        overview: "Broken AI plan".to_string(),
        chapters,
        edges: vec![
            ChapterEdge {
                from_chapter: "ch-1".to_string(),
                to_chapter: "ch-2".to_string(),
                kind: EdgeKind::Static,
                label: "valid edge".to_string(),
            },
            ChapterEdge {
                from_chapter: "ch-1".to_string(),
                to_chapter: "ch-ghost".to_string(),
                kind: EdgeKind::Semantic,
                label: "ghost target".to_string(),
            },
            ChapterEdge {
                from_chapter: "ch-1".to_string(),
                to_chapter: "ch-1".to_string(),
                kind: EdgeKind::Static,
                label: "self loop".to_string(),
            },
        ],
        spec_traceability: vec![SpecTraceItem {
            requirement: "R1".to_string(),
            status: "covered".to_string(),
            chapter_ids: vec!["ch-1".to_string(), "ch-ghost".to_string()],
        }],
        orphan_hunk_ids: vec!["fake:0000:9".to_string()],
        unassigned_hunk_ids: Vec::new(),
        coverage_stats: CoverageStats::default(),
    };

    let (repaired, report) = verify_and_repair_plan(raw_plan, &ledger);

    assert_eq!(
        report,
        VerificationReport {
            dropped_phantom_hunks: 2,
            deduped_hunks: 1,
            rescued_unassigned_hunks: 2,
            dropped_invalid_edges: 2,
            merged_overflow_chapters: 2,
        }
    );

    let core_chapters: Vec<&Chapter> = repaired
        .chapters
        .iter()
        .filter(|c| c.kind == ChapterKind::Feature)
        .collect();
    assert!(core_chapters.len() <= 10);
    assert_eq!(core_chapters.len(), 10);

    // Unassigned Hunks chapter
    let unassigned_chapters: Vec<&Chapter> = repaired
        .chapters
        .iter()
        .filter(|c| c.kind == ChapterKind::Unassigned)
        .collect();
    assert_eq!(unassigned_chapters.len(), 1);
    assert_eq!(unassigned_chapters[0].title, "Unassigned Hunks");
    assert_eq!(
        unassigned_chapters[0].hunk_ids,
        vec![hw[12].clone(), hw[13].clone()]
    );
    assert_eq!(
        repaired.unassigned_hunk_ids,
        vec![hw[12].clone(), hw[13].clone()]
    );

    // Mechanical chapter
    let mech_chapters: Vec<&Chapter> = repaired
        .chapters
        .iter()
        .filter(|c| c.kind == ChapterKind::Mechanical)
        .collect();
    assert_eq!(mech_chapters.len(), 1);
    assert_eq!(mech_chapters[0].title, "Generated & Bulk Data");
    assert_eq!(mech_chapters[0].hunk_ids, mech);

    // Sensitive chapter
    let sens_chapters: Vec<&Chapter> = repaired
        .chapters
        .iter()
        .filter(|c| c.kind == ChapterKind::Sensitive)
        .collect();
    assert_eq!(sens_chapters.len(), 1);
    assert_eq!(sens_chapters[0].title, "Sensitive Files (Local Only)");
    assert_eq!(sens_chapters[0].hunk_ids, sens);

    // Exact 100% accounting, zero duplicates, zero phantoms
    let mut seen = HashSet::new();
    let mut core_hw_count = 0usize;
    for ch in &repaired.chapters {
        for hid in &ch.hunk_ids {
            assert!(
                seen.insert(hid.clone()),
                "duplicate hunk {hid} in chapter {}",
                ch.id
            );
            assert!(!hid.starts_with("fake:"), "phantom hunk survived: {hid}");
        }
        if ch.kind == ChapterKind::Feature {
            core_hw_count += ch.hunk_ids.len();
        }
    }
    assert_eq!(core_hw_count, 12);
    let expected_all: HashSet<String> = hw.into_iter().chain(mech).chain(sens).collect();
    assert_eq!(seen, expected_all);

    // Zero invalid or self-loop edges
    let chapter_ids: HashSet<&str> = repaired.chapters.iter().map(|c| c.id.as_str()).collect();
    assert_eq!(repaired.edges.len(), 1);
    for edge in &repaired.edges {
        assert!(chapter_ids.contains(edge.from_chapter.as_str()));
        assert!(chapter_ids.contains(edge.to_chapter.as_str()));
        assert_ne!(edge.from_chapter, edge.to_chapter);
    }

    // Spec traceability and orphan_hunk_ids cleaned
    assert_eq!(
        repaired.spec_traceability[0].chapter_ids,
        vec!["ch-1".to_string()]
    );
    assert!(repaired.orphan_hunk_ids.is_empty());

    // Sequential 1-based order
    for (idx, ch) in repaired.chapters.iter().enumerate() {
        assert_eq!(ch.order, idx + 1);
    }

    // Coverage stats
    assert_eq!(
        repaired.coverage_stats,
        CoverageStats {
            total_handwritten_hunks: 14,
            assigned_handwritten_hunks: 12,
            folded_noise_files: 2,
        }
    );
}

#[test]
fn test_verifier_strips_ai_non_core_chapters_and_misplaced_hunks() {
    let ledger = sample_ledger_with_14_hw_2_noise_1_sensitive();
    let hw = ledger.handwritten_hunk_ids();
    let mech = ledger.mechanical_hunk_ids();
    let sens = ledger.sensitive_hunk_ids();

    let mut feature_ch = make_feature_chapter(
        "ch-core",
        1,
        RiskLevel::High,
        vec![
            hw[0].clone(),
            mech[0].clone(),      // misplaced mechanical hunk in core chapter
            sens[0].clone(),      // misplaced sensitive hunk in core chapter
            "fake:9999:0".into(), // phantom hunk
        ],
    );
    feature_ch.key_decisions = vec![DecisionCard {
        title: "Keep valid IDs".to_string(),
        rationale: "Strip phantoms".to_string(),
        hunk_ids: vec![hw[0].clone(), "fake:9999:1".to_string(), hw[0].clone()],
    }];

    // Bogus AI-emitted non-core chapters containing handwritten hunks
    let bogus_mech = Chapter {
        id: "ai-mech".to_string(),
        order: 2,
        title: "AI Mechanical".to_string(),
        risk: RiskLevel::Low,
        kind: ChapterKind::Mechanical,
        summary: "AI tried to emit mechanical".to_string(),
        key_decisions: Vec::new(),
        verification_questions: Vec::new(),
        drift_alerts: Vec::new(),
        hunk_ids: vec![hw[1].clone(), mech[1].clone()],
        spec_refs: Vec::new(),
    };
    let bogus_sens = Chapter {
        id: "ai-sens".to_string(),
        order: 3,
        title: "AI Sensitive".to_string(),
        risk: RiskLevel::High,
        kind: ChapterKind::Sensitive,
        summary: "AI tried to emit sensitive".to_string(),
        key_decisions: Vec::new(),
        verification_questions: Vec::new(),
        drift_alerts: Vec::new(),
        hunk_ids: vec![hw[2].clone()],
        spec_refs: Vec::new(),
    };
    let bogus_unassigned = Chapter {
        id: "ai-unassigned".to_string(),
        order: 4,
        title: "AI Unassigned".to_string(),
        risk: RiskLevel::Low,
        kind: ChapterKind::Unassigned,
        summary: "AI tried to emit unassigned".to_string(),
        key_decisions: Vec::new(),
        verification_questions: Vec::new(),
        drift_alerts: Vec::new(),
        hunk_ids: vec![hw[3].clone()],
        spec_refs: Vec::new(),
    };

    let raw_plan = ReviewPlan {
        schema_version: 1,
        strategy: "ast-hybrid".to_string(),
        overview: "Plan with misplaced hunks and AI non-core chapters".to_string(),
        chapters: vec![feature_ch, bogus_mech, bogus_sens, bogus_unassigned],
        edges: vec![ChapterEdge {
            from_chapter: "ch-core".to_string(),
            to_chapter: "ai-mech".to_string(),
            kind: EdgeKind::Semantic,
            label: "invalid ref to dropped AI chapter".to_string(),
        }],
        spec_traceability: Vec::new(),
        orphan_hunk_ids: vec![hw[0].clone(), "fake:orphan:0".to_string(), hw[0].clone()],
        unassigned_hunk_ids: Vec::new(),
        coverage_stats: CoverageStats::default(),
    };

    let (repaired, report) = verify_and_repair_plan(raw_plan, &ledger);

    assert_eq!(report.dropped_phantom_hunks, 1);
    assert_eq!(report.rescued_unassigned_hunks, 13);
    assert_eq!(report.dropped_invalid_edges, 1);

    let core = repaired
        .chapters
        .iter()
        .find(|c| c.kind == ChapterKind::Feature)
        .expect("core chapter");
    assert_eq!(core.hunk_ids, vec![hw[0].clone()]);
    assert_eq!(core.key_decisions[0].hunk_ids, vec![hw[0].clone()]);
    assert_eq!(repaired.orphan_hunk_ids, vec![hw[0].clone()]);

    let unassigned = repaired
        .chapters
        .iter()
        .find(|c| c.kind == ChapterKind::Unassigned)
        .expect("unassigned chapter");
    assert_eq!(unassigned.hunk_ids, hw[1..].to_vec());

    let mech_ch = repaired
        .chapters
        .iter()
        .find(|c| c.kind == ChapterKind::Mechanical)
        .expect("mechanical chapter");
    assert_eq!(mech_ch.hunk_ids, mech);

    let sens_ch = repaired
        .chapters
        .iter()
        .find(|c| c.kind == ChapterKind::Sensitive)
        .expect("sensitive chapter");
    assert_eq!(sens_ch.hunk_ids, sens);
    assert!(repaired.edges.is_empty());
}

#[test]
fn test_verifier_remaps_merged_edges_and_spec_traceability_cleanly() {
    let ledger = sample_ledger_with_14_hw_2_noise_1_sensitive();
    let hw = ledger.handwritten_hunk_ids();

    // Put 2 hunks + High risk in ch-1..=ch-9 (well, 1 hunk + High risk in ch-1..=ch-9),
    // and 1 hunk + Low risk in ch-10..=ch-12 so ch-10, ch-11, ch-12 are guaranteed merge targets.
    let mut chapters = Vec::new();
    for (i, hunk_id) in hw.iter().enumerate().take(12) {
        let risk = if i < 9 {
            RiskLevel::High
        } else {
            RiskLevel::Low
        };
        chapters.push(make_feature_chapter(
            &format!("ch-{}", i + 1),
            i + 1,
            risk,
            vec![hunk_id.clone()],
        ));
    }

    let raw_plan = ReviewPlan {
        schema_version: 1,
        strategy: "digest-ai".to_string(),
        overview: "Test edge & spec remapping".to_string(),
        chapters,
        edges: vec![
            ChapterEdge {
                from_chapter: "ch-1".to_string(),
                to_chapter: "ch-11".to_string(),
                kind: EdgeKind::Semantic,
                label: "depends on ch-11".to_string(),
            },
            ChapterEdge {
                from_chapter: "ch-1".to_string(),
                to_chapter: "ch-12".to_string(),
                kind: EdgeKind::Semantic,
                label: "depends on ch-12".to_string(),
            },
            ChapterEdge {
                from_chapter: "ch-11".to_string(),
                to_chapter: "ch-12".to_string(),
                kind: EdgeKind::Static,
                label: "becomes self-loop after merge".to_string(),
            },
        ],
        spec_traceability: vec![SpecTraceItem {
            requirement: "M5".to_string(),
            status: "covered".to_string(),
            chapter_ids: vec![
                "ch-11".to_string(),
                "ch-12".to_string(),
                "ch-missing".to_string(),
            ],
        }],
        orphan_hunk_ids: Vec::new(),
        unassigned_hunk_ids: Vec::new(),
        coverage_stats: CoverageStats::default(),
    };

    let (repaired, report) = verify_and_repair_plan(raw_plan, &ledger);

    assert_eq!(report.merged_overflow_chapters, 2);
    // ch-11 -> ch-12 becomes self-loop ch-10 -> ch-10 and is dropped
    assert_eq!(report.dropped_invalid_edges, 1);
    // ch-1 -> ch-11 and ch-1 -> ch-12 both remap to ch-1 -> ch-10 and deduplicate to 1 edge
    assert_eq!(repaired.edges.len(), 1);
    assert_eq!(repaired.edges[0].from_chapter, "ch-1");
    assert_eq!(repaired.edges[0].to_chapter, "ch-10");

    assert_eq!(
        repaired.spec_traceability[0].chapter_ids,
        vec!["ch-10".to_string()]
    );
}

#[test]
fn test_verifier_omits_empty_unassigned_mechanical_sensitive_chapters() {
    let hw_hunk = make_hunk("repo", "11111111", 0, "src/lib.rs");
    let ledger = HunkLedger {
        repos: Vec::new(),
        files: vec![FileEntry {
            repo_id: RepoId::from("repo"),
            rel_path: "src/lib.rs".to_string(),
            old_path: None,
            status: FileStatus::Modified,
            role: FileRole::Source,
            noise: NoiseClass::HandWritten,
            is_sensitive: false,
            is_binary: false,
            added_lines: 3,
            removed_lines: 2,
            head_line_count: None,
            bulk_summary: None,
            hunks: vec![hw_hunk.clone()],
        }],
    };

    let raw_plan = ReviewPlan {
        schema_version: 1,
        strategy: "digest-ai".to_string(),
        overview: "Clean plan".to_string(),
        chapters: vec![make_feature_chapter(
            "ch-1",
            1,
            RiskLevel::Low,
            vec![hw_hunk.id.0.clone()],
        )],
        edges: Vec::new(),
        spec_traceability: Vec::new(),
        orphan_hunk_ids: Vec::new(),
        unassigned_hunk_ids: Vec::new(),
        coverage_stats: CoverageStats::default(),
    };

    let (repaired, report) = verify_and_repair_plan(raw_plan, &ledger);

    assert_eq!(report, VerificationReport::default());
    assert_eq!(repaired.chapters.len(), 1);
    assert_eq!(repaired.chapters[0].kind, ChapterKind::Feature);
    assert!(repaired.unassigned_hunk_ids.is_empty());
    assert_eq!(
        repaired.coverage_stats,
        CoverageStats {
            total_handwritten_hunks: 1,
            assigned_handwritten_hunks: 1,
            folded_noise_files: 0,
        }
    );
}

#[test]
fn test_verification_questions_and_drift_alerts_sanitized_and_merged() {
    use hunkweave_core::types::{DriftAlert, VerificationQuestion};

    // Missing `id` deserializes cleanly via #[serde(default)].
    let deserialized: VerificationQuestion =
        serde_json::from_str(r#"{"question":"Does auth fail closed?"}"#).expect("deserialize");
    assert_eq!(deserialized.id, "");
    assert_eq!(deserialized.question, "Does auth fail closed?");

    let ledger = sample_ledger_with_14_hw_2_noise_1_sensitive();
    let hw = ledger.handwritten_hunk_ids();
    let mut chapters = Vec::new();
    for (i, hunk_id) in hw.iter().enumerate().take(11) {
        let mut ch = make_feature_chapter(&format!("ch-{}", i + 1), i + 1, RiskLevel::Low, vec![hunk_id.clone()]);
        if i == 9 {
            ch.verification_questions = vec![
                VerificationQuestion {
                    id: String::new(),
                    question: "  Keep error path safe?  ".to_string(),
                    risk_area: " security ".to_string(),
                    hunk_ids: vec![hw[i].clone(), "phantom:0:1".to_string(), hw[i].clone()],
                },
                VerificationQuestion {
                    id: "empty-q".to_string(),
                    question: "   ".to_string(),
                    risk_area: String::new(),
                    hunk_ids: vec![hw[i].clone()],
                },
            ];
            ch.drift_alerts = vec![DriftAlert {
                title: "  Layer leak  ".to_string(),
                detail: "Calls DB directly".to_string(),
                rule_source: "AGENTS.md".to_string(),
                severity: "high".to_string(),
                hunk_ids: vec![hw[i].clone(), "phantom:0:2".to_string()],
            }];
        }
        if i == 10 {
            // Duplicate question + distinct question & alert across merged overflow chapters.
            ch.verification_questions = vec![
                VerificationQuestion {
                    id: "dup".to_string(),
                    question: "Keep error path safe?".to_string(),
                    risk_area: "security".to_string(),
                    hunk_ids: vec![hw[i].clone()],
                },
                VerificationQuestion {
                    id: String::new(),
                    question: "Check timeout bounds?".to_string(),
                    risk_area: "perf".to_string(),
                    hunk_ids: vec![hw[i].clone()],
                },
            ];
            ch.drift_alerts = vec![
                DriftAlert {
                    title: "Layer leak".to_string(),
                    detail: "Calls DB directly".to_string(),
                    rule_source: "AGENTS.md".to_string(),
                    severity: "high".to_string(),
                    hunk_ids: vec![hw[i].clone()],
                },
                DriftAlert {
                    title: "Missing tracing".to_string(),
                    detail: "No span added".to_string(),
                    rule_source: "AGENTS.md".to_string(),
                    severity: "low".to_string(),
                    hunk_ids: vec![hw[i].clone(), "phantom:0:3".to_string()],
                },
            ];
        }
        chapters.push(ch);
    }

    let raw_plan = ReviewPlan {
        schema_version: 1,
        strategy: "digest-ai".to_string(),
        overview: "Plan with questions and drift alerts".to_string(),
        chapters,
        edges: Vec::new(),
        spec_traceability: Vec::new(),
        orphan_hunk_ids: Vec::new(),
        unassigned_hunk_ids: Vec::new(),
        coverage_stats: CoverageStats::default(),
    };

    let (repaired, report) = verify_and_repair_plan(raw_plan, &ledger);
    assert_eq!(report.merged_overflow_chapters, 1);
    let all_questions: Vec<&VerificationQuestion> = repaired
        .chapters
        .iter()
        .flat_map(|c| c.verification_questions.iter())
        .collect();
    assert_eq!(all_questions.len(), 2);
    assert_eq!(all_questions[0].id, "ch-10:q1");
    assert_eq!(all_questions[0].question, "Keep error path safe?");
    assert_eq!(all_questions[0].risk_area, "security");
    assert_eq!(all_questions[0].hunk_ids, vec![hw[9].clone()]);
    assert_eq!(all_questions[1].id, "ch-11:q2");
    assert_eq!(all_questions[1].question, "Check timeout bounds?");

    let all_alerts: Vec<&DriftAlert> = repaired
        .chapters
        .iter()
        .flat_map(|c| c.drift_alerts.iter())
        .collect();
    assert_eq!(all_alerts.len(), 2);
    assert_eq!(all_alerts[0].title, "Layer leak");
    assert_eq!(all_alerts[0].hunk_ids, vec![hw[9].clone()]);
    assert_eq!(all_alerts[1].title, "Missing tracing");
    assert_eq!(all_alerts[1].hunk_ids, vec![hw[10].clone()]);
}
