use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::Json;
use axum::extract::{Query, State};
use revbook_ai::prompts::{
    PROMPT_CONTEXT_SYNC, PROMPT_EXPLAIN_WALKTHROUGH, resolve_active_prompt, scope_prompt_overrides,
};
use revbook_ai::provider::UNTRUSTED_DATA_RULE;
use revbook_ast::{RepoMap, extract_repo_map_with_globs};
use revbook_core::context::{RepoContextHealth, scan_repo_context};
use revbook_core::noise::{is_sensitive_path, redact_sensitive_content};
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

fn resolve_review_repo(
    review: &crate::review::Review,
    repo_id: Option<&str>,
) -> Result<(PathBuf, revbook_core::git::DiffScope), ApiError> {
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
    Ok((repo.root.clone(), repo.scope.clone()))
}

fn resolve_review_repo_root(review: &crate::review::Review, repo_id: Option<&str>) -> Result<PathBuf, ApiError> {
    resolve_review_repo(review, repo_id).map(|(root, _)| root)
}

/// Reads a reviewed file from its exact scope head commit blob (preserving historical paths),
/// falling back to the working tree, git rename chain, and base commit blob.
fn read_review_file_content(
    repo_root: &Path,
    repo_scope: &revbook_core::git::DiffScope,
    rel_path: &str,
    old_path: Option<&str>,
) -> Result<String, revbook_core::CoreError> {
    const MAX_BYTES: u64 = 2 * 1024 * 1024;
    let endpoints = revbook_core::git::resolve_scope_endpoints(repo_root, repo_scope).ok();
    let head_ref = endpoints.as_ref().and_then(|e| e.head_ref.as_deref());
    let base_ref = endpoints.as_ref().and_then(|e| e.base_ref.as_deref());

    if let Some(head_rev) = head_ref {
        if let Ok(content) = revbook_core::git::read_full_blob(repo_root, Some(head_rev), rel_path) {
            return Ok(content);
        }
        if let Ok(content) = revbook_core::git::read_repo_file_bounded(repo_root, rel_path, MAX_BYTES) {
            return Ok(content);
        }
        if let Some(renamed) = revbook_core::git::resolve_renamed_repo_path(repo_root, rel_path)
            && let Ok(content) =
                revbook_core::git::read_repo_file_bounded(repo_root, &renamed, MAX_BYTES)
        {
            return Ok(content);
        }
        if let Some(base_rev) = base_ref
            && let Ok(content) = revbook_core::git::read_full_blob(
                repo_root,
                Some(base_rev),
                old_path.unwrap_or(rel_path),
            )
        {
            return Ok(content);
        }
        Err(revbook_core::CoreError::NotFound(format!(
            "file not found: {rel_path}"
        )))
    } else {
        if let Ok(content) = revbook_core::git::read_repo_file_bounded(repo_root, rel_path, MAX_BYTES) {
            return Ok(content);
        }
        if let Some(renamed) = revbook_core::git::resolve_renamed_repo_path(repo_root, rel_path)
            && let Ok(content) =
                revbook_core::git::read_repo_file_bounded(repo_root, &renamed, MAX_BYTES)
        {
            return Ok(content);
        }
        if let Ok(content) = revbook_core::git::read_full_blob(repo_root, Some("HEAD"), rel_path) {
            return Ok(content);
        }
        if let Some(base_rev) = base_ref
            && let Ok(content) = revbook_core::git::read_full_blob(
                repo_root,
                Some(base_rev),
                old_path.unwrap_or(rel_path),
            )
        {
            return Ok(content);
        }
        Err(revbook_core::CoreError::NotFound(format!(
            "file not found: {rel_path}"
        )))
    }
}

