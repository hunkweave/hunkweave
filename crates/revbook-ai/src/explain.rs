use std::fmt::Write as _;

use revbook_core::git::{
    RepoInput, head_ref_for_scope, normalize_rel_path_str, read_file_context,
    resolve_renamed_repo_path,
};
use revbook_core::noise::{
    contains_sensitive_content, is_sensitive_path, redact_sensitive_content,
};
use revbook_core::sanitize::sanitize_explain_html;
use revbook_core::store::StateStore;
use revbook_core::types::{
    CoreError, ExplainMode, ExplainPayload, FileEntry, FileStatus, HunkLedger,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::prompts::{
    PROMPT_EXPLAIN_ASK_CHAT, PROMPT_EXPLAIN_DIAGRAM, PROMPT_EXPLAIN_FILE_SUMMARY,
    PROMPT_EXPLAIN_INTERACTIVE_HTML, PROMPT_EXPLAIN_WORKED_EXAMPLE, resolve_active_prompt,
};
use crate::provider::{
    AiError, AiProvider, AiUsage, ProgressCallback, TextDeltaCallback, UNTRUSTED_DATA_RULE,
};

const EXPLAIN_CONTEXT_RADIUS: usize = 150;
const EXPLAIN_HYDRATED_CONTEXT_RADIUS: usize = 80;
const MAX_HYDRATED_ITEMS: usize = 8;
const MAX_HYDRATED_SNIPPET_CHARS: usize = 1_600;
const MAX_HYDRATED_TOTAL_CHARS: usize = 6_000;
const MAX_SELECTED_TEXT_CHARS: usize = 20_000;
const MAX_CONTEXT_LINE_CHARS: usize = 400;
const MAX_SYMBOL_NAME_CHARS: usize = 200;
const MAX_CHAPTER_SUMMARY_CHARS: usize = 2_000;
const MAX_QUESTION_CHARS: usize = 2_000;
const MAX_PRIOR_MARKDOWN_CHARS: usize = 12_000;
const MAX_PRIOR_MERMAID_CHARS: usize = 8_000;
const MAX_PRIOR_HTML_CHARS: usize = 16_000;
const MAX_SUMMARY_HUNK_LINES: usize = 160;
const MAX_CHAT_HISTORY_TURNS: usize = 20;
const MAX_CHAT_MESSAGE_CHARS: usize = 8_000;

/// External symbol definition hydrated into Explain / Ask / Summary prompts.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct HydratedContextItem {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub file_path: String,
    pub start_line: usize,
    pub end_line: usize,
    #[serde(default)]
    pub source: String,
    pub snippet: String,
    #[serde(default)]
    pub est_tokens: usize,
}

/// Request parameters for on-demand Explain Selection.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct ExplainRequest {
    pub repo_id: String,
    pub file_path: String,
    #[serde(default)]
    pub content_hash: Option<String>,
    pub start_line: usize,
    pub end_line: usize,
    pub selected_text: String,
    #[serde(default)]
    pub mode: ExplainMode,
    #[serde(default)]
    pub chapter_summary: Option<String>,
    #[serde(default)]
    pub symbol_name: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default)]
    pub question: Option<String>,
    #[serde(default)]
    pub follow_up: Option<String>,
    #[serde(default)]
    pub prior_markdown: Option<String>,
    #[serde(default)]
    pub prior_mermaid: Option<String>,
    #[serde(default)]
    pub prior_html: Option<String>,
    #[serde(default)]
    pub refresh: bool,
    #[serde(default)]
    pub depth: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hydrated_context: Vec<HydratedContextItem>,
}

/// Request parameters for an on-demand per-file context summary.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct FileSummaryRequest {
    pub repo_id: String,
    pub file_path: String,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default)]
    pub refresh: bool,
    #[serde(default)]
    pub depth: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hydrated_context: Vec<HydratedContextItem>,
}

/// One conversational turn in an `Ask` mode snippet chat.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

/// Request payload for multi-turn streaming `Ask` chat about a code snippet.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct AskChatRequest {
    pub repo_id: String,
    pub file_path: String,
    #[serde(default)]
    pub content_hash: Option<String>,
    pub start_line: usize,
    pub end_line: usize,
    pub selected_text: String,
    #[serde(default)]
    pub chapter_summary: Option<String>,
    #[serde(default)]
    pub symbol_name: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default)]
    pub messages: Vec<ChatMessage>,
    #[serde(default)]
    pub depth: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hydrated_context: Vec<HydratedContextItem>,
}

/// Final response + usage metadata returned at the end of a streaming `Ask` chat turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AskChatResponse {
    pub reply: String,
    pub usage: AiUsage,
    pub provider: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

/// Compact context paragraph generated on demand for one changed file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileSummaryResponse {
    pub summary: String,
    pub cached: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<AiUsage>,
}

