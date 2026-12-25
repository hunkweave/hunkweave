use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::types::{
    Chapter, ChapterEdge, ChapterKind, CoverageStats, EdgeKind, HunkLedger, NoiseClass, ReviewPlan,
    RiskLevel, SpecTraceItem,
};

const MAX_CORE_CHAPTERS: usize = 10;
const UNASSIGNED_CHAPTER_ID: &str = "ch-unassigned";
const MECHANICAL_CHAPTER_ID: &str = "ch-mechanical";
const SENSITIVE_CHAPTER_ID: &str = "ch-sensitive";

/// Counters summarizing deterministic repairs applied by [`verify_and_repair_plan`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct VerificationReport {
    pub dropped_phantom_hunks: usize,
    pub deduped_hunks: usize,
    pub rescued_unassigned_hunks: usize,
    pub dropped_invalid_edges: usize,
    pub merged_overflow_chapters: usize,
}

struct LedgerBuckets {
    handwritten_ids: Vec<String>,
    handwritten_set: HashSet<String>,
    mechanical_ids: Vec<String>,
    sensitive_ids: Vec<String>,
    all_valid_ids: HashSet<String>,
    folded_noise_files: usize,
}

impl LedgerBuckets {
    fn from_ledger(ledger: &HunkLedger) -> Self {
        let handwritten_ids = dedupe_preserve_order(ledger.handwritten_hunk_ids());
        let handwritten_set: HashSet<String> = handwritten_ids.iter().cloned().collect();

        let sensitive_ids = dedupe_preserve_order(ledger.sensitive_hunk_ids());
        let sensitive_set: HashSet<&str> = sensitive_ids.iter().map(String::as_str).collect();

        // Sensitive classification takes precedence over mechanical if a file is both.
        let mechanical_ids = dedupe_preserve_order(
            ledger
                .mechanical_hunk_ids()
                .into_iter()
                .filter(|id| !sensitive_set.contains(id.as_str())),
        );

        let all_valid_ids: HashSet<String> = ledger
            .files
            .iter()
            .flat_map(|file| file.hunks.iter().map(|hunk| hunk.id.0.clone()))
            .collect();

        let folded_noise_files = ledger
            .files
            .iter()
            .filter(|file| {
                matches!(file.noise, NoiseClass::Generated | NoiseClass::BulkData)
                    && !file.is_sensitive
            })
            .count();

        Self {
            handwritten_ids,
            handwritten_set,
            mechanical_ids,
            sensitive_ids,
            all_valid_ids,
            folded_noise_files,
        }
    }
}

