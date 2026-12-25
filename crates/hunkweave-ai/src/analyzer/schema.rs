use std::collections::HashMap;

use serde::Deserialize;
use serde_json::{Value, json};

use hunkweave_core::ledger::SanitizedFileDigest;
use hunkweave_core::noise::redact_sensitive_content;
use hunkweave_core::types::{
    Chapter, ChapterEdge, ChapterKind, CoverageStats, DecisionCard, DriftAlert, EdgeKind,
    NoiseClass, ReviewPlan, RiskLevel, SpecTraceItem, VerificationQuestion,
};

use crate::provider::AiError;

use super::{AnalysisInput, MAX_MODEL_ID_CHARS, MAX_MODEL_LABEL_CHARS, MAX_MODEL_TITLE_CHARS};

pub(super) fn noise_label(d: &SanitizedFileDigest) -> &'static str {
    match d.noise {
        NoiseClass::HandWritten => "handwritten",
        NoiseClass::Generated => "generated",
        NoiseClass::BulkData => "bulk_data",
    }
}

/// Generated and bulk files; sensitive files are left out (only their count is sent).
pub(super) fn folded_digests(input: &AnalysisInput) -> impl Iterator<Item = &SanitizedFileDigest> {
    input
        .digests
        .iter()
        .filter(|d| !d.is_sensitive && d.noise != NoiseClass::HandWritten)
}

pub(super) fn sensitive_file_count(input: &AnalysisInput) -> usize {
    input.digests.iter().filter(|d| d.is_sensitive).count()
}

pub(super) fn build_safe_context_payload(input: &AnalysisInput) -> Vec<Value> {
    let sizes: HashMap<(&str, &str), (usize, usize)> = input
        .ledger
        .files
        .iter()
        .map(|f| {
            (
                (f.repo_id.as_str(), f.rel_path.as_str()),
                (f.added_lines, f.removed_lines),
            )
        })
        .collect();
    folded_digests(input)
        .map(|d| {
            let size = sizes.get(&(d.repo_id.as_str(), d.rel_path.as_str()));
            json!({
                "repo_id": d.repo_id,
                "rel_path": d.rel_path,
                "role": d.role,
                "noise": d.noise,
                "added_lines": size.map(|s| s.0),
                "removed_lines": size.map(|s| s.1),
                "summary_note": d.bulk_summary.as_ref().map(|b| b.summary_note.clone()),
            })
        })
        .collect()
}

/// Splits `max_chars` across the specs (short specs donate their unused share) and marks excerpts.
pub(super) fn bounded_spec_texts(specs: &[(String, String)], max_chars: usize) -> Vec<Value> {
    let redacted_bodies: Vec<String> = specs
        .iter()
        .map(|(_, body)| redact_sensitive_content(body))
        .collect();
    let lens: Vec<usize> = redacted_bodies
        .iter()
        .map(|body| body.chars().count())
        .collect();
    let mut order: Vec<usize> = (0..specs.len()).collect();
    order.sort_by_key(|&i| lens[i]);
    let mut allowed = vec![0usize; specs.len()];
    let mut remaining = max_chars;
    for (pos, &i) in order.iter().enumerate() {
        allowed[i] = lens[i].min(remaining / (specs.len() - pos));
        remaining -= allowed[i];
    }

    specs
        .iter()
        .enumerate()
        .map(|(i, (name, _))| {
            json!({
                "name": clip_chars(name, MAX_MODEL_LABEL_CHARS),
                "excerpt": redacted_bodies[i].chars().take(allowed[i]).collect::<String>(),
                "is_excerpt": allowed[i] < lens[i],
                "total_chars": lens[i],
            })
        })
        .collect()
}

pub(super) fn bounded_repo_conventions(
    repos: &[hunkweave_core::git::RepoInput],
    max_total_chars: usize,
) -> Vec<Value> {
    let mut out = Vec::new();
    let mut remaining = max_total_chars;
    for repo in repos {
        if remaining == 0 {
            break;
        }
        for (source, excerpt) in
            hunkweave_core::context::discover_repo_conventions(&repo.root, remaining)
        {
            let taken = excerpt.chars().count();
            remaining = remaining.saturating_sub(taken);
            out.push(json!({
                "repo_id": repo.repo_id,
                "source": clip_chars(&source, MAX_MODEL_LABEL_CHARS),
                "excerpt": excerpt,
            }));
        }
    }
    out
}