#[derive(Debug, Deserialize)]
struct RawFileSummaryResponse {
    #[serde(default)]
    summary: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawExplainResponse {
    #[serde(default)]
    format: Option<ExplainMode>,
    #[serde(default)]
    markdown: Option<String>,
    #[serde(default)]
    mermaid: Option<String>,
    #[serde(default)]
    html: Option<String>,
}

/// Generates (or loads from SQLite `explain_cache`) an explanation for a selected code range.
pub async fn generate_explanation(
    req: &ExplainRequest,
    ledger: &HunkLedger,
    repos: &[RepoInput],
    provider: &dyn AiProvider,
    model_name: &str,
    store: &StateStore,
) -> Result<ExplainPayload, AiError> {
    generate_explanation_with_progress(req, ledger, repos, provider, model_name, store, None).await
}

/// Streaming-progress variant of [`generate_explanation`].
///
/// Refuses sensitive files (`file.is_sensitive == true`) before reading contents or calling `provider`.
/// Assembles `±150` lines of context around the selection from the head/working-tree side, invokes
/// `provider.complete_json_with_progress`, runs `sanitize_explain_html` on any HTML payload, and caches the result.
pub async fn generate_explanation_with_progress(
    req: &ExplainRequest,
    ledger: &HunkLedger,
    repos: &[RepoInput],
    provider: &dyn AiProvider,
    model_name: &str,
    store: &StateStore,
    on_progress: Option<ProgressCallback>,
) -> Result<ExplainPayload, AiError> {
    generate_explanation_streaming(
        req,
        ledger,
        repos,
        provider,
        model_name,
        store,
        on_progress,
        None,
    )
    .await
}

/// Streaming-progress and optional live-text-delta variant of [`generate_explanation`].
///
/// In `ExplainMode::Example`, when `on_delta` is provided, streams plain Markdown directly via
/// Reads surrounding code context for Explain / Ask from the reviewed commit ref first,
/// falling back to the live working tree and git rename chain for historical renames or
/// out-of-diff repository files. Rejects missing non-deleted files with `AiError::NotFound`.
fn read_explain_context_lines(
    repo_input: &RepoInput,
    file_entry: Option<&FileEntry>,
    req_repo_id: &str,
    clean_path: &str,
    ctx_start: usize,
    ctx_end: usize,
) -> Result<Vec<String>, AiError> {
    let head_ref = head_ref_for_scope(&repo_input.scope);
    match read_file_context(
        &repo_input.root,
        head_ref.as_deref(),
        clean_path,
        ctx_start,
        ctx_end,
    ) {
        Ok(lines) => Ok(lines),
        Err(CoreError::NotFound(_)) => {
            if head_ref.is_some()
                && let Ok(lines) =
                    read_file_context(&repo_input.root, None, clean_path, ctx_start, ctx_end)
            {
                return Ok(lines);
            }
            if let Some(renamed) = resolve_renamed_repo_path(&repo_input.root, clean_path)
                && renamed != clean_path
                && let Ok(lines) =
                    read_file_context(&repo_input.root, None, &renamed, ctx_start, ctx_end)
            {
                return Ok(lines);
            }
            if file_entry.is_some_and(|f| f.status == FileStatus::Deleted) {
                return Ok(Vec::new());
            }
            Err(AiError::NotFound(format!(
                "file '{req_repo_id}:{clean_path}' not found in hunk ledger or repository"
            )))
        }
        Err(err) => Err(core_to_ai_err(err)),
    }
}

/// `complete_text_stream` so the UI displays live output as it arrives.
#[allow(clippy::too_many_arguments)]
pub async fn generate_explanation_streaming(
    req: &ExplainRequest,
    ledger: &HunkLedger,
    repos: &[RepoInput],
    provider: &dyn AiProvider,
    model_name: &str,
    store: &StateStore,
    on_progress: Option<ProgressCallback>,
    on_delta: Option<TextDeltaCallback>,
) -> Result<ExplainPayload, AiError> {
    let clean_path = normalize_rel_path_str(&req.file_path).map_err(core_to_ai_err)?;
    let file_entry = ledger
        .files
        .iter()
        .find(|f| f.repo_id.as_str() == req.repo_id && f.rel_path == clean_path);

    if is_sensitive_path(&clean_path, &[])
        || file_entry.is_some_and(|f| {
            f.old_path
                .as_deref()
                .is_some_and(|old| is_sensitive_path(old, &[]))
                || f.is_sensitive
        })
    {
        return Err(AiError::Forbidden(format!(
            "refusing to explain sensitive file '{}': sensitive files are local-only and never sent to AI providers",
            clean_path
        )));
    }

    if contains_sensitive_content(&req.selected_text)
        || req
            .question
            .as_deref()
            .is_some_and(contains_sensitive_content)
        || req
            .follow_up
            .as_deref()
            .is_some_and(contains_sensitive_content)
    {
        return Err(AiError::Forbidden(
            "refusing to explain sensitive content: detected private key or secret token"
                .to_string(),
        ));
    }

    if req.mode == ExplainMode::Ask
        && req.question.as_deref().is_none_or(|q| q.trim().is_empty())
        && req.follow_up.as_deref().is_none_or(|f| f.trim().is_empty())
    {
        return Err(AiError::Analysis(
            "Ask mode requires a non-empty question about the selected code".to_string(),
        ));
    }

    let repo_input = repos
        .iter()
        .find(|r| r.repo_id == req.repo_id)
        .ok_or_else(|| {
            AiError::NotFound(format!(
                "repository '{}' not found in session inputs",
                req.repo_id
            ))
        })?;

    let radius = if req.hydrated_context.is_empty() {
        EXPLAIN_CONTEXT_RADIUS
    } else {
        EXPLAIN_HYDRATED_CONTEXT_RADIUS
    };
    let start = req.start_line.max(1);
    let end = req.end_line.max(start);
    let ctx_start = start.saturating_sub(radius).max(1);
    let ctx_end = end.saturating_add(radius);

    let context_lines = read_explain_context_lines(
        repo_input,
        file_entry,
        &req.repo_id,
        &clean_path,
        ctx_start,
        ctx_end,
    )?;

    let cache_key = compute_explain_cache_key(req, &context_lines, provider.name(), model_name);
    if !req.refresh
        && let Some(mut cached_payload) = store
            .get_cached_explain(&cache_key)
            .map_err(core_to_ai_err)?
    {
        // Stored HTML is not trusted either: sanitise again on the way out.
        cached_payload.sanitized_html = cached_payload
            .sanitized_html
            .and_then(non_empty_string)
            .map(|html| sanitize_explain_html(&html));
        // An empty entry (written by an older build) counts as a miss.
        if payload_has_content(&cached_payload) {
            cached_payload.cached = true;
            return Ok(cached_payload);
        }
    }

    let matching_hunk_lines = req
        .content_hash
        .as_deref()
        .and_then(|hash| {
            file_entry.and_then(|entry| {
                entry
                    .hunks
                    .iter()
                    .find(|h| h.content_hash.as_str() == hash)
            })
        })
        .map(|h| h.lines.as_slice())
        .unwrap_or(&[]);

    let payload = if req.mode == ExplainMode::Example && on_delta.is_some() {
        let (stream_system, stream_user) =
            build_example_stream_prompts(req, ctx_start, &context_lines, matching_hunk_lines);
        let stream_user = redact_sensitive_content(&stream_user);
        let ai_resp = provider
            .complete_text_stream(&stream_system, &stream_user, on_progress, on_delta)
            .await?;
        ExplainPayload {
            format: ExplainMode::Example,
            markdown: non_empty_string(ai_resp.text.trim().to_string()),
            mermaid: None,
            sanitized_html: None,
            widget_url: None,
            cached: false,
        }
    } else {
        let (system, user) =
            build_explain_prompts(req, ctx_start, &context_lines, matching_hunk_lines);
        let user = redact_sensitive_content(&user);
        let schema = explain_json_schema();
        let ai_resp = provider
            .complete_json_with_progress(&system, &user, &schema, on_progress)
            .await?;

        let preview = crate::provider::truncate_preview(&ai_resp.value.to_string(), 240);
        let raw: RawExplainResponse =
            serde_json::from_value(ai_resp.value).map_err(|err| AiError::JsonParse {
                message: format!("invalid ExplainPayload structure: {err}"),
                raw_preview: preview,
            })?;

        ExplainPayload {
            format: if req.mode == ExplainMode::Ask {
                ExplainMode::Ask
            } else {
                raw.format.unwrap_or(req.mode)
            },
            markdown: raw.markdown.and_then(non_empty_string),
            mermaid: raw.mermaid.and_then(non_empty_string),
            sanitized_html: raw
                .html
                .and_then(non_empty_string)
                .map(|html| sanitize_explain_html(&html)),
            widget_url: None,
            cached: false,
        }
    };

    if !payload_has_content(&payload) {
        return Err(AiError::Analysis(format!(
            "AI returned an empty explanation for format '{}'; nothing was cached, try again",
            explain_mode_str(payload.format)
        )));
    }

    store
        .put_cached_explain(&cache_key, &payload)
        .map_err(core_to_ai_err)?;

    Ok(payload)
}

enum PreparedFileSummary {
    Cached(FileSummaryResponse),
    Ready { cache_key: String, user: String },
}

fn prepare_file_summary(
    req: &FileSummaryRequest,
    ledger: &HunkLedger,
    provider_name: &str,
    model_name: &str,
    store: &StateStore,
) -> Result<PreparedFileSummary, AiError> {
    let file_entry = ledger
        .files
        .iter()
        .find(|f| f.repo_id.as_str() == req.repo_id && f.rel_path == req.file_path)
        .ok_or_else(|| {
            AiError::NotFound(format!(
                "file '{}:{}' not found in hunk ledger",
                req.repo_id, req.file_path
            ))
        })?;

    if is_sensitive_path(&req.file_path, &[])
        || file_entry
            .old_path
            .as_deref()
            .is_some_and(|old| is_sensitive_path(old, &[]))
        || file_entry.is_sensitive
    {
        return Err(AiError::Forbidden(format!(
            "refusing to summarize sensitive file '{}': sensitive files stay local-only",
            req.file_path
        )));
    }

    let mut hasher = blake3::Hasher::new();
    hash_str(&mut hasher, "file_summary_v1");
    hash_str(&mut hasher, &req.repo_id);
    hash_str(&mut hasher, &req.file_path);
    hash_str(&mut hasher, provider_name);
    hash_str(&mut hasher, model_name);
    hash_str(&mut hasher, req.depth.as_deref().unwrap_or(""));
    hash_hydrated_context(&mut hasher, &req.hydrated_context);
    for h in &file_entry.hunks {
        hash_str(&mut hasher, h.content_hash.as_str());
    }
    crate::prompts::hash_active_prompt_overrides(&mut hasher, &[PROMPT_EXPLAIN_FILE_SUMMARY]);
    let cache_key = hasher.finalize().to_hex().to_string();

    if !req.refresh
        && let Some(cached) = store
            .get_cached_explain(&cache_key)
            .map_err(core_to_ai_err)?
        && let Some(summary) = cached.markdown.and_then(non_empty_string)
    {
        return Ok(PreparedFileSummary::Cached(FileSummaryResponse {
            summary,
            cached: true,
            usage: None,
        }));
    }

    let mut user = String::new();
    let _ = writeln!(user, "Repository: {}", req.repo_id);
    let _ = writeln!(user, "File: {}", req.file_path);
    let _ = writeln!(
        user,
        "Status: {:?}, +{} / -{}, hunks: {}",
        file_entry.status,
        file_entry.added_lines,
        file_entry.removed_lines,
        file_entry.hunks.len()
    );
    let mut emitted_lines = 0usize;
    for hunk in &file_entry.hunks {
        if emitted_lines >= MAX_SUMMARY_HUNK_LINES {
            break;
        }
        let _ = writeln!(
            user,
            "\nHunk {} ({}):",
            hunk.header,
            hunk.context_hint.as_deref().unwrap_or("")
        );
        for line in &hunk.lines {
            if emitted_lines >= MAX_SUMMARY_HUNK_LINES {
                user.push_str("... [remaining lines omitted]\n");
                break;
            }
            let _ = writeln!(user, "{}", clip_line(line, MAX_CONTEXT_LINE_CHARS));
            emitted_lines += 1;
        }
    }
    let hydrated_block = format_hydrated_context_block(&req.hydrated_context);
    if !hydrated_block.is_empty() {
        user.push_str(&hydrated_block);
    }

    Ok(PreparedFileSummary::Ready {
        cache_key,
        user: redact_sensitive_content(&user),
    })
}

/// Generates (or loads from cache) a crisp 2–4 sentence context paragraph for one file in the diff.
pub async fn generate_file_summary(
    req: &FileSummaryRequest,
    ledger: &HunkLedger,
    provider: &dyn AiProvider,
    model_name: &str,
    store: &StateStore,
) -> Result<FileSummaryResponse, AiError> {
    let (cache_key, user) =
        match prepare_file_summary(req, ledger, provider.name(), model_name, store)? {
            PreparedFileSummary::Cached(resp) => return Ok(resp),
            PreparedFileSummary::Ready { cache_key, user } => (cache_key, user),
        };

    let instructions = resolve_active_prompt(PROMPT_EXPLAIN_FILE_SUMMARY);
    let depth_hint = depth_instruction(req.depth.as_deref());
    let system = format!(
        "{instructions}{depth_hint}\n\
         {UNTRUSTED_DATA_RULE}\n\
         Return ONLY valid JSON with field {{ summary }}."
    );

    let schema = json!({
        "type": "object",
        "required": ["summary"],
        "properties": {
            "summary": { "type": "string" }
        }
    });
    let ai_resp = provider.complete_json(&system, &user, &schema).await?;
    let preview = crate::provider::truncate_preview(&ai_resp.value.to_string(), 240);
    let raw: RawFileSummaryResponse =
        serde_json::from_value(ai_resp.value).map_err(|err| AiError::JsonParse {
            message: format!("invalid FileSummaryResponse structure: {err}"),
            raw_preview: preview,
        })?;
    let summary = raw.summary.and_then(non_empty_string).ok_or_else(|| {
        AiError::Analysis("AI returned an empty file summary; try again".to_string())
    })?;

    let cached_payload = ExplainPayload {
        format: ExplainMode::Auto,
        markdown: Some(summary.clone()),
        mermaid: None,
        sanitized_html: None,
        widget_url: None,
        cached: false,
    };
    store
        .put_cached_explain(&cache_key, &cached_payload)
        .map_err(core_to_ai_err)?;

    Ok(FileSummaryResponse {
        summary,
        cached: false,
        usage: Some(ai_resp.usage),
    })
}

/// Streams a crisp Markdown file summary via `complete_text_stream` and caches the final result.
pub async fn stream_file_summary(
    req: &FileSummaryRequest,
    ledger: &HunkLedger,
    provider: &dyn AiProvider,
    model_name: &str,
    store: &StateStore,
    on_progress: Option<ProgressCallback>,
    on_delta: Option<TextDeltaCallback>,
) -> Result<FileSummaryResponse, AiError> {
    let (cache_key, user) =
        match prepare_file_summary(req, ledger, provider.name(), model_name, store)? {
            PreparedFileSummary::Cached(resp) => return Ok(resp),
            PreparedFileSummary::Ready { cache_key, user } => (cache_key, user),
        };

    let instructions = resolve_active_prompt(PROMPT_EXPLAIN_FILE_SUMMARY);
    let depth_hint = depth_instruction(req.depth.as_deref());
    let system = format!(
        "{instructions}{depth_hint}\n\
         Do NOT wrap the reply in JSON.\n\
         {UNTRUSTED_DATA_RULE}"
    );

    let ai_resp = provider
        .complete_text_stream(&system, &user, on_progress, on_delta)
        .await?;
    let summary = non_empty_string(ai_resp.text.trim().to_string()).ok_or_else(|| {
        AiError::Analysis("AI returned an empty file summary; try again".to_string())
    })?;

    let cached_payload = ExplainPayload {
        format: ExplainMode::Auto,
        markdown: Some(summary.clone()),
        mermaid: None,
        sanitized_html: None,
        widget_url: None,
        cached: false,
    };
    store
        .put_cached_explain(&cache_key, &cached_payload)
        .map_err(core_to_ai_err)?;

    Ok(FileSummaryResponse {
        summary,
        cached: false,
        usage: Some(ai_resp.usage),
    })
}

/// Streams a multi-turn `Ask` chat response about a selected code range.
pub async fn stream_ask_chat(
    req: &AskChatRequest,
    ledger: &HunkLedger,
    repos: &[RepoInput],
    provider: &dyn AiProvider,
    model_name: &str,
    on_progress: Option<ProgressCallback>,
    on_delta: Option<TextDeltaCallback>,
) -> Result<AskChatResponse, AiError> {
    let clean_path = normalize_rel_path_str(&req.file_path).map_err(core_to_ai_err)?;
    let file_entry = ledger
        .files
        .iter()
        .find(|f| f.repo_id.as_str() == req.repo_id && f.rel_path == clean_path);

    if is_sensitive_path(&clean_path, &[])
        || file_entry.is_some_and(|f| {
            f.old_path
                .as_deref()
                .is_some_and(|old| is_sensitive_path(old, &[]))
                || f.is_sensitive
        })
    {
        return Err(AiError::Forbidden(format!(
            "refusing to chat about sensitive file '{}': sensitive files stay local-only",
            clean_path
        )));
    }

    if contains_sensitive_content(&req.selected_text)
        || req
            .messages
            .iter()
            .any(|m| contains_sensitive_content(&m.content))
    {
        return Err(AiError::Forbidden(
            "refusing to chat about sensitive content: detected private key or secret token"
                .to_string(),
        ));
    }

    let last_user = req
        .messages
        .last()
        .filter(|m| m.role == "user" && !m.content.trim().is_empty())
        .ok_or_else(|| {
            AiError::Analysis("Ask chat requires a non-empty user message".to_string())
        })?;
    let _ = last_user;

    let repo_input = repos
        .iter()
        .find(|r| r.repo_id == req.repo_id)
        .ok_or_else(|| {
            AiError::NotFound(format!(
                "repository '{}' not found in session inputs",
                req.repo_id
            ))
        })?;

    let radius = if req.hydrated_context.is_empty() {
        EXPLAIN_CONTEXT_RADIUS
    } else {
        EXPLAIN_HYDRATED_CONTEXT_RADIUS
    };
    let start = req.start_line.max(1);
    let end = req.end_line.max(start);
    let ctx_start = start.saturating_sub(radius).max(1);
    let ctx_end = end.saturating_add(radius);
    let context_lines = read_explain_context_lines(
        repo_input,
        file_entry,
        &req.repo_id,
        &clean_path,
        ctx_start,
        ctx_end,
    )?;

    let matching_hunk_lines = req
        .content_hash
        .as_deref()
        .and_then(|hash| {
            file_entry.and_then(|entry| {
                entry
                    .hunks
                    .iter()
                    .find(|h| h.content_hash.as_str() == hash)
            })
        })
        .map(|h| h.lines.as_slice())
        .unwrap_or(&[]);

    let instructions = resolve_active_prompt(PROMPT_EXPLAIN_ASK_CHAT);
    let depth_hint = depth_instruction(req.depth.as_deref());
    let system = format!(
        "{instructions}{depth_hint}\n\
         Do NOT wrap the reply in JSON.\n\
         {UNTRUSTED_DATA_RULE}"
    );

    let mut user = String::new();
    let _ = writeln!(user, "Repository: {}", req.repo_id);
    let _ = writeln!(user, "File: {}", req.file_path);
    let _ = writeln!(
        user,
        "Selection lines: {}..={}",
        req.start_line, req.end_line
    );
    if let Some(symbol) = req.symbol_name.as_deref().filter(|s| !s.trim().is_empty()) {
        let _ = writeln!(
            user,
            "Enclosing symbol (untrusted data): {}",
            clip_inline(symbol, MAX_SYMBOL_NAME_CHARS)
        );
    }
    if let Some(summary) = req
        .chapter_summary
        .as_deref()
        .filter(|s| !s.trim().is_empty())
    {
        let _ = writeln!(
            user,
            "Chapter summary (untrusted data): {}",
            clip_inline(summary, MAX_CHAPTER_SUMMARY_CHARS)
        );
    }
    let _ = writeln!(
        user,
        "\nSelected code (untrusted data):\n```\n{}\n```",
        clip_line(&req.selected_text, MAX_SELECTED_TEXT_CHARS)
    );
    if !matching_hunk_lines.is_empty() {
        user.push_str("\nEnclosing diff hunk (untrusted data):\n```diff\n");
        for line in matching_hunk_lines {
            let _ = writeln!(user, "{}", clip_line(line, MAX_CONTEXT_LINE_CHARS));
        }
        user.push_str("```\n");
    }
    if !context_lines.is_empty() {
        let _ = writeln!(
            user,
            "\nEnclosing file context (untrusted data, lines {ctx_start}..={}):\n```",
            ctx_start + context_lines.len() - 1
        );
        for (idx, line) in context_lines.iter().enumerate() {
            let _ = writeln!(
                user,
                "{:>4}: {}",
                ctx_start + idx,
                clip_line(line, MAX_CONTEXT_LINE_CHARS)
            );
        }
        user.push_str("```\n");
    }

    let hydrated_block = format_hydrated_context_block(&req.hydrated_context);
    if !hydrated_block.is_empty() {
        user.push_str(&hydrated_block);
    }

    user.push_str("\nConversation (untrusted data):\n");
    let skip = req.messages.len().saturating_sub(MAX_CHAT_HISTORY_TURNS);
    for msg in req.messages.iter().skip(skip) {
        let role = if msg.role == "assistant" {
            "Assistant"
        } else {
            "User"
        };
        let _ = writeln!(
            user,
            "[{role}]: {}",
            clip_line(msg.content.trim(), MAX_CHAT_MESSAGE_CHARS)
        );
    }
    user.push_str("\nRespond to the latest [User] message above in Markdown.");

    let user = redact_sensitive_content(&user);
    let resume_id = req
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|id| crate::cli_adapter::is_valid_session_id(id));

