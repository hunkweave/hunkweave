use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::Json;
use axum::extract::{Query, State};
use hunkweave_ai::prompts::{
    PROMPT_CONTEXT_SYNC, PROMPT_EXPLAIN_WALKTHROUGH, resolve_active_prompt, scope_prompt_overrides,
};
use hunkweave_ai::provider::UNTRUSTED_DATA_RULE;
use hunkweave_ast::{RepoMap, extract_repo_map_with_globs};
use hunkweave_core::context::{RepoContextHealth, scan_repo_context};
use hunkweave_core::noise::{is_sensitive_path, redact_sensitive_content};
use serde::{Deserialize, Serialize};

use crate::AppState;

use super::notes_and_export::resolve_runtime_provider;
use super::{ApiError, ReviewCtx};

#[derive(Debug, Deserialize)]
pub struct ReviewRepoQuery {
    #[serde(default)]
    pub repo_id: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct StartRepoPathQuery {
    pub path: String,
}

#[derive(Debug, Deserialize)]
pub struct ContextSyncRequest {
    #[serde(default)]
    pub target_file: Option<String>,
    #[serde(default)]
    pub repo_id: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ContextSyncResponse {
    pub target_file: String,
    pub suggested_markdown: String,
    pub used_ai: bool,
}

fn validate_start_repo_path(raw: &str) -> Result<PathBuf, ApiError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ApiError::bad_request("repository path is required"));
    }
    let path = PathBuf::from(trimmed);
    let canon = std::fs::canonicalize(&path)
        .map_err(|_| ApiError::bad_request("repository path does not exist"))?;
    if !canon.is_dir() || !canon.join(".git").exists() {
        return Err(ApiError::bad_request("path is not a git repository"));
    }
    Ok(canon)
}

fn resolve_review_repo_root(review: &crate::review::Review, repo_id: Option<&str>) -> Result<PathBuf, ApiError> {
    let data = review.data();
    let repo = match repo_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) => data
            .repos
            .iter()
            .find(|r| r.repo_id == id)
            .ok_or_else(|| ApiError::bad_request(format!("unknown repository '{id}'")))?,
        None => data
            .repos
            .first()
            .ok_or_else(|| ApiError::not_found("review has no repositories"))?,
    };
    Ok(repo.root.clone())
}

/// `GET /api/r/{review_id}/repo-map` — Living Codebase Map for a review's repository.
pub async fn get_review_repo_map(
    State(state): State<Arc<AppState>>,
    ReviewCtx(review): ReviewCtx,
    Query(query): Query<ReviewRepoQuery>,
) -> Result<Json<RepoMap>, ApiError> {
    let root = resolve_review_repo_root(&review, query.repo_id.as_deref())?;
    let globs = state.base_config.custom_sensitive_globs.clone();
    let map = tokio::task::spawn_blocking(move || extract_repo_map_with_globs(&root, 400, &globs))
        .await
        .map_err(|err| ApiError::internal(format!("repo map worker failed: {err}")))?;
    Ok(Json(map))
}

/// `GET /api/start/repo-map?path=...` — Living Codebase Map from Start Screen.
pub async fn get_start_repo_map(
    State(state): State<Arc<AppState>>,
    Query(query): Query<StartRepoPathQuery>,
) -> Result<Json<RepoMap>, ApiError> {
    let root = validate_start_repo_path(&query.path)?;
    let globs = state.base_config.custom_sensitive_globs.clone();
    let map = tokio::task::spawn_blocking(move || extract_repo_map_with_globs(&root, 400, &globs))
        .await
        .map_err(|err| ApiError::internal(format!("repo map worker failed: {err}")))?;
    Ok(Json(map))
}

/// `GET /api/r/{review_id}/context-health` — Context coverage & staleness report for a review repo.
pub async fn get_review_context_health(
    ReviewCtx(review): ReviewCtx,
    Query(query): Query<ReviewRepoQuery>,
) -> Result<Json<RepoContextHealth>, ApiError> {
    let root = resolve_review_repo_root(&review, query.repo_id.as_deref())?;
    let health = tokio::task::spawn_blocking(move || scan_repo_context(&root))
        .await
        .map_err(|err| ApiError::internal(format!("context health worker failed: {err}")))?;
    Ok(Json(health))
}