/// Enforces deterministic 100% hunk coverage and structural invariants on an AI-produced `ReviewPlan`.
///
/// Pipeline order:
/// 1. Restrict core chapters (`ChapterKind::Feature`), strip phantom and non-handwritten hunks,
///    and clean `DecisionCard.hunk_ids` and `orphan_hunk_ids` to valid `HunkId`s.
/// 2. Deduplicate handwritten hunk assignments across chapters (keep first).
/// 3. Collapse overflow core chapters (`> 10`), recording chapter ID remaps.
/// 4. Rescue any omitted non-sensitive handwritten hunks into `Unassigned Hunks`.
/// 5. Emit deterministic `Generated & Bulk Data` and `Sensitive Files (Local Only)` chapters when non-empty.
/// 6. Remap and filter `edges` and `spec_traceability` without introducing self-loops or duplicates.
/// 7. Recompute sequential 1-based `order` and `coverage_stats`.
pub fn verify_and_repair_plan(
    mut raw_plan: ReviewPlan,
    ledger: &HunkLedger,
) -> (ReviewPlan, VerificationReport) {
    let buckets = LedgerBuckets::from_ledger(ledger);
    let mut report = VerificationReport::default();

    raw_plan.orphan_hunk_ids =
        filter_valid_unique_ids(raw_plan.orphan_hunk_ids, &buckets.all_valid_ids);

    let mut core_chapters = sanitize_core_chapters(raw_plan.chapters, &buckets, &mut report);
    let id_remap = collapse_overflow_chapters(&mut core_chapters, &mut report);

    let assigned_handwritten: HashSet<String> = core_chapters
        .iter()
        .flat_map(|ch| ch.hunk_ids.iter().cloned())
        .collect();

    let unassigned_hunk_ids: Vec<String> = buckets
        .handwritten_ids
        .iter()
        .filter(|id| !assigned_handwritten.contains(id.as_str()))
        .cloned()
        .collect();
    report.rescued_unassigned_hunks = unassigned_hunk_ids.len();
    let assigned_handwritten_count = buckets.handwritten_ids.len() - unassigned_hunk_ids.len();

    let mut chapters = core_chapters;
    let mut used_chapter_ids: HashSet<String> = chapters.iter().map(|ch| ch.id.clone()).collect();

    if !unassigned_hunk_ids.is_empty() {
        let id = allocate_unique_id(UNASSIGNED_CHAPTER_ID, &mut used_chapter_ids);
        chapters.push(Chapter {
            id,
            order: 0,
            title: "Unassigned Hunks".to_string(),
            risk: RiskLevel::Medium,
            kind: ChapterKind::Unassigned,
            summary: format!(
                "{} handwritten hunk(s) omitted by the analyzer and rescued for 100% coverage.",
                unassigned_hunk_ids.len()
            ),
            key_decisions: Vec::new(),
            verification_questions: Vec::new(),
            drift_alerts: Vec::new(),
            hunk_ids: unassigned_hunk_ids.clone(),
            spec_refs: Vec::new(),
        });
    }

    if !buckets.mechanical_ids.is_empty() {
        let id = allocate_unique_id(MECHANICAL_CHAPTER_ID, &mut used_chapter_ids);
        chapters.push(Chapter {
            id,
            order: 0,
            title: "Generated & Bulk Data".to_string(),
            risk: RiskLevel::Low,
            kind: ChapterKind::Mechanical,
            summary: format!(
                "Deterministic bucket for {} generated or bulk-data hunk(s) folded out of AI clustering.",
                buckets.mechanical_ids.len()
            ),
            key_decisions: Vec::new(),
            verification_questions: Vec::new(),
            drift_alerts: Vec::new(),
            hunk_ids: buckets.mechanical_ids.clone(),
            spec_refs: Vec::new(),
        });
    }

    if !buckets.sensitive_ids.is_empty() {
        let id = allocate_unique_id(SENSITIVE_CHAPTER_ID, &mut used_chapter_ids);
        chapters.push(Chapter {
            id,
            order: 0,
            title: "Sensitive Files (Local Only)".to_string(),
            risk: RiskLevel::High,
            kind: ChapterKind::Sensitive,
            summary: format!(
                "Local-only bucket for {} sensitive hunk(s) excluded from AI prompts.",
                buckets.sensitive_ids.len()
            ),
            key_decisions: Vec::new(),
            verification_questions: Vec::new(),
            drift_alerts: Vec::new(),
            hunk_ids: buckets.sensitive_ids.clone(),
            spec_refs: Vec::new(),
        });
    }

    for (idx, chapter) in chapters.iter_mut().enumerate() {
        chapter.order = idx + 1;
    }

    let valid_chapter_ids: HashSet<&str> = chapters.iter().map(|ch| ch.id.as_str()).collect();
    let edges = repair_edges(raw_plan.edges, &id_remap, &valid_chapter_ids, &mut report);
    let spec_traceability =
        repair_spec_traceability(raw_plan.spec_traceability, &id_remap, &valid_chapter_ids);

    let repaired = ReviewPlan {
        schema_version: raw_plan.schema_version,
        strategy: raw_plan.strategy,
        overview: raw_plan.overview,
        chapters,
        edges,
        spec_traceability,
        orphan_hunk_ids: raw_plan.orphan_hunk_ids,
        unassigned_hunk_ids,
        coverage_stats: CoverageStats {
            total_handwritten_hunks: buckets.handwritten_ids.len(),
            assigned_handwritten_hunks: assigned_handwritten_count,
            folded_noise_files: buckets.folded_noise_files,
        },
    };

    (repaired, report)
}