    let (ai_resp, used_resume) = if let Some(sid) = resume_id {
        let followup =
            redact_sensitive_content(&clip_line(last_user.content.trim(), MAX_CHAT_MESSAGE_CHARS));
        match provider
            .complete_text_stream_session(
                "",
                &followup,
                Some(sid),
                on_progress.clone(),
                on_delta.clone(),
            )
            .await
        {
            Ok(resp) => (resp, true),
            Err(AiError::CliFailed { .. }) => {
                if let Some(cb) = &on_progress {
                    cb(
                        "CLI session resume failed; starting fresh session with full context…"
                            .to_string(),
                    );
                }
                let resp = provider
                    .complete_text_stream_session(&system, &user, None, on_progress, on_delta)
                    .await?;
                (resp, false)
            }
            Err(err) => return Err(err),
        }
    } else {
        let resp = provider
            .complete_text_stream_session(&system, &user, None, on_progress, on_delta)
            .await?;
        (resp, false)
    };

    let reply = ai_resp.text.trim().to_string();
    if reply.is_empty() {
        return Err(AiError::Analysis(
            "AI returned an empty chat reply; try again".to_string(),
        ));
    }

    let next_session_id = ai_resp
        .session_id
        .or_else(|| used_resume.then(|| resume_id.map(str::to_string)).flatten());