/// `GET /api/start/context-health?path=...` — Context coverage & staleness report from Start Screen.
pub async fn get_start_context_health(
    Query(query): Query<StartRepoPathQuery>,
) -> Result<Json<RepoContextHealth>, ApiError> {
    let root = validate_start_repo_path(&query.path)?;
    let health = tokio::task::spawn_blocking(move || scan_repo_context(&root))
        .await
        .map_err(|err| ApiError::internal(format!("context health worker failed: {err}")))?;
    Ok(Json(health))
}

fn sanitize_target_file(raw: Option<&str>, custom_sensitive_globs: &[String]) -> String {
    let candidate = raw.map(str::trim).filter(|s| !s.is_empty()).unwrap_or("AGENTS.md");
    let norm = candidate.replace('\\', "/");
    match hunkweave_core::git::normalize_rel_path_str(&norm) {
        Ok(clean) if !is_sensitive_path(&clean, custom_sensitive_globs) => clean,
        _ => "AGENTS.md".to_string(),
    }
}

fn build_deterministic_context_draft(
    target_file: &str,
    plan: Option<&hunkweave_core::types::ReviewPlan>,
    changed_files: &[String],
) -> String {
    let mut out = format!("## Recent Architecture & Review Updates ({target_file})\n\n");
    if let Some(plan) = plan {
        out.push_str(&format!("**Overview:** {}\n\n", plan.overview.trim()));
        if !plan.chapters.is_empty() {
            out.push_str("### Key Chapters\n");
            for ch in plan.chapters.iter().filter(|c| c.kind == hunkweave_core::types::ChapterKind::Feature) {
                out.push_str(&format!("- **{}**: {}\n", ch.title, ch.summary.trim()));
                for d in &ch.key_decisions {
                    out.push_str(&format!("  - *Decision — {}*: {}\n", d.title, d.rationale.trim()));
                }
            }
            out.push('\n');
        }
        let drift: Vec<_> = plan.chapters.iter().flat_map(|c| c.drift_alerts.iter()).collect();
        if !drift.is_empty() {
            out.push_str("### Conventions / Drift Alerts Noted\n");
            for a in drift {
                out.push_str(&format!("- **{}** ({}): {}\n", a.title, a.rule_source, a.detail));
            }
            out.push('\n');
        }
    }
    if !changed_files.is_empty() {
        out.push_str("### Touched Areas\n");
        for file in changed_files.iter().take(15) {
            out.push_str(&format!("- `{file}`\n"));
        }
    }
    out
}

/// `POST /api/r/{review_id}/context-sync` — drafts a Markdown update for `AGENTS.md`/`CLAUDE.md`
/// from the current review (using AI when available, with a clean deterministic offline fallback).
pub async fn sync_context_from_review(
    State(state): State<Arc<AppState>>,
    ReviewCtx(review): ReviewCtx,
    Json(req): Json<ContextSyncRequest>,
) -> Result<Json<ContextSyncResponse>, ApiError> {
    let target_file = sanitize_target_file(
        req.target_file.as_deref(),
        &state.base_config.custom_sensitive_globs,
    );
    let repo_root = resolve_review_repo_root(&review, req.repo_id.as_deref())?;
    let plan = review.current_plan.read().await.clone();
    let changed_files: Vec<String> = review
        .data()
        .ledger
        .files
        .iter()
        .filter(|f| !f.is_sensitive)
        .map(|f| f.rel_path.clone())
        .collect();

    let existing_excerpt = read_existing_target_excerpt(&repo_root, &target_file);
    let deterministic = build_deterministic_context_draft(&target_file, plan.as_ref(), &changed_files);

    let provider_res = resolve_runtime_provider(
        &state,
        &review,
        req.provider.as_deref(),
        req.model.as_deref(),
    )
    .await;

    let Ok((provider, _model_name)) = provider_res else {
        return Ok(Json(ContextSyncResponse {
            target_file,
            suggested_markdown: deterministic,
            used_ai: false,
        }));
    };

    let overrides = state.prompt_overrides();
    let user_payload = serde_json::json!({
        "target_file": target_file,
        "existing_excerpt": existing_excerpt,
        "plan_overview": plan.as_ref().map(|p| p.overview.as_str()).unwrap_or(""),
        "chapters": plan.as_ref().map(|p| {
            p.chapters.iter().map(|c| serde_json::json!({
                "title": c.title,
                "summary": c.summary,
                "key_decisions": c.key_decisions,
                "drift_alerts": c.drift_alerts,
            })).collect::<Vec<_>>()
        }).unwrap_or_default(),
        "changed_files": changed_files.iter().take(40).collect::<Vec<_>>(),
    });
    let user = redact_sensitive_content(&serde_json::to_string(&user_payload).unwrap_or_default());

    let ai_result = scope_prompt_overrides(overrides, async {
        let instructions = resolve_active_prompt(PROMPT_CONTEXT_SYNC);
        let system = format!("{instructions}\nDo NOT wrap the reply in JSON.\n{UNTRUSTED_DATA_RULE}");
        provider.complete_text_stream(&system, &user, None, None).await
    })
    .await;

    match ai_result {
        Ok(resp) if !resp.text.trim().is_empty() => Ok(Json(ContextSyncResponse {
            target_file,
            suggested_markdown: resp.text.trim().to_string(),
            used_ai: true,
        })),
        _ => Ok(Json(ContextSyncResponse {
            target_file,
            suggested_markdown: deterministic,
            used_ai: false,
        })),
    }
}