fn sanitize_core_chapters(
    mut raw_chapters: Vec<Chapter>,
    buckets: &LedgerBuckets,
    report: &mut VerificationReport,
) -> Vec<Chapter> {
    raw_chapters.sort_by_key(|ch| ch.order);

    let mut used_ids = HashSet::new();
    let mut seen_handwritten = HashSet::new();
    let mut core_chapters = Vec::new();

    for mut chapter in raw_chapters {
        if chapter.kind != ChapterKind::Feature {
            continue;
        }

        let base_id = if chapter.id.trim().is_empty() {
            "ch-core"
        } else {
            chapter.id.trim()
        };
        chapter.id = allocate_unique_id(base_id, &mut used_ids);

        for decision in &mut chapter.key_decisions {
            let original = std::mem::take(&mut decision.hunk_ids);
            decision.hunk_ids = filter_valid_unique_ids(original, &buckets.handwritten_set);
        }

        let mut cleaned_questions = Vec::with_capacity(chapter.verification_questions.len());
        for mut q in chapter.verification_questions {
            q.question = q.question.trim().to_string();
            if q.question.is_empty() {
                continue;
            }
            q.risk_area = q.risk_area.trim().to_string();
            q.hunk_ids = filter_valid_unique_ids(q.hunk_ids, &buckets.handwritten_set);
            let trimmed_id = q.id.trim();
            q.id = if trimmed_id.is_empty() {
                format!("{}:q{}", chapter.id, cleaned_questions.len() + 1)
            } else {
                trimmed_id.to_string()
            };
            cleaned_questions.push(q);
        }
        chapter.verification_questions = cleaned_questions;

        let mut cleaned_alerts = Vec::with_capacity(chapter.drift_alerts.len());
        for mut alert in chapter.drift_alerts {
            alert.title = alert.title.trim().to_string();
            alert.detail = alert.detail.trim().to_string();
            alert.rule_source = alert.rule_source.trim().to_string();
            alert.severity = alert.severity.trim().to_string();
            if alert.title.is_empty() && alert.detail.is_empty() {
                continue;
            }
            alert.hunk_ids = filter_valid_unique_ids(alert.hunk_ids, &buckets.handwritten_set);
            cleaned_alerts.push(alert);
        }
        chapter.drift_alerts = cleaned_alerts;

        let mut cleaned_hunks = Vec::with_capacity(chapter.hunk_ids.len());
        for hunk_id in chapter.hunk_ids {
            if !buckets.all_valid_ids.contains(&hunk_id) {
                report.dropped_phantom_hunks += 1;
                continue;
            }
            if !buckets.handwritten_set.contains(&hunk_id) {
                continue;
            }
            if !seen_handwritten.insert(hunk_id.clone()) {
                report.deduped_hunks += 1;
                continue;
            }
            cleaned_hunks.push(hunk_id);
        }
        chapter.hunk_ids = cleaned_hunks;
        chapter.spec_refs = dedupe_preserve_order(chapter.spec_refs);

        core_chapters.push(chapter);
    }

    core_chapters
}

fn collapse_overflow_chapters(
    chapters: &mut Vec<Chapter>,
    report: &mut VerificationReport,
) -> HashMap<String, String> {
    let mut id_remap = HashMap::new();

    while chapters.len() > MAX_CORE_CHAPTERS {
        let mut best_idx = 0usize;
        let mut best_key = pair_merge_key(&chapters[0], &chapters[1]);

        for idx in 1..chapters.len() - 1 {
            let key = pair_merge_key(&chapters[idx], &chapters[idx + 1]);
            // Prefer later pairs on ties so early foundational chapters remain intact.
            if key <= best_key {
                best_key = key;
                best_idx = idx;
            }
        }

        let absorbed = chapters.remove(best_idx + 1);
        let survivor = &mut chapters[best_idx];

        id_remap.insert(absorbed.id.clone(), survivor.id.clone());
        merge_chapter_into(survivor, absorbed);
        report.merged_overflow_chapters += 1;
    }

    id_remap
}