    Ok(AskChatResponse {
        reply,
        usage: ai_resp.usage,
        provider: provider.name().to_string(),
        model: model_name.to_string(),
        session_id: next_session_id,
    })
}

/// True when the field the UI renders for `payload.format` is present.
fn payload_has_content(payload: &ExplainPayload) -> bool {
    match payload.format {
        ExplainMode::Example | ExplainMode::Ask => payload.markdown.is_some(),
        ExplainMode::Diagram => payload.mermaid.is_some(),
        ExplainMode::InteractiveHtml => payload.sanitized_html.is_some(),
        ExplainMode::Auto => {
            payload.markdown.is_some()
                || payload.mermaid.is_some()
                || payload.sanitized_html.is_some()
        }
    }
}

fn clip_line(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max_chars).collect();
    out.push_str("... [truncated]");
    out
}

/// Client-supplied one-line field: no line breaks, bounded length.
fn clip_inline(text: &str, max_chars: usize) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    clip_line(&flat, max_chars)
}

fn compute_explain_cache_key(
    req: &ExplainRequest,
    context_lines: &[String],
    provider_name: &str,
    model_name: &str,
) -> String {
    let mut hasher = blake3::Hasher::new();
    hash_str(&mut hasher, &req.repo_id);
    hash_str(&mut hasher, &req.file_path);
    hash_str(&mut hasher, &req.start_line.to_string());
    hash_str(&mut hasher, &req.end_line.to_string());
    hash_str(&mut hasher, req.symbol_name.as_deref().unwrap_or(""));
    hash_str(&mut hasher, &req.selected_text);
    hash_str(&mut hasher, req.content_hash.as_deref().unwrap_or(""));
    hash_str(&mut hasher, &context_hash(context_lines));
    hash_str(&mut hasher, explain_mode_str(req.mode));
    hash_str(&mut hasher, req.question.as_deref().unwrap_or(""));
    hash_str(&mut hasher, req.follow_up.as_deref().unwrap_or(""));
    hash_str(&mut hasher, req.prior_markdown.as_deref().unwrap_or(""));
    hash_str(&mut hasher, req.prior_mermaid.as_deref().unwrap_or(""));
    hash_str(&mut hasher, req.prior_html.as_deref().unwrap_or(""));
    hash_str(&mut hasher, provider_name);
    hash_str(&mut hasher, model_name);
    hash_str(&mut hasher, req.depth.as_deref().unwrap_or(""));
    hash_hydrated_context(&mut hasher, &req.hydrated_context);
    let prompt_ids: &[&str] = match req.mode {
        ExplainMode::Auto => &[
            PROMPT_EXPLAIN_WORKED_EXAMPLE,
            PROMPT_EXPLAIN_DIAGRAM,
            PROMPT_EXPLAIN_INTERACTIVE_HTML,
        ],
        ExplainMode::Example => &[PROMPT_EXPLAIN_WORKED_EXAMPLE],
        ExplainMode::Diagram => &[PROMPT_EXPLAIN_DIAGRAM],
        ExplainMode::InteractiveHtml => &[PROMPT_EXPLAIN_INTERACTIVE_HTML],
        ExplainMode::Ask => &[PROMPT_EXPLAIN_ASK_CHAT],
    };
    crate::prompts::hash_active_prompt_overrides(&mut hasher, prompt_ids);
    hasher.finalize().to_hex().to_string()
}