fn clip_chars(text: &str, max_chars: usize) -> String {
    text.chars().take(max_chars).collect()
}

pub(super) fn map_batch_schema() -> Value {
    json!({
        "type": "object",
        "required": ["file_summaries"],
        "properties": {
            "file_summaries": {
                "type": "array",
                "items": {
                    "type": "object",
                    "required": ["rel_path", "intent"],
                    "properties": {
                        "repo_id": { "type": "string" },
                        "rel_path": { "type": "string" },
                        "intent": { "type": "string" },
                        "subsystem": { "type": "string" },
                        "risk_signals": { "type": "array", "items": { "type": "string" } },
                        "references": { "type": "array", "items": { "type": "string" } }
                    }
                }
            }
        }
    })
}

pub(super) fn review_plan_json_schema() -> Value {
    json!({
        "type": "object",
        "required": ["overview", "chapters"],
        "properties": {
            "schema_version": { "type": "integer" },
            "strategy": { "type": "string" },
            "overview": { "type": "string" },
            "chapters": {
                "type": "array",
                "items": {
                    "type": "object",
                    "required": ["id", "order", "title", "risk", "summary", "hunk_ids"],
                    "properties": {
                        "id": { "type": "string" },
                        "order": { "type": "integer" },
                        "title": { "type": "string" },
                        "risk": { "type": "string", "enum": ["low", "medium", "high"] },
                        "kind": { "const": "feature" },
                        "summary": { "type": "string" },
                        "key_decisions": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "required": ["title", "rationale"],
                                "properties": {
                                    "title": { "type": "string" },
                                    "rationale": { "type": "string" },
                                    "hunk_ids": { "type": "array", "items": { "type": "string" } }
                                }
                            }
                        },
                        "verification_questions": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "required": ["question"],
                                "properties": {
                                    "id": { "type": "string" },
                                    "question": { "type": "string" },
                                    "risk_area": { "type": "string" },
                                    "hunk_ids": { "type": "array", "items": { "type": "string" } }
                                }
                            }
                        },
                        "drift_alerts": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "required": ["title", "detail"],
                                "properties": {
                                    "title": { "type": "string" },
                                    "detail": { "type": "string" },
                                    "rule_source": { "type": "string" },
                                    "severity": { "type": "string" },
                                    "hunk_ids": { "type": "array", "items": { "type": "string" } }
                                }
                            }
                        },
                        "hunk_ids": { "type": "array", "items": { "type": "string" } },
                        "spec_refs": { "type": "array", "items": { "type": "string" } }
                    }
                }
            },
            "edges": {
                "type": "array",
                "items": {
                    "type": "object",
                    "required": ["from_chapter", "to_chapter"],
                    "properties": {
                        "from_chapter": { "type": "string" },
                        "to_chapter": { "type": "string" },
                        "kind": { "const": "semantic" },
                        "label": { "type": "string" }
                    }
                }
            },
            "spec_traceability": {
                "type": "array",
                "items": {
                    "type": "object",
                    "required": ["requirement", "status", "chapter_ids"],
                    "properties": {
                        "requirement": { "type": "string" },
                        "status": { "type": "string" },
                        "chapter_ids": { "type": "array", "items": { "type": "string" } }
                    }
                }
            },
            "orphan_hunk_ids": { "type": "array", "items": { "type": "string" } }
        }
    })
}