/// `GET /api/r/{review_id}/repo-map` — Living Codebase Map for a review's repository.
pub async fn get_review_repo_map(
    State(state): State<Arc<AppState>>,
    ReviewCtx(review): ReviewCtx,
    Query(query): Query<ReviewRepoQuery>,
) -> Result<Json<RepoMap>, ApiError> {
    let root = resolve_review_repo_root(&review, query.repo_id.as_deref())?;
    let globs = state.base_config.custom_sensitive_globs.clone();
    let map = tokio::task::spawn_blocking(move || extract_repo_map_with_globs(&root, 2_500, &globs))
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
    let map = tokio::task::spawn_blocking(move || extract_repo_map_with_globs(&root, 2_500, &globs))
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
    match revbook_core::git::normalize_rel_path_str(&norm) {
        Ok(clean) if !is_sensitive_path(&clean, custom_sensitive_globs) => clean,
        _ => "AGENTS.md".to_string(),
    }
}

fn build_deterministic_context_draft(
    target_file: &str,
    plan: Option<&revbook_core::types::ReviewPlan>,
    changed_files: &[String],
) -> String {
    let mut out = format!("## Recent Architecture & Review Updates ({target_file})\n\n");
    if let Some(plan) = plan {
        out.push_str(&format!("**Overview:** {}\n\n", plan.overview.trim()));
        if !plan.chapters.is_empty() {
            out.push_str("### Key Chapters\n");
            for ch in plan.chapters.iter().filter(|c| c.kind == revbook_core::types::ChapterKind::Feature) {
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
    let drift_store = review.store.clone();
    let drift_root = repo_root.clone();
    let drift_target = target_file.clone();
    let drift_globs: Vec<String> = review
        .selection()
        .exclude_globs
        .iter()
        .chain(state.base_config.custom_sensitive_globs.iter())
        .cloned()
        .collect();
    let confirmed_drift = tokio::task::spawn_blocking(move || {
        let _ = revbook_ast::sync_repo_index(&drift_store, &drift_root, &drift_globs);
        revbook_ast::check_doc_drift(&drift_store, &drift_root, &[drift_target])
            .map(|r| r.findings)
            .unwrap_or_default()
    })
    .await
    .unwrap_or_default();

    let provider_res = resolve_runtime_provider(
        &state,
        &review,
        req.provider.as_deref(),
        req.model.as_deref(),
        None,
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
        "confirmed_doc_drift": confirmed_drift,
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
    let Ok(raw) = revbook_core::git::read_repo_file_bounded(repo_root, target_file, 256 * 1024)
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WalkthroughResponse {
    pub repo_id: String,
    pub file_path: String,
    pub scope: String,
    pub lines: Vec<WalkthroughLine>,
    pub steps: Vec<WalkthroughStep>,
    pub used_ai: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mermaid_sequence: Option<String>,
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
            file_path: None,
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
    let rel_norm = revbook_core::git::normalize_rel_path_str(&rel_raw)
        .map_err(|_| ApiError::bad_request("invalid file_path"))?;
    if is_sensitive_path(&rel_norm, &state.base_config.custom_sensitive_globs) {
        return Err(ApiError::forbidden("sensitive files cannot be walked through"));
    }

    let scope = match req.scope.as_deref().map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("diff") => "diff".to_string(),
        Some("trace") => "trace".to_string(),
        _ => "full".to_string(),
    };

    let (repo_root, repo_scope) = resolve_review_repo(&review, Some(&req.repo_id))?;

    if scope == "trace" {
        let trace_store = review.store.clone();
        let trace_root = repo_root.clone();
        let trace_file = rel_norm.clone();
        let trace_globs: Vec<String> = review
            .selection()
            .exclude_globs
            .iter()
            .chain(state.base_config.custom_sensitive_globs.iter())
            .cloned()
            .collect();
        let trace = tokio::task::spawn_blocking(move || {
            let _ = revbook_ast::sync_repo_index(&trace_store, &trace_root, &trace_globs)?;
            let effective_file = if trace_root.join(&trace_file).is_file() {
                trace_file
            } else {
                revbook_core::git::resolve_renamed_repo_path(&trace_root, &trace_file)
                    .unwrap_or(trace_file)
            };
            revbook_ast::trace_execution_flow(&trace_store, &trace_root, &effective_file, 6)
        })
        .await
        .map_err(|err| ApiError::internal(format!("trace flow worker failed: {err}")))??;
        let steps = trace
            .steps
            .into_iter()
            .map(|s| WalkthroughStep {
                id: s.id,
                start_line: s.start_line,
                end_line: s.end_line,
                title: s.title,
                badge: s.badge,
                explanation: s.explanation,
                file_path: Some(s.file_path),
            })
            .collect();
        return Ok(Json(WalkthroughResponse {
            repo_id: req.repo_id,
            file_path: rel_norm,
            scope,
            lines: Vec::new(),
            steps,
            used_ai: false,
            mermaid_sequence: Some(trace.mermaid_sequence),
        }));
    }
    let file_entry = review
        .data()
        .ledger
        .files
        .iter()
        .find(|f| f.repo_id.as_str() == req.repo_id && f.rel_path.replace('\\', "/") == rel_norm)
        .cloned();

    let mut lines: Vec<WalkthroughLine> = Vec::new();
    if scope == "diff"
        && let Some(entry) = file_entry.as_ref()
    {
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

    if lines.is_empty() {
        let read_root = repo_root.clone();
        let read_scope = repo_scope.clone();
        let read_rel = rel_norm.clone();
        let read_old = file_entry.as_ref().and_then(|f| f.old_path.clone());
        let raw_content = tokio::task::spawn_blocking(move || {
            read_review_file_content(&read_root, &read_scope, &read_rel, read_old.as_deref())
        })
        .await
        .map_err(|err| ApiError::internal(format!("walkthrough file read failed: {err}")))?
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
        None,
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
            mermaid_sequence: None,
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
                            file_path: None,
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
            mermaid_sequence: None,
        })),
        None => Ok(Json(WalkthroughResponse {
            repo_id: req.repo_id,
            file_path: rel_norm,
            scope,
            lines,
            steps: fallback_steps,
            used_ai: false,
            mermaid_sequence: None,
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
    pub ranges: Vec<revbook_ast::FoldRange>,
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
    let rel_norm = revbook_core::git::normalize_rel_path_str(&rel_raw)
        .map_err(|_| ApiError::bad_request("invalid file_path"))?;
    if is_sensitive_path(&rel_norm, &state.base_config.custom_sensitive_globs) {
        return Err(ApiError::forbidden("sensitive files cannot be folded"));
    }

    let (repo_root, repo_scope) = resolve_review_repo(&review, Some(&req.repo_id))?;
    let rel_for_worker = rel_norm.clone();
    let (ranges, source_kind) = tokio::task::spawn_blocking(move || {
        let source = read_review_file_content(&repo_root, &repo_scope, &rel_for_worker, None)
            .unwrap_or_default();
        revbook_ast::extract_fold_ranges(&rel_for_worker, &source)
    })
    .await
    .map_err(|err| ApiError::internal(format!("folding worker failed: {err}")))?;

    Ok(Json(FoldingResponse {
        ranges,
        source: source_kind.to_string(),
    }))
}

/// Request body for `POST /api/r/{review_id}/context/hydrate`.
#[derive(Debug, Deserialize)]
pub struct HydrateContextRequest {
    pub repo_id: String,
    pub file_path: String,
    #[serde(default)]
    pub selected_text: String,
    #[serde(default)]
    pub symbol_query: Option<String>,
    #[serde(default)]
    pub exclude_ids: Vec<String>,
    #[serde(default)]
    pub budget_tokens: Option<usize>,
}

/// Response body for `POST /api/r/{review_id}/context/hydrate`.
#[derive(Debug, Serialize)]
pub struct HydrateContextResponse {
    pub symbols: Vec<revbook_ai::HydratedContextItem>,
    pub skipped_sensitive: usize,
    pub budget_tokens: usize,
    pub used_tokens: usize,
}

/// `POST /api/r/{review_id}/context/hydrate` — resolves out-of-diff callee/type definitions
/// via local tree-sitter AST + fallback matching under a token budget, skipping sensitive files.
pub async fn hydrate_context(
    State(state): State<Arc<AppState>>,
    ReviewCtx(review): ReviewCtx,
    Json(req): Json<HydrateContextRequest>,
) -> Result<Json<HydrateContextResponse>, ApiError> {
    let rel_raw = req.file_path.trim().replace('\\', "/");
    let rel_norm = revbook_core::git::normalize_rel_path_str(&rel_raw)
        .map_err(|_| ApiError::bad_request("invalid file_path"))?;
    let budget = req
        .budget_tokens
        .unwrap_or(revbook_ast::DEFAULT_HYDRATE_BUDGET_TOKENS)
        .clamp(120, 4_000);

    if is_sensitive_path(&rel_norm, &state.base_config.custom_sensitive_globs) {
        return Ok(Json(HydrateContextResponse {
            symbols: Vec::new(),
            skipped_sensitive: 1,
            budget_tokens: budget,
            used_tokens: 0,
        }));
    }

    let repo_root = resolve_review_repo_root(&review, Some(&req.repo_id))?;
    let exclude_globs: Vec<String> = review
        .selection()
        .exclude_globs
        .iter()
        .chain(state.base_config.custom_sensitive_globs.iter())
        .cloned()
        .collect();
    let exclude_ids: std::collections::HashSet<String> =
        req.exclude_ids.into_iter().collect();
    let selected_text = req.selected_text;
    let symbol_query = req.symbol_query;

    let result = tokio::task::spawn_blocking(move || {
        if let Some(query) = symbol_query.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            revbook_ast::lookup_symbol_definition_ast(&repo_root, query, &exclude_globs)
        } else {
            let effective_rel = if repo_root.join(&rel_norm).is_file() {
                rel_norm
            } else {
                revbook_core::git::resolve_renamed_repo_path(&repo_root, &rel_norm)
                    .unwrap_or(rel_norm)
            };
            let candidates = revbook_ast::extract_referenced_identifiers(&selected_text, 16);
            revbook_ast::hydrate_symbols_ast(
                &repo_root,
                &effective_rel,
                &candidates,
                &exclude_globs,
                budget,
            )
        }
    })
    .await
    .map_err(|err| ApiError::internal(format!("context hydration worker failed: {err}")))?;

    let symbols: Vec<revbook_ai::HydratedContextItem> = result
        .symbols
        .into_iter()
        .filter(|sym| !exclude_ids.contains(&sym.id))
        .map(|sym| revbook_ai::HydratedContextItem {
            id: sym.id,
            name: sym.name,
            kind: sym.kind,
            file_path: sym.file_path,
            start_line: sym.start_line,
            end_line: sym.end_line,
            source: sym.source,
            snippet: sym.snippet,
            est_tokens: sym.est_tokens,
        })
        .collect();
    let used_tokens = symbols.iter().map(|s| s.est_tokens).sum();

    Ok(Json(HydrateContextResponse {
        symbols,
        skipped_sensitive: result.skipped_sensitive,
        budget_tokens: result.budget_tokens,
        used_tokens,
    }))
}

/// `POST /api/r/{review_id}/index/sync` — incrementally synchronizes a review repo's SQLite index.
pub async fn sync_review_index(
    State(state): State<Arc<AppState>>,
    ReviewCtx(review): ReviewCtx,
    Query(query): Query<ReviewRepoQuery>,
) -> Result<Json<revbook_ast::IndexSyncReport>, ApiError> {
    let repo_root = resolve_review_repo_root(&review, query.repo_id.as_deref())?;
    let store = review.store.clone();
    let globs: Vec<String> = review
        .selection()
        .exclude_globs
        .iter()
        .chain(state.base_config.custom_sensitive_globs.iter())
        .cloned()
        .collect();
    let report = tokio::task::spawn_blocking(move || {
        revbook_ast::sync_repo_index(&store, &repo_root, &globs)
    })
    .await
    .map_err(|err| ApiError::internal(format!("index sync worker failed: {err}")))??;
    Ok(Json(report))
}

/// `POST /api/start/index/sync?path=...` — incrementally synchronizes a repo from the Start Screen.
pub async fn sync_start_index(
    State(state): State<Arc<AppState>>,
    Query(query): Query<StartRepoPathQuery>,
) -> Result<Json<revbook_ast::IndexSyncReport>, ApiError> {
    let repo_root = validate_start_repo_path(&query.path)?;
    let store = state.store.clone();
    let globs = state.base_config.custom_sensitive_globs.clone();
    let report = tokio::task::spawn_blocking(move || {
        revbook_ast::sync_repo_index(&store, &repo_root, &globs)
    })
    .await
    .map_err(|err| ApiError::internal(format!("index sync worker failed: {err}")))??;
    Ok(Json(report))
}

/// `GET /api/r/{review_id}/context/drift` — deterministic 0-LLM-token doc drift check against SQLite index.
pub async fn get_review_doc_drift(
    State(state): State<Arc<AppState>>,
    ReviewCtx(review): ReviewCtx,
    Query(query): Query<ReviewRepoQuery>,
) -> Result<Json<revbook_ast::DocDriftReport>, ApiError> {
    let repo_root = resolve_review_repo_root(&review, query.repo_id.as_deref())?;
    let store = review.store.clone();
    let globs: Vec<String> = review
        .selection()
        .exclude_globs
        .iter()
        .chain(state.base_config.custom_sensitive_globs.iter())
        .cloned()
        .collect();
    let report = tokio::task::spawn_blocking(move || {
        let _ = revbook_ast::sync_repo_index(&store, &repo_root, &globs)?;
        let health = scan_repo_context(&repo_root);
        let doc_paths: Vec<String> = health
            .files
            .into_iter()
            .filter(|f| f.kind != "ignore")
            .map(|f| f.rel_path)
            .collect();
        revbook_ast::check_doc_drift(&store, &repo_root, &doc_paths)
    })
    .await
    .map_err(|err| ApiError::internal(format!("doc drift worker failed: {err}")))??;
    Ok(Json(report))
}

/// `GET /api/start/context/drift?path=...` — deterministic 0-LLM-token doc drift check from Start Screen.
pub async fn get_start_doc_drift(
    State(state): State<Arc<AppState>>,
    Query(query): Query<StartRepoPathQuery>,
) -> Result<Json<revbook_ast::DocDriftReport>, ApiError> {
    let repo_root = validate_start_repo_path(&query.path)?;
    let store = state.store.clone();
    let globs = state.base_config.custom_sensitive_globs.clone();
    let report = tokio::task::spawn_blocking(move || {
        let _ = revbook_ast::sync_repo_index(&store, &repo_root, &globs)?;
        let health = scan_repo_context(&repo_root);
        let doc_paths: Vec<String> = health
            .files
            .into_iter()
            .filter(|f| f.kind != "ignore")
            .map(|f| f.rel_path)
            .collect();
        revbook_ast::check_doc_drift(&store, &repo_root, &doc_paths)
    })
    .await
    .map_err(|err| ApiError::internal(format!("doc drift worker failed: {err}")))??;
    Ok(Json(report))
}

/// One external-caller reference outside the active review diff.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ExternalCallerSite {
    pub repo_id: String,
    pub file_path: String,
    pub line: usize,
    pub snippet: String,
}

/// External callers grouped by modified symbol name (NR-016 Phase 2 Blast Radius).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ExternalCallerGroup {
    pub symbol: String,
    pub repo_id: String,
    pub defined_in: String,
    pub callers: Vec<ExternalCallerSite>,
}

/// Response body for `GET /api/r/{review_id}/blast-radius`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BlastRadiusResponse {
    pub groups: Vec<ExternalCallerGroup>,
    pub total_external_callers: usize,
    pub index_stats: revbook_core::store::RepoIndexStats,
}

/// `GET /api/r/{review_id}/blast-radius` — finds callers outside this diff for symbols
/// modified in the review's hunks using the incremental SQLite index.
pub async fn get_blast_radius(
    State(state): State<Arc<AppState>>,
    ReviewCtx(review): ReviewCtx,
) -> Result<Json<BlastRadiusResponse>, ApiError> {
    let data = review.data();
    let store = review.store.clone();
    let globs: Vec<String> = review
        .selection()
        .exclude_globs
        .iter()
        .chain(state.base_config.custom_sensitive_globs.iter())
        .cloned()
        .collect();

    let resp = tokio::task::spawn_blocking(move || -> Result<BlastRadiusResponse, revbook_core::types::CoreError> {
        let mut groups = Vec::new();
        let mut total_external_callers = 0usize;
        let mut agg_stats = revbook_core::store::RepoIndexStats::default();

        for repo in &data.repos {
            let sync = revbook_ast::sync_repo_index(&store, &repo.root, &globs)?;
            agg_stats.total_files += sync.total_files;
            agg_stats.total_defs += sync.total_defs;
            agg_stats.total_refs += sync.total_refs;
            for l in sync.languages {
                if !agg_stats.languages.contains(&l) {
                    agg_stats.languages.push(l);
                }
            }
            let repo_key = revbook_ast::normalize_repo_key(&repo.root);
            let diff_files: std::collections::HashSet<String> = data
                .ledger
                .files
                .iter()
                .filter(|f| f.repo_id.as_str() == repo.repo_id)
                .map(|f| f.rel_path.replace('\\', "/"))
                .collect();

            // Collect unique modified symbol names from hunk context hints.
            let mut symbol_origin: std::collections::HashMap<String, String> =
                std::collections::HashMap::new();
            let mut ordered_symbols = Vec::new();
            for file in data
                .ledger
                .files
                .iter()
                .filter(|f| f.repo_id.as_str() == repo.repo_id && !f.is_sensitive)
            {
                for hunk in &file.hunks {
                    if let Some(hint) = hunk.context_hint.as_deref()
                        && let Some(ident) = revbook_ast::extract_symbol_identifier(hint)
                        && ident.len() >= 3
                        && !symbol_origin.contains_key(&ident)
                    {
                        symbol_origin.insert(ident.clone(), file.rel_path.clone());
                        ordered_symbols.push(ident);
                    }
                }
            }
            ordered_symbols.truncate(40);
            if ordered_symbols.is_empty() {
                continue;
            }
            let callers = store.find_external_callers(&repo_key, &ordered_symbols, &diff_files, 120)?;
            let mut by_symbol: std::collections::HashMap<String, Vec<ExternalCallerSite>> =
                std::collections::HashMap::new();
            for c in callers {
                total_external_callers += 1;
                by_symbol
                    .entry(c.symbol)
                    .or_default()
                    .push(ExternalCallerSite {
                        repo_id: repo.repo_id.clone(),
                        file_path: c.rel_path,
                        line: c.line,
                        snippet: c.snippet,
                    });
            }
            for sym in ordered_symbols {
                if let Some(mut sites) = by_symbol.remove(&sym) {
                    sites.truncate(12);
                    let defined_in = symbol_origin.remove(&sym).unwrap_or_default();
                    groups.push(ExternalCallerGroup {
                        symbol: sym,
                        repo_id: repo.repo_id.clone(),
                        defined_in,
                        callers: sites,
                    });
                }
            }
        }
        agg_stats.languages.sort();
        Ok(BlastRadiusResponse {
            groups,
            total_external_callers,
            index_stats: agg_stats,
        })
    })
    .await
    .map_err(|err| ApiError::internal(format!("blast radius worker failed: {err}")))??;

    Ok(Json(resp))
}

/// Request body for `POST /api/start/explore/preview`.
#[derive(Debug, Deserialize)]
pub struct ExplorePreviewRequest {
    pub repo_path: String,
    #[serde(default)]
    pub focus_prefix: Option<String>,
    #[serde(default)]
    pub preset: Option<String>,
}

/// Request body for `POST /api/start/explore/locate`.
#[derive(Debug, Deserialize)]
pub struct ExploreLocateRequest {
    pub repo_path: String,
    pub query: String,
}

/// Request body for `POST /api/start/explore/start`.
#[derive(Debug, Deserialize)]
pub struct ExploreStartRequest {
    pub repo_path: String,
    #[serde(default)]
    pub focus_prefix: Option<String>,
    #[serde(default)]
    pub preset: Option<String>,
    #[serde(default)]
    pub strategy: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
}

/// Response body for `POST /api/start/explore/start`.
#[derive(Debug, Serialize)]
pub struct ExploreStartResponse {
    pub review_id: String,
    pub tour: revbook_ast::ArchitecturalTour,
}

/// `POST /api/start/explore/preview` — builds an Architectural Tour preview with zero git diff required.
pub async fn preview_explore(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ExplorePreviewRequest>,
) -> Result<Json<revbook_ast::ArchitecturalTour>, ApiError> {
    let repo_root = validate_start_repo_path(&req.repo_path)?;
    let store = state.store.clone();
    let globs = state.base_config.custom_sensitive_globs.clone();
    let focus = req.focus_prefix;
    let preset = req.preset.unwrap_or_else(|| "arch".to_string());
    let tour = tokio::task::spawn_blocking(move || {
        revbook_ast::build_architectural_tour(&store, &repo_root, focus.as_deref(), &preset, &globs)
    })
    .await
    .map_err(|err| ApiError::internal(format!("explore preview worker failed: {err}")))??;
    Ok(Json(tour))
}

/// `POST /api/start/explore/locate` — ranks matching source files, tests, and similar commits for a task query.
pub async fn locate_explore_task(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ExploreLocateRequest>,
) -> Result<Json<revbook_ast::TaskLocateResponse>, ApiError> {
    let repo_root = validate_start_repo_path(&req.repo_path)?;
    let store = state.store.clone();
    let globs = state.base_config.custom_sensitive_globs.clone();
    let query = req.query;
    let res = tokio::task::spawn_blocking(move || {
        revbook_ast::locate_task_files(&store, &repo_root, &query, &globs)
    })
    .await
    .map_err(|err| ApiError::internal(format!("task locator worker failed: {err}")))??;
    Ok(Json(res))
}

/// `POST /api/start/explore/start` — opens an Explore Codebase session as a non-breaking `context_only` review.
pub async fn start_explore(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ExploreStartRequest>,
) -> Result<Json<ExploreStartResponse>, ApiError> {
    let repo_root = validate_start_repo_path(&req.repo_path)?;
    let store = state.store.clone();
    let globs = state.base_config.custom_sensitive_globs.clone();
    let focus = req.focus_prefix;
    let preset = req.preset.unwrap_or_else(|| "arch".to_string());
    let root_for_files = repo_root.clone();

    let (tour, context_items) = tokio::task::spawn_blocking(
        move || -> Result<(revbook_ast::ArchitecturalTour, Vec<revbook_core::selection::ReviewContextItem>), revbook_core::types::CoreError> {
            let tour = revbook_ast::build_architectural_tour(
                &store,
                &repo_root,
                focus.as_deref(),
                &preset,
                &globs,
            )?;
            let mut items = Vec::new();
            for rel in tour.selected_files.iter().take(14) {
                if is_sensitive_path(rel, &globs) {
                    continue;
                }
                let Ok(content) = revbook_core::git::read_repo_file_bounded(&root_for_files, rel, 120 * 1024) else {
                    continue;
                };
                if content.trim().is_empty() {
                    continue;
                }
                items.push(revbook_core::selection::ReviewContextItem {
                    name: rel.clone(),
                    content: redact_sensitive_content(&content),
                });
            }
            Ok((tour, items))
        },
    )
    .await
    .map_err(|err| ApiError::internal(format!("explore start worker failed: {err}")))??;

    if context_items.is_empty() {
        return Err(ApiError::bad_request(
            "no readable non-sensitive source files found for this scope",
        ));
    }

    let intent = Some(format!(
        "Explore Codebase ({}): {} — {}",
        tour.preset,
        tour.repo_name,
        tour.focus_prefix.as_deref().unwrap_or("entire repository")
    ));
    let start_req = crate::start::StartRequest {
        repos: Vec::new(),
        prs: Vec::new(),
        options: crate::start::StartOptions {
            spec_paths: Vec::new(),
            intent,
            strategy: "none".to_string(),
            provider: req.provider,
            model: req.model,
            effort: req.effort,
            exclude_globs: Vec::new(),
        },
        context_items,
        group_id: None,
        fingerprint: None,
    };
    let Json(started) = crate::start::start_review(State(state), Json(start_req)).await?;
    Ok(Json(ExploreStartResponse {
        review_id: started.review_id,
        tour,
    }))
}