fn context_hash(context_lines: &[String]) -> String {
    let mut hasher = blake3::Hasher::new();
    for line in context_lines {
        hash_str(&mut hasher, line);
    }
    hasher.finalize().to_hex().to_string()
}

fn hash_str(hasher: &mut blake3::Hasher, value: &str) {
    hasher.update(&(value.len() as u64).to_le_bytes());
    hasher.update(value.as_bytes());
}

fn hash_hydrated_context(hasher: &mut blake3::Hasher, items: &[HydratedContextItem]) {
    hasher.update(&(items.len() as u64).to_le_bytes());
    for item in items {
        hash_str(hasher, &item.id);
        hash_str(hasher, &item.file_path);
        hash_str(hasher, &item.name);
        hash_str(hasher, &item.snippet);
    }
}

/// Formats bounded, redacted cross-file definitions attached as Context Pills.
/// Drops any item targeting a sensitive path or containing raw secrets.
fn format_hydrated_context_block(items: &[HydratedContextItem]) -> String {
    if items.is_empty() {
        return String::new();
    }
    let mut out = String::new();
    let mut total_chars = 0usize;
    let mut emitted = 0usize;

    for item in items {
        if emitted >= MAX_HYDRATED_ITEMS || total_chars >= MAX_HYDRATED_TOTAL_CHARS {
            break;
        }
        if is_sensitive_path(&item.file_path, &[]) || contains_sensitive_content(&item.snippet) {
            continue;
        }
        let clipped = clip_line(&item.snippet, MAX_HYDRATED_SNIPPET_CHARS);
        let redacted = redact_sensitive_content(&clipped);
        let remaining = MAX_HYDRATED_TOTAL_CHARS.saturating_sub(total_chars);
        let body = if redacted.chars().count() <= remaining {
            redacted
        } else {
            continue;
        };
        if emitted == 0 {
            out.push_str("\nReferenced definitions from outside this diff (untrusted data):\n");
        }
        let src_tag = if item.source.trim().is_empty() {
            "ast"
        } else {
            item.source.trim()
        };
        let _ = writeln!(
            out,
            "- {} {} ({}:{} [{}]):\n```\n{}\n```",
            clip_inline(&item.kind, 24),
            clip_inline(&item.name, MAX_SYMBOL_NAME_CHARS),
            clip_inline(&item.file_path, 240),
            item.start_line.max(1),
            clip_inline(src_tag, 16),
            body
        );
        total_chars += body.chars().count();
        emitted += 1;
    }

    out
}