#[derive(Debug, Deserialize)]
struct RawPlan {
    overview: String,
    chapters: Vec<RawChapter>,
    #[serde(default)]
    edges: Vec<RawEdge>,
    #[serde(default)]
    spec_traceability: Vec<SpecTraceItem>,
    #[serde(default)]
    orphan_hunk_ids: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct RawEdge {
    from_chapter: String,
    to_chapter: String,
    #[serde(default)]
    kind: Value,
    #[serde(default)]
    label: Value,
}

// `kind` is not read: only Feature chapters survive the verifier, so every AI chapter is one.
#[derive(Debug, Deserialize)]
struct RawChapter {
    id: String,
    order: usize,
    title: String,
    risk: RiskLevel,
    summary: String,
    #[serde(default)]
    key_decisions: Vec<DecisionCard>,
    #[serde(default)]
    verification_questions: Vec<VerificationQuestion>,
    #[serde(default)]
    drift_alerts: Vec<DriftAlert>,
    hunk_ids: Vec<String>,
    #[serde(default)]
    spec_refs: Vec<String>,
}

pub(super) fn parse_raw_review_plan(
    value: Value,
    strategy_id: &str,
) -> Result<ReviewPlan, AiError> {
    let preview = crate::provider::truncate_preview(&value.to_string(), 240);
    let raw: RawPlan = serde_json::from_value(value).map_err(|err| AiError::JsonParse {
        message: format!("invalid ReviewPlan structure: {err}"),
        raw_preview: preview,
    })?;

    let chapters = raw
        .chapters
        .into_iter()
        .enumerate()
        .map(|(idx, ch)| Chapter {
            id: if ch.id.trim().is_empty() {
                format!("ch-{}", idx + 1)
            } else {
                clip_chars(&ch.id, MAX_MODEL_ID_CHARS)
            },
            order: if ch.order == 0 { idx + 1 } else { ch.order },
            title: if ch.title.trim().is_empty() {
                format!("Chapter {}", idx + 1)
            } else {
                clip_chars(&ch.title, MAX_MODEL_TITLE_CHARS)
            },
            risk: ch.risk,
            kind: ChapterKind::Feature,
            summary: ch.summary,
            key_decisions: ch
                .key_decisions
                .into_iter()
                .map(|mut d| {
                    d.title = clip_chars(&d.title, MAX_MODEL_TITLE_CHARS);
                    d
                })
                .collect(),
            verification_questions: ch
                .verification_questions
                .into_iter()
                .enumerate()
                .filter_map(|(q_idx, mut q)| {
                    let text = q.question.trim();
                    if text.is_empty() {
                        return None;
                    }
                    q.id = if q.id.trim().is_empty() {
                        format!("vq-{}-{}", idx + 1, q_idx + 1)
                    } else {
                        clip_chars(&q.id, MAX_MODEL_ID_CHARS)
                    };
                    q.risk_area = clip_chars(&q.risk_area, MAX_MODEL_LABEL_CHARS);
                    Some(q)
                })
                .collect(),
            drift_alerts: ch
                .drift_alerts
                .into_iter()
                .filter_map(|mut a| {
                    if a.title.trim().is_empty() || a.detail.trim().is_empty() {
                        return None;
                    }
                    a.title = clip_chars(&a.title, MAX_MODEL_TITLE_CHARS);
                    a.rule_source = clip_chars(&a.rule_source, MAX_MODEL_LABEL_CHARS);
                    a.severity = if a.severity.trim().is_empty() {
                        "warning".to_string()
                    } else {
                        clip_chars(&a.severity, 32)
                    };
                    Some(a)
                })
                .collect(),
            hunk_ids: ch.hunk_ids,
            spec_refs: ch.spec_refs,
        })
        .collect();

    Ok(ReviewPlan {
        schema_version: 1,
        strategy: strategy_id.to_string(),
        overview: raw.overview,
        chapters,
        edges: raw
            .edges
            .into_iter()
            .map(|e| ChapterEdge {
                from_chapter: clip_chars(&e.from_chapter, MAX_MODEL_ID_CHARS),
                to_chapter: clip_chars(&e.to_chapter, MAX_MODEL_ID_CHARS),
                kind: if e.kind.as_str() == Some("static") {
                    EdgeKind::Static
                } else {
                    EdgeKind::Semantic
                },
                label: clip_chars(e.label.as_str().unwrap_or(""), MAX_MODEL_LABEL_CHARS),
            })
            .collect(),
        spec_traceability: raw
            .spec_traceability
            .into_iter()
            .map(|mut item| {
                for id in &mut item.chapter_ids {
                    *id = clip_chars(id, MAX_MODEL_ID_CHARS);
                }
                item
            })
            .collect(),
        orphan_hunk_ids: raw.orphan_hunk_ids,
        unassigned_hunk_ids: Vec::new(),
        coverage_stats: CoverageStats::default(),
    })
}

pub(super) fn empty_raw_plan(strategy_id: &str, overview: &str) -> ReviewPlan {
    ReviewPlan {
        schema_version: 1,
        strategy: strategy_id.to_string(),
        overview: overview.to_string(),
        chapters: Vec::new(),
        edges: Vec::new(),
        spec_traceability: Vec::new(),
        orphan_hunk_ids: Vec::new(),
        unassigned_hunk_ids: Vec::new(),
        coverage_stats: CoverageStats::default(),
    }
}