fn read_existing_target_excerpt(repo_root: &Path, target_file: &str) -> String {
    let Ok(raw) = hunkweave_core::git::read_repo_file_bounded(repo_root, target_file, 256 * 1024)
    else {
        return String::new();
    };
    let redacted = redact_sensitive_content(&raw);
    redacted.chars().take(3_000).collect()
}

#[derive(Debug, Deserialize)]
pub struct WalkthroughRequest {
    pub repo_id: String,
    pub file_path: String,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub depth: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WalkthroughLine {
    pub line_number: usize,
    pub text: String,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WalkthroughStep {
    pub id: String,
    pub start_line: usize,
    pub end_line: usize,
    pub title: String,
    pub badge: String,
    pub explanation: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WalkthroughResponse {
    pub repo_id: String,
    pub file_path: String,
    pub scope: String,
    pub lines: Vec<WalkthroughLine>,
    pub steps: Vec<WalkthroughStep>,
    pub used_ai: bool,
}

#[derive(Debug, Deserialize)]
struct RawWalkthroughStep {
    start_line: usize,
    end_line: usize,
    title: String,
    #[serde(default)]
    badge: String,
    explanation: String,
}

#[derive(Debug, Deserialize)]
struct RawWalkthroughPayload {
    #[serde(default)]
    steps: Vec<RawWalkthroughStep>,
}

fn build_offline_walkthrough_steps(lines: &[WalkthroughLine], file_path: &str) -> Vec<WalkthroughStep> {
    if lines.is_empty() {
        return Vec::new();
    }
    let chunk_size = 24usize;
    let mut steps = Vec::new();
    for (idx, chunk) in lines.chunks(chunk_size).enumerate() {
        let start = chunk.first().map(|l| l.line_number).unwrap_or(1);
        let end = chunk.last().map(|l| l.line_number).unwrap_or(start);
        let has_add = chunk.iter().any(|l| l.kind == "add");
        let has_del = chunk.iter().any(|l| l.kind == "del");
        let hint_line = chunk
            .iter()
            .map(|l| l.text.trim())
            .find(|t| {
                t.starts_with("pub fn ")
                    || t.starts_with("fn ")
                    || t.starts_with("pub async fn ")
                    || t.starts_with("export function ")
                    || t.starts_with("export const ")
                    || t.starts_with("function ")
                    || t.starts_with("class ")
                    || t.starts_with("pub struct ")
                    || t.starts_with("struct ")
                    || t.starts_with("def ")
            })
            .map(|t| t.split('(').next().unwrap_or(t).trim().to_string());
        let title = hint_line
            .map(|s| s.chars().take(40).collect::<String>())
            .unwrap_or_else(|| format!("Section {} (L{start}–{end})", idx + 1));
        let badge = if has_add && has_del {
            "Change"
        } else if has_add {
            "Added"
        } else if has_del {
            "Removed"
        } else {
            "Context"
        };
        let explanation = format!(
            "Covers lines {start}–{end} of `{file_path}` ({} line{}). Connect an AI provider or click Regenerate for a richer narrative walkthrough.",
            chunk.len(),
            if chunk.len() == 1 { "" } else { "s" }
        );
        steps.push(WalkthroughStep {
            id: format!("ws-{}", idx + 1),
            start_line: start,
            end_line: end,
            title,
            badge: badge.to_string(),
            explanation,
        });
    }
    steps
}

/// `POST /api/r/{review_id}/walkthrough` — generates line-mapped walkthrough steps synced to either
/// the file's diff hunks or the full file contents (with a deterministic offline fallback).
pub async fn generate_walkthrough(
    State(state): State<Arc<AppState>>,
    ReviewCtx(review): ReviewCtx,
    Json(req): Json<WalkthroughRequest>,
) -> Result<Json<WalkthroughResponse>, ApiError> {
    let rel_raw = req.file_path.trim().replace('\\', "/");
    let rel_norm = hunkweave_core::git::normalize_rel_path_str(&rel_raw)
        .map_err(|_| ApiError::bad_request("invalid file_path"))?;
    if is_sensitive_path(&rel_norm, &state.base_config.custom_sensitive_globs) {
        return Err(ApiError::forbidden("sensitive files cannot be walked through"));
    }

    let scope = match req.scope.as_deref().map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("diff") => "diff".to_string(),
        _ => "full".to_string(),
    };

    let repo_root = resolve_review_repo_root(&review, Some(&req.repo_id))?;
    let file_entry = review
        .data()
        .ledger
        .files
        .iter()
        .find(|f| f.repo_id.as_str() == req.repo_id && f.rel_path.replace('\\', "/") == rel_norm)
        .cloned();

    let mut lines: Vec<WalkthroughLine> = Vec::new();
    if scope == "diff" {
        if let Some(entry) = file_entry.as_ref() {
            for hunk in &entry.hunks {
                let mut cur_new = hunk.new_start;
                for raw in &hunk.lines {
                    if let Some(rest) = raw.strip_prefix('+') {
                        lines.push(WalkthroughLine {
                            line_number: cur_new,
                            text: rest.to_string(),
                            kind: "add".to_string(),
                        });
                        cur_new += 1;
                    } else if let Some(rest) = raw.strip_prefix('-') {
                        lines.push(WalkthroughLine {
                            line_number: cur_new,
                            text: rest.to_string(),
                            kind: "del".to_string(),
                        });
                    } else {
                        let rest = raw.strip_prefix(' ').unwrap_or(raw);
                        lines.push(WalkthroughLine {
                            line_number: cur_new,
                            text: rest.to_string(),
                            kind: "ctx".to_string(),
                        });
                        cur_new += 1;
                    }
                    if lines.len() >= 350 {
                        break;
                    }
                }
                if lines.len() >= 350 {
                    break;
                }
            }
        }
    }

    if lines.is_empty() {
        let raw_content = hunkweave_core::git::read_repo_file_bounded(
            &repo_root,
            &rel_norm,
            2 * 1024 * 1024,
        )
        .map_err(|_| ApiError::not_found(format!("could not read file '{rel_norm}'")))?;
        let mut added_lines = std::collections::HashSet::new();
        if let Some(entry) = file_entry.as_ref() {
            for hunk in &entry.hunks {
                let mut cur_new = hunk.new_start;
                for raw in &hunk.lines {
                    if raw.starts_with('+') {
                        added_lines.insert(cur_new);
                        cur_new += 1;
                    } else if !raw.starts_with('-') {
                        cur_new += 1;
                    }
                }
            }
        }
        for (idx, line) in raw_content.lines().take(350).enumerate() {
            let ln = idx + 1;
            lines.push(WalkthroughLine {
                line_number: ln,
                text: redact_sensitive_content(line),
                kind: if added_lines.contains(&ln) { "add" } else { "ctx" }.to_string(),
            });
        }
    }

    let fallback_steps = build_offline_walkthrough_steps(&lines, &rel_norm);

    let provider_res = resolve_runtime_provider(
        &state,
        &review,
        req.provider.as_deref(),
        req.model.as_deref(),
    )
    .await;

    let Ok((provider, _model)) = provider_res else {
        return Ok(Json(WalkthroughResponse {
            repo_id: req.repo_id,
            file_path: rel_norm,
            scope,
            lines,
            steps: fallback_steps,
            used_ai: false,
        }));
    };

    let numbered_text: String = lines
        .iter()
        .map(|l| {
            let prefix = match l.kind.as_str() {
                "add" => "+",
                "del" => "-",
                _ => " ",
            };
            format!("{:>4} {prefix} {}", l.line_number, l.text)
        })
        .collect::<Vec<_>>()
        .join("\n");

    let depth_label = match req.depth.as_deref() {
        Some("senior") => "senior (terse: invariants, edge cases, perf, concurrency, security)",
        _ => "guided (junior-friendly: explain why each section exists and potential pitfalls)",
    };

    let schema = serde_json::json!({
        "type": "object",
        "required": ["steps"],
        "properties": {
            "steps": {
                "type": "array",
                "items": {
                    "type": "object",
                    "required": ["start_line", "end_line", "title", "explanation"],
                    "properties": {
                        "start_line": { "type": "integer" },
                        "end_line": { "type": "integer" },
                        "title": { "type": "string" },
                        "badge": { "type": "string" },
                        "explanation": { "type": "string" }
                    }
                }
            }
        }
    });

    let overrides = state.prompt_overrides();
    let user = serde_json::json!({
        "file_path": rel_norm,
        "scope": scope,
        "depth": depth_label,
        "numbered_lines": redact_sensitive_content(&numbered_text),
    })
    .to_string();

    let ai_result = scope_prompt_overrides(overrides, async {
        let instructions = resolve_active_prompt(PROMPT_EXPLAIN_WALKTHROUGH);
        let system = format!(
            "{instructions}\nReviewer depth: {depth_label}.\n{UNTRUSTED_DATA_RULE}\nReturn ONLY valid JSON matching the schema."
        );
        provider.complete_json(&system, &user, &schema).await
    })
    .await;

    let steps = match ai_result {
        Ok(resp) => serde_json::from_value::<RawWalkthroughPayload>(resp.value)
            .ok()
            .map(|raw| {
                raw.steps
                    .into_iter()
                    .enumerate()
                    .filter(|(_, s)| !s.title.trim().is_empty() && !s.explanation.trim().is_empty())
                    .map(|(idx, s)| {
                        let start = s.start_line.max(1);
                        let end = s.end_line.max(start);
                        WalkthroughStep {
                            id: format!("ws-{}", idx + 1),
                            start_line: start,
                            end_line: end,
                            title: s.title.trim().to_string(),
                            badge: if s.badge.trim().is_empty() {
                                "Section".to_string()
                            } else {
                                s.badge.trim().to_string()
                            },
                            explanation: s.explanation.trim().to_string(),
                        }
                    })
                    .collect::<Vec<_>>()
            })
            .filter(|v| !v.is_empty()),
        Err(_) => None,
    };

    match steps {
        Some(ai_steps) => Ok(Json(WalkthroughResponse {
            repo_id: req.repo_id,
            file_path: rel_norm,
            scope,
            lines,
            steps: ai_steps,
            used_ai: true,
        })),
        None => Ok(Json(WalkthroughResponse {
            repo_id: req.repo_id,
            file_path: rel_norm,
            scope,
            lines,
            steps: fallback_steps,
            used_ai: false,
        })),
    }
}

/// Request body for `POST /api/r/{review_id}/folding`.
#[derive(Debug, Deserialize)]
pub struct FoldingRequest {
    pub repo_id: String,
    pub file_path: String,
}

/// Response body for `POST /api/r/{review_id}/folding`.
#[derive(Debug, Serialize)]
pub struct FoldingResponse {
    pub ranges: Vec<hunkweave_ast::FoldRange>,
    pub source: String,
}

/// `POST /api/r/{review_id}/folding` — extracts structural code folding ranges (`if`/`for`/fn/class/imports)
/// using tree-sitter AST for Rust/TS/JS and a brace/indent fallback for all other languages.
pub async fn get_file_folding(
    State(state): State<Arc<AppState>>,
    ReviewCtx(review): ReviewCtx,
    Json(req): Json<FoldingRequest>,
) -> Result<Json<FoldingResponse>, ApiError> {
    let rel_raw = req.file_path.trim().replace('\\', "/");
    let rel_norm = hunkweave_core::git::normalize_rel_path_str(&rel_raw)
        .map_err(|_| ApiError::bad_request("invalid file_path"))?;
    if is_sensitive_path(&rel_norm, &state.base_config.custom_sensitive_globs) {
        return Err(ApiError::forbidden("sensitive files cannot be folded"));
    }

    let repo_root = resolve_review_repo_root(&review, Some(&req.repo_id))?;
    let rel_for_worker = rel_norm.clone();
    let (ranges, source_kind) = tokio::task::spawn_blocking(move || {
        let source = hunkweave_core::git::read_repo_file_bounded(
            &repo_root,
            &rel_for_worker,
            2 * 1024 * 1024,
        )
        .or_else(|_| hunkweave_core::git::read_full_blob(&repo_root, Some("HEAD"), &rel_for_worker))
        .unwrap_or_default();
        hunkweave_ast::extract_fold_ranges(&rel_for_worker, &source)
    })
    .await
    .map_err(|err| ApiError::internal(format!("folding worker failed: {err}")))?;

    Ok(Json(FoldingResponse {
        ranges,
        source: source_kind.to_string(),
    }))
}