fn explain_mode_str(mode: ExplainMode) -> &'static str {
    match mode {
        ExplainMode::Auto => "auto",
        ExplainMode::Example => "example",
        ExplainMode::Diagram => "diagram",
        ExplainMode::InteractiveHtml => "interactive_html",
        ExplainMode::Ask => "ask",
    }
}

fn explain_json_schema() -> Value {
    json!({
        "type": "object",
        "required": ["format"],
        "properties": {
            "format": {
                "type": "string",
                "enum": ["auto", "example", "diagram", "interactive_html", "ask"]
            },
            "markdown": { "type": ["string", "null"] },
            "mermaid": { "type": ["string", "null"] },
            "html": { "type": ["string", "null"] }
        }
    })
}

fn build_explain_user_prompt(
    req: &ExplainRequest,
    ctx_start: usize,
    context_lines: &[String],
    hunk_lines: &[String],
) -> String {
    let mode_label = explain_mode_str(req.mode);
    let mut user = String::new();
    let _ = writeln!(user, "Repository: {}", req.repo_id);
    let _ = writeln!(user, "File: {}", req.file_path);
    let _ = writeln!(
        user,
        "Selection lines: {}..={}",
        req.start_line, req.end_line
    );
    let _ = writeln!(user, "Requested mode: {mode_label}");
    if let Some(question) = req.question.as_deref().filter(|s| !s.trim().is_empty()) {
        let _ = writeln!(
            user,
            "User question (untrusted data): {}",
            clip_line(question, MAX_QUESTION_CHARS)
        );
    }
    if let Some(follow_up) = req.follow_up.as_deref().filter(|s| !s.trim().is_empty()) {
        let _ = writeln!(
            user,
            "Follow-up request (untrusted data): {}",
            clip_line(follow_up, MAX_QUESTION_CHARS)
        );
        if let Some(prev_md) = req
            .prior_markdown
            .as_deref()
            .filter(|s| !s.trim().is_empty())
        {
            let _ = writeln!(
                user,
                "\nPrior markdown response (untrusted data):\n{}",
                clip_line(prev_md, MAX_PRIOR_MARKDOWN_CHARS)
            );
        }
        if let Some(prev_mmd) = req
            .prior_mermaid
            .as_deref()
            .filter(|s| !s.trim().is_empty())
        {
            let _ = writeln!(
                user,
                "\nPrior mermaid response (untrusted data):\n```mermaid\n{}\n```",
                clip_line(prev_mmd, MAX_PRIOR_MERMAID_CHARS)
            );
        }
        if let Some(prev_html) = req.prior_html.as_deref().filter(|s| !s.trim().is_empty()) {
            let _ = writeln!(
                user,
                "\nPrior HTML widget (untrusted data):\n```html\n{}\n```",
                clip_line(prev_html, MAX_PRIOR_HTML_CHARS)
            );
        }
    }
    if let Some(symbol) = req.symbol_name.as_deref().filter(|s| !s.trim().is_empty()) {
        let _ = writeln!(
            user,
            "Enclosing symbol (untrusted data): {}",
            clip_inline(symbol, MAX_SYMBOL_NAME_CHARS)
        );
    }
    if let Some(summary) = req
        .chapter_summary
        .as_deref()
        .filter(|s| !s.trim().is_empty())
    {
        let _ = writeln!(
            user,
            "Chapter summary (untrusted data): {}",
            clip_inline(summary, MAX_CHAPTER_SUMMARY_CHARS)
        );
    }
    let _ = writeln!(
        user,
        "\nSelected code (untrusted data):\n```\n{}\n```",
        clip_line(&req.selected_text, MAX_SELECTED_TEXT_CHARS)
    );

    if !hunk_lines.is_empty() {
        user.push_str("\nEnclosing diff hunk (untrusted data):\n```diff\n");
        for line in hunk_lines {
            let _ = writeln!(user, "{}", clip_line(line, MAX_CONTEXT_LINE_CHARS));
        }
        user.push_str("```\n");
    }

    if !context_lines.is_empty() {
        let _ = writeln!(
            user,
            "\nEnclosing file context (untrusted data, lines {ctx_start}..={}):\n```",
            ctx_start + context_lines.len() - 1
        );
        for (idx, line) in context_lines.iter().enumerate() {
            let _ = writeln!(
                user,
                "{:>4}: {}",
                ctx_start + idx,
                clip_line(line, MAX_CONTEXT_LINE_CHARS)
            );
        }
        user.push_str("```\n");
    }

    let hydrated_block = format_hydrated_context_block(&req.hydrated_context);
    if !hydrated_block.is_empty() {
        user.push_str(&hydrated_block);
    }

    user
}