fn merge_chapter_into(survivor: &mut Chapter, absorbed: Chapter) {
    survivor.hunk_ids.extend(absorbed.hunk_ids);
    survivor.key_decisions.extend(absorbed.key_decisions);

    let mut seen_questions: HashSet<String> = survivor
        .verification_questions
        .iter()
        .map(|q| q.question.trim().to_string())
        .collect();
    for q in absorbed.verification_questions {
        let key = q.question.trim().to_string();
        if !key.is_empty() && seen_questions.insert(key) {
            survivor.verification_questions.push(q);
        }
    }

    let mut seen_alerts: HashSet<(String, String, String)> = survivor
        .drift_alerts
        .iter()
        .map(|a| {
            (
                a.rule_source.trim().to_string(),
                a.title.trim().to_string(),
                a.detail.trim().to_string(),
            )
        })
        .collect();
    for alert in absorbed.drift_alerts {
        let key = (
            alert.rule_source.trim().to_string(),
            alert.title.trim().to_string(),
            alert.detail.trim().to_string(),
        );
        if (!key.1.is_empty() || !key.2.is_empty()) && seen_alerts.insert(key) {
            survivor.drift_alerts.push(alert);
        }
    }

    let mut combined_refs = std::mem::take(&mut survivor.spec_refs);
    combined_refs.extend(absorbed.spec_refs);
    survivor.spec_refs = dedupe_preserve_order(combined_refs);

    if risk_rank(absorbed.risk) > risk_rank(survivor.risk) {
        survivor.risk = absorbed.risk;
    }

    let trimmed = absorbed.summary.trim();
    if !trimmed.is_empty() && trimmed != survivor.summary.trim() {
        if survivor.summary.trim().is_empty() {
            survivor.summary = trimmed.to_string();
        } else {
            survivor.summary = format!("{}; {}", survivor.summary.trim(), trimmed);
        }
    }
}

fn pair_merge_key(a: &Chapter, b: &Chapter) -> (bool, u8, u8, usize) {
    let neither_empty = !a.hunk_ids.is_empty() && !b.hunk_ids.is_empty();
    let ra = risk_rank(a.risk);
    let rb = risk_rank(b.risk);
    (
        neither_empty,
        ra.max(rb),
        ra + rb,
        a.hunk_ids.len() + b.hunk_ids.len(),
    )
}

fn risk_rank(risk: RiskLevel) -> u8 {
    match risk {
        RiskLevel::Low => 0,
        RiskLevel::Medium => 1,
        RiskLevel::High => 2,
    }
}

fn repair_edges(
    raw_edges: Vec<ChapterEdge>,
    id_remap: &HashMap<String, String>,
    valid_chapter_ids: &HashSet<&str>,
    report: &mut VerificationReport,
) -> Vec<ChapterEdge> {
    let mut seen_edges: HashSet<(String, String, EdgeKind)> = HashSet::new();
    let mut edges = Vec::new();

    for edge in raw_edges {
        let from = resolve_chapter_id(&edge.from_chapter, id_remap);
        let to = resolve_chapter_id(&edge.to_chapter, id_remap);

        if !valid_chapter_ids.contains(from.as_str())
            || !valid_chapter_ids.contains(to.as_str())
            || from == to
        {
            report.dropped_invalid_edges += 1;
            continue;
        }

        if seen_edges.insert((from.clone(), to.clone(), edge.kind)) {
            edges.push(ChapterEdge {
                from_chapter: from,
                to_chapter: to,
                kind: edge.kind,
                label: edge.label,
            });
        }
    }

    edges
}

fn repair_spec_traceability(
    items: Vec<SpecTraceItem>,
    id_remap: &HashMap<String, String>,
    valid_chapter_ids: &HashSet<&str>,
) -> Vec<SpecTraceItem> {
    items
        .into_iter()
        .map(|mut item| {
            let mut seen = HashSet::new();
            let mut remapped = Vec::new();
            for cid in item.chapter_ids {
                let resolved = resolve_chapter_id(&cid, id_remap);
                if valid_chapter_ids.contains(resolved.as_str()) && seen.insert(resolved.clone()) {
                    remapped.push(resolved);
                }
            }
            item.chapter_ids = remapped;
            item
        })
        .collect()
}

fn resolve_chapter_id(id: &str, id_remap: &HashMap<String, String>) -> String {
    let mut current = id;
    for _ in 0..=id_remap.len() {
        match id_remap.get(current) {
            Some(next) if next != current => current = next.as_str(),
            _ => break,
        }
    }
    current.to_string()
}

fn filter_valid_unique_ids(ids: Vec<String>, valid: &HashSet<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for id in ids {
        if valid.contains(&id) && seen.insert(id.clone()) {
            out.push(id);
        }
    }
    out
}

fn dedupe_preserve_order(ids: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for id in ids {
        if seen.insert(id.clone()) {
            out.push(id);
        }
    }
    out
}

fn allocate_unique_id(base: &str, used: &mut HashSet<String>) -> String {
    if used.insert(base.to_string()) {
        return base.to_string();
    }
    let mut suffix = 2usize;
    loop {
        let candidate = format!("{base}-{suffix}");
        if used.insert(candidate.clone()) {
            return candidate;
        }
        suffix += 1;
    }
}
