use std::collections::BTreeMap;
use std::time::Instant;

use hunkweave_core::types::{
    Chapter, ChapterKind, CoverageStats, FileRole, NoiseClass, ReviewPlan, RiskLevel,
    VerificationQuestion,
};
use hunkweave_core::verifier::{VerificationReport, verify_and_repair_plan};

use super::{AnalysisInput, AnalysisMetrics};

struct RoleGroup {
    repo_id: String,
    role: FileRole,
    hunk_ids: Vec<String>,
    file_count: usize,
    added_lines: usize,
    removed_lines: usize,
}

/// Offline deterministic fallback (`--strategy none`) grouping files by `(repo_id, FileRole)`.
pub fn deterministic_none_plan(
    input: &AnalysisInput,
) -> (ReviewPlan, VerificationReport, AnalysisMetrics) {
    let start = Instant::now();

    let mut groups: BTreeMap<(String, u8), RoleGroup> = BTreeMap::new();

    for file in &input.ledger.files {
        if file.noise != NoiseClass::HandWritten || file.is_sensitive {
            continue;
        }
        let key = (file.repo_id.0.clone(), role_order(file.role));
        let entry = groups.entry(key).or_insert_with(|| RoleGroup {
            repo_id: file.repo_id.0.clone(),
            role: file.role,
            hunk_ids: Vec::new(),
            file_count: 0,
            added_lines: 0,
            removed_lines: 0,
        });
        entry
            .hunk_ids
            .extend(file.hunks.iter().map(|h| h.id.0.clone()));
        entry.file_count += 1;
        entry.added_lines += file.added_lines;
        entry.removed_lines += file.removed_lines;
    }

    let multi_repo = input.ledger.repos.len() > 1
        || groups
            .values()
            .map(|g| g.repo_id.as_str())
            .collect::<std::collections::HashSet<_>>()
            .len()
            > 1;

    let mut chapters = Vec::with_capacity(groups.len());
    for (idx, ((_repo_key, _role_ord), group)) in groups.into_iter().enumerate() {
        let title = if multi_repo {
            format!("{}: {}", group.repo_id, role_title(group.role))
        } else {
            role_title(group.role).to_string()
        };
        let id = format!("ch-{}-{}", slugify(&group.repo_id), role_slug(group.role));
        let risk = role_risk(group.role);
        let verification_questions = vec![VerificationQuestion {
            id: format!("vq-{}-1", id),
            question: format!(
                "Are error paths, edge cases, and callers checked for these {} {} file(s)?",
                group.file_count,
                role_slug(group.role)
            ),
            risk_area: format!("{risk:?}").to_lowercase(),
            hunk_ids: group.hunk_ids.iter().take(2).cloned().collect(),
        }];
        chapters.push(Chapter {
            id,
            order: idx + 1,
            title,
            risk,
            kind: ChapterKind::Feature,
            summary: format!(
                "{} hand-written {} file(s) (+{} / -{} lines).",
                group.file_count,
                role_slug(group.role),
                group.added_lines,
                group.removed_lines
            ),
            key_decisions: Vec::new(),
            verification_questions,
            drift_alerts: Vec::new(),
            hunk_ids: group.hunk_ids,
            spec_refs: Vec::new(),
        });
    }

    let total_files = input.ledger.files.len();
    let handwritten_count = input.ledger.handwritten_hunk_ids().len();
    let raw_plan = ReviewPlan {
        schema_version: 1,
        strategy: "none".to_string(),
        overview: format!(
            "Deterministic offline grouping across {total_files} changed file(s) and {handwritten_count} hand-written hunk(s)."
        ),
        chapters,
        edges: Vec::new(),
        spec_traceability: Vec::new(),
        orphan_hunk_ids: Vec::new(),
        unassigned_hunk_ids: Vec::new(),
        coverage_stats: CoverageStats::default(),
    };

    let (plan, report) = verify_and_repair_plan(raw_plan, &input.ledger);
    let metrics = AnalysisMetrics {
        strategy: "none".to_string(),
        provider: "none".to_string(),
        wall_ms: start.elapsed().as_millis() as u64,
        ast_ms: 0,
        map_ms: 0,
        reduce_ms: 0,
        total_input_tokens: 0,
        total_output_tokens: 0,
        prompt_bytes: 0,
        repair_retries: 0,
        rescued_hunks: report.rescued_unassigned_hunks,
    };

    (plan, report, metrics)
}

fn role_order(role: FileRole) -> u8 {
    match role {
        FileRole::Migration => 0,
        FileRole::SchemaOrContract => 1,
        FileRole::Source => 2,
        FileRole::Test => 3,
        FileRole::Config => 4,
        FileRole::Docs => 5,
    }
}

fn role_slug(role: FileRole) -> &'static str {
    match role {
        FileRole::Migration => "migrations",
        FileRole::SchemaOrContract => "contracts",
        FileRole::Source => "source",
        FileRole::Test => "tests",
        FileRole::Config => "config",
        FileRole::Docs => "docs",
    }
}

fn role_title(role: FileRole) -> &'static str {
    match role {
        FileRole::Migration => "Database Migrations",
        FileRole::SchemaOrContract => "Schemas & Contracts",
        FileRole::Source => "Source Implementation",
        FileRole::Test => "Tests & Verification",
        FileRole::Config => "Configuration & Build",
        FileRole::Docs => "Documentation",
    }
}

fn role_risk(role: FileRole) -> RiskLevel {
    match role {
        FileRole::Migration | FileRole::SchemaOrContract | FileRole::Source => RiskLevel::Medium,
        FileRole::Test | FileRole::Config | FileRole::Docs => RiskLevel::Low,
    }
}

fn slugify(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch.to_ascii_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    if out.is_empty() {
        "repo".to_string()
    } else {
        out
    }
}