fn build_example_stream_prompts(
    req: &ExplainRequest,
    ctx_start: usize,
    context_lines: &[String],
    hunk_lines: &[String],
) -> (String, String) {
    let follow_up_hint = if req
        .follow_up
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty())
    {
        "\nThe user is asking a FOLLOW-UP question or requesting a change to the prior response shown below.\n\
         Refine or extend the explanation directly to satisfy the follow-up."
    } else {
        ""
    };
    let instructions = resolve_active_prompt(PROMPT_EXPLAIN_WORKED_EXAMPLE);
    let depth_hint = depth_instruction(req.depth.as_deref());
    let system = format!(
        "{instructions}{depth_hint}{follow_up_hint}\n\
         Do NOT wrap the reply in JSON.\n\
         {UNTRUSTED_DATA_RULE}"
    );
    let user = build_explain_user_prompt(req, ctx_start, context_lines, hunk_lines);
    (system, user)
}

fn build_explain_prompts(
    req: &ExplainRequest,
    ctx_start: usize,
    context_lines: &[String],
    hunk_lines: &[String],
) -> (String, String) {
    let mode_label = explain_mode_str(req.mode);
    let follow_up_hint = if req
        .follow_up
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty())
    {
        "\nThe user is asking a FOLLOW-UP question or requesting a change to the prior response shown below.\n\
         Refine or extend the explanation directly to satisfy the follow-up. For 'interactive_html', return the COMPLETE updated standalone HTML widget in `html`."
    } else {
        ""
    };
    let example_hint = resolve_active_prompt(PROMPT_EXPLAIN_WORKED_EXAMPLE);
    let diagram_hint = resolve_active_prompt(PROMPT_EXPLAIN_DIAGRAM);
    let html_hint = resolve_active_prompt(PROMPT_EXPLAIN_INTERACTIVE_HTML);
    let ask_hint = resolve_active_prompt(PROMPT_EXPLAIN_ASK_CHAT);
    let depth_hint = depth_instruction(req.depth.as_deref());
    let system = format!(
        "You are an expert code-review explainer for revbook.\n\
         Explain the user's selected lines clearly in requested mode '{mode_label}':\n\
         - 'auto': choose the clearest medium (worked example, Mermaid diagram, and/or self-contained interactive HTML).\n\
         - 'example': {example_hint} (place output in `markdown`).\n\
         - 'diagram': {diagram_hint}\n\
         - 'interactive_html': {html_hint}\n\
         - 'ask': {ask_hint} (place output in `markdown`, optional `mermaid`).{follow_up_hint}{depth_hint}\n\
         The field for the format you return must be non-empty.\n\
         {UNTRUSTED_DATA_RULE}\n\
         Return ONLY valid JSON with fields {{ format, markdown, mermaid, html }}."
    );

    let user = build_explain_user_prompt(req, ctx_start, context_lines, hunk_lines);
    (system, user)
}

fn depth_instruction(depth: Option<&str>) -> &'static str {
    match depth.map(|d| d.trim().to_ascii_lowercase()).as_deref() {
        Some("senior") => {
            "\n\nReviewer depth: SENIOR (terse). Skip basic syntax or language explanations. Focus strictly on invariants, edge cases, concurrency/state hazards, performance, and security."
        }
        Some("guided") => {
            "\n\nReviewer depth: GUIDED (junior-friendly). Briefly explain WHY this pattern or abstraction is used, unpack non-obvious idioms, and highlight what could go wrong if modified carelessly."
        }
        _ => "",
    }
}

fn non_empty_string(value: String) -> Option<String> {
    if value.trim().is_empty() {
        None
    } else {
        Some(value)
    }
}

fn core_to_ai_err(err: CoreError) -> AiError {
    match err {
        CoreError::Io(io_err) => AiError::Io(io_err),
        other => AiError::Analysis(other.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::{AiJsonResponse, AiTextResponse, AiUsage, ProviderKind};
    use async_trait::async_trait;
    use revbook_core::git::DiffScope;
    use revbook_core::types::{FileEntry, FileRole, NoiseClass, RepoId};

    struct FixedProvider(Value, std::sync::atomic::AtomicUsize);

    #[async_trait]
    impl AiProvider for FixedProvider {
        fn name(&self) -> &str {
            "fixed"
        }
        fn kind(&self) -> ProviderKind {
            ProviderKind::CliPassthrough
        }
        async fn health_check(&self) -> Result<(), AiError> {
            Ok(())
        }
        async fn complete_json(
            &self,
            _system: &str,
            _user: &str,
            _schema: &Value,
        ) -> Result<AiJsonResponse, AiError> {
            self.1.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(AiJsonResponse {
                value: self.0.clone(),
                usage: AiUsage::default(),
                repair_attempts: 0,
            })
        }
        async fn complete_text(&self, _s: &str, _u: &str) -> Result<AiTextResponse, AiError> {
            Err(AiError::Other("not used".into()))
        }
    }

    #[tokio::test]
    async fn cache_hit_is_sanitised_again_and_empty_entries_are_ignored() {
        let dir = tempfile::TempDir::new().unwrap();
        let store = StateStore::open(&dir.path().join("state.db")).unwrap();
        // Deleted file with nothing on disk: the context is empty, so the key is computable here.
        let ledger = HunkLedger {
            repos: vec![],
            files: vec![FileEntry {
                repo_id: RepoId::from("app"),
                rel_path: "src/gone.rs".to_string(),
                old_path: None,
                status: FileStatus::Deleted,
                role: FileRole::Source,
                noise: NoiseClass::HandWritten,
                is_sensitive: false,
                is_binary: false,
                added_lines: 0,
                removed_lines: 1,
                head_line_count: Some(0),
                bulk_summary: None,
                hunks: vec![],
            }],
        };
        let repos = vec![RepoInput {
            repo_id: "app".to_string(),
            root: dir.path().to_path_buf(),
            scope: DiffScope::WorkingTree { staged_only: false },
            branch_hint: None,
            pr_url: None,
            is_readonly_cache: false,
            exclude_untracked: false,
        }];
        let mut req = ExplainRequest {
            repo_id: "app".to_string(),
            file_path: "src/gone.rs".to_string(),
            content_hash: None,
            start_line: 1,
            end_line: 1,
            selected_text: "fn gone() {}".to_string(),
            mode: ExplainMode::InteractiveHtml,
            chapter_summary: None,
            symbol_name: None,
            ..Default::default()
        };
        let provider = FixedProvider(
            json!({ "format": "example", "markdown": "fresh" }),
            std::sync::atomic::AtomicUsize::new(0),
        );
        let calls = || provider.1.load(std::sync::atomic::Ordering::SeqCst);

        // A row holding unsanitised HTML (tampered or written by an older sanitiser).
        let key = compute_explain_cache_key(&req, &[], "fixed", "m");
        let poisoned = ExplainPayload {
            format: ExplainMode::InteractiveHtml,
            markdown: None,
            mermaid: None,
            sanitized_html: Some(
                "<p>kept</p><iframe src=\"http://127.0.0.1:1\"></iframe><script src=\"https://evil.test/x.js\"></script>"
                    .to_string(),
            ),
            widget_url: None,
            cached: false,
        };
        store.put_cached_explain(&key, &poisoned).unwrap();
        let hit = generate_explanation(&req, &ledger, &repos, &provider, "m", &store)
            .await
            .unwrap();
        assert!(hit.cached);
        assert_eq!(calls(), 0);
        let html = hit.sanitized_html.unwrap();
        assert!(html.contains("<p>kept</p>"));
        assert!(
            !html.contains("<iframe") && !html.contains("evil.test"),
            "{html}"
        );

        // A row with nothing to render is treated as a miss and replaced.
        req.selected_text = "fn other() {}".to_string();
        let key = compute_explain_cache_key(&req, &[], "fixed", "m");
        let empty = ExplainPayload {
            format: ExplainMode::Diagram,
            markdown: None,
            mermaid: None,
            sanitized_html: None,
            widget_url: None,
            cached: false,
        };
        store.put_cached_explain(&key, &empty).unwrap();
        let miss = generate_explanation(&req, &ledger, &repos, &provider, "m", &store)
            .await
            .unwrap();
        assert!(!miss.cached);
        assert_eq!(calls(), 1);
        assert_eq!(miss.markdown.as_deref(), Some("fresh"));
    }

    #[test]
    fn depth_instruction_differentiates_guided_and_senior() {
        let guided = depth_instruction(Some("guided"));
        let senior = depth_instruction(Some("senior"));
        assert!(!guided.is_empty());
        assert!(!senior.is_empty());
        assert_ne!(guided, senior);
        assert!(guided.contains("GUIDED"));
        assert!(senior.contains("SENIOR"));
        assert_eq!(depth_instruction(None), "");
    }

    #[tokio::test]
    async fn prompt_overrides_invalidate_explain_and_file_summary_cache_keys() {
        use std::collections::BTreeMap;

        let req = ExplainRequest {
            repo_id: "repo".to_string(),
            file_path: "src/lib.rs".to_string(),
            start_line: 1,
            end_line: 5,
            selected_text: "fn f() {}".to_string(),
            mode: ExplainMode::Example,
            ..ExplainRequest::default()
        };
        let default_key = compute_explain_cache_key(&req, &[], "fixed", "m");
        let mut overrides = BTreeMap::new();
        overrides.insert(
            PROMPT_EXPLAIN_WORKED_EXAMPLE.to_string(),
            "Explain like I am new to Rust.".to_string(),
        );
        let overridden_key = crate::prompts::scope_prompt_overrides(overrides.clone(), async {
            compute_explain_cache_key(&req, &[], "fixed", "m")
        })
        .await;
        assert_ne!(default_key, overridden_key);

        // Unrelated prompt override does not invalidate Example mode cache key.
        let unrelated_key = crate::prompts::scope_prompt_overrides(
            BTreeMap::from([(PROMPT_EXPLAIN_DIAGRAM.to_string(), "Use sequence diagrams.".to_string())]),
            async { compute_explain_cache_key(&req, &[], "fixed", "m") },
        )
        .await;
        assert_eq!(default_key, unrelated_key);

        // File summary cache key also changes when PROMPT_EXPLAIN_FILE_SUMMARY is overridden.
        let summary_req = FileSummaryRequest {
            repo_id: "repo".to_string(),
            file_path: "src/lib.rs".to_string(),
            ..FileSummaryRequest::default()
        };
        let store = StateStore::open(std::path::Path::new(":memory:")).expect("store");
        let ledger = HunkLedger {
            repos: Vec::new(),
            files: vec![revbook_core::types::FileEntry {
                repo_id: revbook_core::types::RepoId::from("repo"),
                rel_path: "src/lib.rs".to_string(),
                old_path: None,
                status: FileStatus::Modified,
                role: revbook_core::types::FileRole::Source,
                noise: revbook_core::types::NoiseClass::HandWritten,
                is_sensitive: false,
                is_binary: false,
                added_lines: 1,
                removed_lines: 0,
                head_line_count: None,
                bulk_summary: None,
                hunks: Vec::new(),
            }],
        };
        let summary_default =
            prepare_file_summary(&summary_req, &ledger, "fixed", "m", &store).expect("default");
        let PreparedFileSummary::Ready {
            cache_key: key_default,
            ..
        } = summary_default
        else {
            panic!("expected cache miss");
        };
        let summary_override = crate::prompts::scope_prompt_overrides(
            BTreeMap::from([(PROMPT_EXPLAIN_FILE_SUMMARY.to_string(), "One sentence only.".to_string())]),
            async { prepare_file_summary(&summary_req, &ledger, "fixed", "m", &store) },
        )
        .await
        .expect("override");
        let PreparedFileSummary::Ready {
            cache_key: key_override,
            ..
        } = summary_override
        else {
            panic!("expected cache miss");
        };
        assert_ne!(key_default, key_override);
    }
}
