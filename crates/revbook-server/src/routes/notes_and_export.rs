use std::collections::HashSet;
use std::convert::Infallible;
use std::str::FromStr;
use std::sync::Arc;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use futures::stream::Stream;
use revbook_ai::explain::{
    AskChatRequest, ExplainRequest, FileSummaryRequest, FileSummaryResponse, generate_explanation,
    generate_explanation_streaming, generate_file_summary, stream_ask_chat, stream_file_summary,
};
use revbook_ai::is_valid_model_id;
use revbook_ai::provider::{AiProvider, ProgressCallback, ProviderChoice, TextDeltaCallback};
use revbook_ai::prompts::{PROMPT_EXPORT_AGENT_FIX, scope_prompt_overrides};
use revbook_core::export::{build_agent_fix_prompt_with_intro, build_review_markdown};
use revbook_core::noise::is_sensitive_path;
use revbook_core::types::{ExplainMode, HunkLedger, ReviewNote, ReviewNoteDraft};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::review::Review;
use crate::{AppState, EXPLAIN_WIDGET_CSP};

use super::review::record_progress;
use super::{ApiError, ReviewCtx};

#[derive(Debug, Deserialize)]
pub struct HunkStatusRequest {
    pub reviewed: bool,
}

#[derive(Debug, Serialize)]
pub struct HunkStatusResponse {
    pub content_hash: String,
    pub reviewed: bool,
}

#[derive(Debug, Deserialize)]
pub struct ChapterReviewedRequest {
    pub reviewed: bool,
}

#[derive(Debug, Serialize)]
pub struct ChapterReviewedResponse {
    pub chapter_id: String,
    pub reviewed: bool,
    pub updated_count: usize,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct ResetProgressResponse {
    pub cleared_count: usize,
}

#[derive(Debug, Deserialize)]
pub struct UpdateNoteRequest {
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub resolved: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct ResolveAllNotesResponse {
    pub resolved_count: usize,
}

#[derive(Debug, Serialize)]
pub struct DeleteNoteResponse {
    pub deleted: bool,
    pub id: String,
}

#[derive(Debug, Deserialize, Default)]
pub struct ExportPromptRequest {
    #[serde(default)]
    pub note_ids: Option<Vec<String>>,
}

#[derive(Debug, Serialize)]
pub struct ExportPromptResponse {
    pub prompt: String,
}

#[derive(Debug, Serialize)]
pub struct ExportMarkdownResponse {
    pub markdown: String,
}

/// `PUT /api/r/{review_id}/hunks/{content_hash}/status` — updates persisted `reviewed` state for a hunk.
pub async fn set_hunk_status(
    ReviewCtx(review): ReviewCtx,
    Path((_review_id, content_hash)): Path<(String, String)>,
    Json(body): Json<HunkStatusRequest>,
) -> Result<Json<HunkStatusResponse>, ApiError> {
    let data = review.data();
    let (repo_id, file_path) = data
        .ledger
        .files
        .iter()
        .find_map(|file| {
            file.hunks
                .iter()
                .find(|h| h.content_hash.as_str() == content_hash)
                .map(|_| (file.repo_id.as_str(), file.rel_path.as_str()))
        })
        .ok_or_else(|| {
            ApiError::not_found(format!("hunk with content_hash '{content_hash}' not found"))
        })?;

    review.store.set_hunk_reviewed_for_session(
        &review.id,
        &content_hash,
        repo_id,
        file_path,
        body.reviewed,
    )?;
    record_progress(&review);

    Ok(Json(HunkStatusResponse {
        content_hash,
        reviewed: body.reviewed,
    }))
}

/// `POST /api/r/{review_id}/chapters/{id}/reviewed` — bulk-marks all hunks in a chapter as reviewed/unreviewed.
pub async fn set_chapter_reviewed(
    ReviewCtx(review): ReviewCtx,
    Path((_review_id, chapter_id)): Path<(String, String)>,
    Json(body): Json<ChapterReviewedRequest>,
) -> Result<Json<ChapterReviewedResponse>, ApiError> {
    let data = review.data();
    let plan = review
        .current_plan
        .read()
        .await
        .clone()
        .ok_or_else(|| ApiError::conflict("no review plan available yet"))?;

    let chapter = plan
        .chapters
        .iter()
        .find(|ch| ch.id == chapter_id)
        .ok_or_else(|| ApiError::not_found(format!("chapter '{chapter_id}' not found")))?;

    let hunk_id_set: HashSet<&str> = chapter.hunk_ids.iter().map(String::as_str).collect();
    let mut items: Vec<(&str, &str, &str)> = Vec::new();
    for file in &data.ledger.files {
        for hunk in &file.hunks {
            if hunk_id_set.contains(hunk.id.as_str()) {
                items.push((
                    hunk.content_hash.as_str(),
                    file.repo_id.as_str(),
                    file.rel_path.as_str(),
                ));
            }
        }
    }

    let updated_count = items.len();
    review
        .store
        .bulk_set_reviewed_for_session(&review.id, &items, body.reviewed)?;
    record_progress(&review);

    Ok(Json(ChapterReviewedResponse {
        chapter_id,
        reviewed: body.reviewed,
        updated_count,
    }))
}

/// `POST /api/r/{review_id}/reviewed/reset` — clears all reviewed hunk marks for the active review session.
pub async fn reset_review_progress(
    ReviewCtx(review): ReviewCtx,
) -> Result<Json<ResetProgressResponse>, ApiError> {
    let cleared_count = review.store.reset_reviewed_for_session(&review.id)?;
    record_progress(&review);
    Ok(Json(ResetProgressResponse { cleared_count }))
}

/// Maximum byte length accepted for a single review note body (64 KiB).
const MAX_NOTE_BODY_BYTES: usize = 65_536;

/// `POST /api/r/{review_id}/notes` — creates a new review note scoped to the resolved repository stream key.
pub async fn create_note(
    ReviewCtx(review): ReviewCtx,
    Json(draft): Json<ReviewNoteDraft>,
) -> Result<(StatusCode, Json<ReviewNote>), ApiError> {
    if draft.body.trim().is_empty() {
        return Err(ApiError::bad_request("note body cannot be empty"));
    }
    if draft.body.len() > MAX_NOTE_BODY_BYTES {
        return Err(ApiError::bad_request(format!(
            "note body exceeds {MAX_NOTE_BODY_BYTES} byte limit"
        )));
    }

    let data = review.data();
    let stream_key = resolve_note_stream_key(&data.ledger, &draft)?;
    let note = review.store.create_note(&review.id, &stream_key, &draft)?;
    record_progress(&review);
    Ok((StatusCode::CREATED, Json(note)))
}

/// `POST /api/r/{review_id}/notes/resolve-all` — resolves all open notes belonging to this review.
pub async fn resolve_all_notes(
    ReviewCtx(review): ReviewCtx,
) -> Result<Json<ResolveAllNotesResponse>, ApiError> {
    let resolved_count = review.store.resolve_all_notes_for_session(&review.id)?;
    record_progress(&review);
    Ok(Json(ResolveAllNotesResponse { resolved_count }))
}

/// `PATCH /api/r/{review_id}/notes/{id}` — updates a review note's body and/or resolved state.
pub async fn update_note(
    ReviewCtx(review): ReviewCtx,
    Path((_review_id, note_id)): Path<(String, String)>,
    Json(body): Json<UpdateNoteRequest>,
) -> Result<Json<ReviewNote>, ApiError> {
    if let Some(text) = body.body.as_deref() {
        if text.trim().is_empty() {
            return Err(ApiError::bad_request("note body cannot be empty"));
        }
        if text.len() > MAX_NOTE_BODY_BYTES {
            return Err(ApiError::bad_request(format!(
                "note body exceeds {MAX_NOTE_BODY_BYTES} byte limit"
            )));
        }
    }
    ensure_note_in_review(&review, &note_id)?;
    let note = review
        .store
        .update_note(&note_id, body.body.as_deref(), body.resolved)?;
    record_progress(&review);
    Ok(Json(note))
}

/// `DELETE /api/r/{review_id}/notes/{id}` — deletes a review note by ID.
pub async fn delete_note(
    ReviewCtx(review): ReviewCtx,
    Path((_review_id, note_id)): Path<(String, String)>,
) -> Result<Json<DeleteNoteResponse>, ApiError> {
    ensure_note_in_review(&review, &note_id)?;
    review.store.delete_note(&note_id)?;
    record_progress(&review);
    Ok(Json(DeleteNoteResponse {
        deleted: true,
        id: note_id,
    }))
}

/// 404s unless the note belongs to this review session.
fn ensure_note_in_review(review: &Review, note_id: &str) -> Result<(), ApiError> {
    let missing = || ApiError::not_found(format!("review note not found: {note_id}"));
    let note = review.store.get_note(note_id)?.ok_or_else(missing)?;
    if note.session_id == review.id {
        Ok(())
    } else {
        Err(missing())
    }
}

/// `POST /api/r/{review_id}/export/agent-prompt` — compiles unresolved notes into an agent-ready fix prompt.
pub async fn export_agent_prompt(
    State(state): State<Arc<AppState>>,
    ReviewCtx(review): ReviewCtx,
    body: Option<Json<ExportPromptRequest>>,
) -> Result<Json<ExportPromptResponse>, ApiError> {
    let data = review.data();
    let loaded = review
        .store
        .load_notes_for_session(&review.id, &data.ledger)?;

    let mut all_notes = loaded.attached;
    all_notes.extend(loaded.changed_notes);

    if let Some(Json(ExportPromptRequest {
        note_ids: Some(ids),
    })) = body
    {
        let selected: HashSet<&str> = ids.iter().map(String::as_str).collect();
        all_notes.retain(|n| selected.contains(n.id.as_str()));
    }

    let spec_names: Vec<String> = data.spec_texts.iter().map(|(n, _)| n.clone()).collect();
    let overrides = state.prompt_overrides();
    let prompt = build_agent_fix_prompt_with_intro(
        &all_notes,
        &data.ledger,
        &spec_names,
        overrides.get(PROMPT_EXPORT_AGENT_FIX).map(String::as_str),
    );
    Ok(Json(ExportPromptResponse { prompt }))
}

/// `POST /api/r/{review_id}/export/markdown` — renders a full Markdown review summary.
pub async fn export_markdown(
    ReviewCtx(review): ReviewCtx,
) -> Result<Json<ExportMarkdownResponse>, ApiError> {
    let data = review.data();
    let plan = review
        .current_plan
        .read()
        .await
        .clone()
        .ok_or_else(|| ApiError::conflict("no review plan available yet"))?;

    let loaded = review
        .store
        .load_notes_for_session(&review.id, &data.ledger)?;

    let mut all_notes = loaded.attached;
    all_notes.extend(loaded.changed_notes);

    let markdown = build_review_markdown(&plan, &all_notes, &data.ledger);
    Ok(Json(ExportMarkdownResponse { markdown }))
}

pub(super) async fn resolve_runtime_provider(
    state: &AppState,
    review: &Review,
    req_provider: Option<&str>,
    req_model: Option<&str>,
    req_effort: Option<&str>,
) -> Result<(Arc<dyn AiProvider>, String), ApiError> {
    let trimmed_model = req_model.map(str::trim).filter(|m| !m.is_empty());
    if let Some(model_id) = trimmed_model
        && !is_valid_model_id(model_id)
    {
        return Err(ApiError::bad_request(
            "model contains invalid or unsupported characters",
        ));
    }

    let trimmed_effort = req_effort.map(str::trim).filter(|e| !e.is_empty());
    if let Some(raw_effort) = trimmed_effort
        && !revbook_ai::is_valid_effort(raw_effort)
    {
        return Err(ApiError::bad_request(format!(
            "invalid effort level: {raw_effort}"
        )));
    }
    let review_effort = review.active_effort.read().await.clone();
    let effective_effort = if let Some(raw_effort) = trimmed_effort {
        revbook_ai::normalize_effort(Some(raw_effort))
    } else {
        review_effort.clone()
    };
    let mut cfg = state.base_config.clone();
    cfg.default_effort = effective_effort.clone();

    let trimmed_provider = req_provider.map(str::trim).filter(|p| !p.is_empty());
    let review_provider = review.provider.read().await.clone();
    let review_model = review.active_model_name.read().await.clone();

    if let Some(p_str) = trimmed_provider {
        if p_str.eq_ignore_ascii_case("none") {
            return Err(ApiError::unavailable(
                "AI provider is set to 'none'; choose claude, codex, agy, or auto",
            ));
        }
        let choice = ProviderChoice::from_str(p_str)?;
        let model_for_choice = if trimmed_model.is_some() {
            trimmed_model
        } else if review_provider
            .as_ref()
            .is_some_and(|rp| rp.name().eq_ignore_ascii_case(p_str))
        {
            review_model.as_deref()
        } else {
            None
        };
        let resolved = state
            .resolve_provider_with_config(choice, model_for_choice, &cfg)
            .await?;
        return Ok((resolved, model_for_choice.unwrap_or("").to_string()));
    }

    if trimmed_model.is_some() || trimmed_effort.is_some() {
        let base_provider_name = review_provider.as_ref().map(|p| p.name().to_string());
        let choice = match base_provider_name.as_deref() {
            Some(name) => ProviderChoice::from_str(name)?,
            None => ProviderChoice::Auto,
        };
        let model_id = trimmed_model.or(review_model.as_deref());
        let resolved = state
            .resolve_provider_with_config(choice, model_id, &cfg)
            .await?;
        return Ok((resolved, model_id.unwrap_or("").to_string()));
    }

    let provider = review_provider.ok_or_else(|| {
        ApiError::unavailable("no AI provider is configured for Explain Selection")
    })?;
    Ok((provider, review_model.unwrap_or_default()))
}

/// `POST /api/r/{review_id}/explain` — generates and caches a sanitized Explain Selection payload.
pub async fn explain_selection(
    State(state): State<Arc<AppState>>,
    ReviewCtx(review): ReviewCtx,
    Json(req): Json<ExplainRequest>,
) -> Result<Response, ApiError> {
    if is_sensitive_path(&req.file_path, &state.base_config.custom_sensitive_globs) {
        return Err(ApiError::forbidden(format!(
            "refusing to explain sensitive file '{}': sensitive files stay local-only",
            req.file_path
        )));
    }
    let (provider, model_name) = resolve_runtime_provider(
        &state,
        &review,
        req.provider.as_deref(),
        req.model.as_deref(),
        req.effort.as_deref(),
    )
    .await?;
    let data = review.data();
    let overrides = state.prompt_overrides();
    let mut payload = scope_prompt_overrides(
        overrides,
        generate_explanation(
            &req,
            &data.ledger,
            &data.repos,
            provider.as_ref(),
            &model_name,
            &review.store,
        ),
    )
    .await?;

    if let Some(html) = payload.sanitized_html.as_ref() {
        let widget_id = state.store_explain_widget(&review.id, html.clone());
        payload.widget_url = Some(format!("/api/r/{}/explain/widget/{widget_id}", review.id));
    }

    Ok(Json(payload).into_response())
}

fn build_sse_callbacks(
    tx: &tokio::sync::mpsc::Sender<Event>,
) -> (ProgressCallback, TextDeltaCallback) {
    let progress_tx = tx.clone();
    let on_progress: ProgressCallback = Arc::new(move |msg: String| {
        let trimmed = msg.trim().to_string();
        if trimmed.is_empty() {
            return;
        }
        let _ = progress_tx.try_send(
            Event::default()
                .event("progress")
                .data(json!({ "message": trimmed }).to_string()),
        );
    });

    let delta_tx = tx.clone();
    let on_delta: TextDeltaCallback = Arc::new(move |delta: String| {
        if delta.is_empty() {
            return;
        }
        let _ = delta_tx.try_send(
            Event::default()
                .event("delta")
                .data(json!({ "delta": delta }).to_string()),
        );
    });

    (on_progress, on_delta)
}

struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

fn channel_to_sse(
    rx: tokio::sync::mpsc::Receiver<Event>,
    task: tokio::task::JoinHandle<()>,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let stream = futures::stream::unfold((rx, AbortOnDrop(task)), |(mut rx, guard)| async move {
        rx.recv()
            .await
            .map(|ev| (Ok::<Event, Infallible>(ev), (rx, guard)))
    });
    Sse::new(stream).keep_alive(KeepAlive::default())
}

/// `POST /api/r/{review_id}/explain/stream` — SSE stream of progress/delta events followed by the Explain Selection payload.
pub async fn explain_selection_stream(
    State(state): State<Arc<AppState>>,
    ReviewCtx(review): ReviewCtx,
    Json(req): Json<ExplainRequest>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, ApiError> {
    if is_sensitive_path(&req.file_path, &state.base_config.custom_sensitive_globs) {
        return Err(ApiError::forbidden(format!(
            "refusing to explain sensitive file '{}': sensitive files stay local-only",
            req.file_path
        )));
    }
    if req.mode == ExplainMode::Ask
        && req.question.as_deref().is_none_or(|q| q.trim().is_empty())
        && req.follow_up.as_deref().is_none_or(|f| f.trim().is_empty())
    {
        return Err(ApiError::bad_request(
            "Ask mode requires a non-empty question about the selected code",
        ));
    }

    let (provider, model_name) = resolve_runtime_provider(
        &state,
        &review,
        req.provider.as_deref(),
        req.model.as_deref(),
        req.effort.as_deref(),
    )
    .await?;

    let (tx, rx) = tokio::sync::mpsc::channel::<Event>(256);
    let state_clone = state.clone();
    let review_clone = review.clone();
    let overrides = state.prompt_overrides();

    let handle = tokio::spawn(async move {
        let _ = tx
            .send(
                Event::default().event("progress").data(
                    json!({ "message": format!("Running {} ({})…", provider.name(), if model_name.is_empty() { "default" } else { &model_name }) })
                        .to_string(),
                ),
            )
            .await;

        let (on_progress, on_delta) = build_sse_callbacks(&tx);
        let data = review_clone.data();
        match scope_prompt_overrides(
            overrides,
            generate_explanation_streaming(
                &req,
                &data.ledger,
                &data.repos,
                provider.as_ref(),
                &model_name,
                &review_clone.store,
                Some(on_progress),
                Some(on_delta),
            ),
        )
        .await
        {
            Ok(mut payload) => {
                if let Some(html) = payload.sanitized_html.as_ref() {
                    let widget_id =
                        state_clone.store_explain_widget(&review_clone.id, html.clone());
                    payload.widget_url = Some(format!(
                        "/api/r/{}/explain/widget/{widget_id}",
                        review_clone.id
                    ));
                }
                let data_json =
                    serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_string());
                let _ = tx
                    .send(Event::default().event("result").data(data_json))
                    .await;
            }
            Err(err) => {
                let api_err = ApiError::from(err);
                let _ = tx
                    .send(
                        Event::default()
                            .event("error")
                            .data(json!({ "error": api_err.message() }).to_string()),
                    )
                    .await;
            }
        }
    });

    Ok(channel_to_sse(rx, handle))
}

/// `POST /api/r/{review_id}/file-summary` — generates (or loads from cache) a crisp context paragraph for one file.
pub async fn summarize_file(
    State(state): State<Arc<AppState>>,
    ReviewCtx(review): ReviewCtx,
    Json(req): Json<FileSummaryRequest>,
) -> Result<Json<FileSummaryResponse>, ApiError> {
    let (provider, model_name) = resolve_runtime_provider(
        &state,
        &review,
        req.provider.as_deref(),
        req.model.as_deref(),
        req.effort.as_deref(),
    )
    .await?;
    let data = review.data();
    let overrides = state.prompt_overrides();
    let resp = scope_prompt_overrides(
        overrides,
        generate_file_summary(
            &req,
            &data.ledger,
            provider.as_ref(),
            &model_name,
            &review.store,
        ),
    )
    .await?;
    Ok(Json(resp))
}

/// `POST /api/r/{review_id}/file-summary/stream` — SSE stream emitting live progress, Markdown deltas, and cached FileSummaryResponse.
pub async fn file_summary_stream(
    State(state): State<Arc<AppState>>,
    ReviewCtx(review): ReviewCtx,
    Json(req): Json<FileSummaryRequest>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, ApiError> {
    let (provider, model_name) = resolve_runtime_provider(
        &state,
        &review,
        req.provider.as_deref(),
        req.model.as_deref(),
        req.effort.as_deref(),
    )
    .await?;

    let (tx, rx) = tokio::sync::mpsc::channel::<Event>(256);
    let review_clone = review.clone();
    let overrides = state.prompt_overrides();

    let handle = tokio::spawn(async move {
        let _ = tx
            .send(
                Event::default().event("progress").data(
                    json!({
                        "message": format!(
                            "Summarizing {} with {} ({})…",
                            req.file_path,
                            provider.name(),
                            if model_name.is_empty() { "default" } else { &model_name }
                        )
                    })
                    .to_string(),
                ),
            )
            .await;

        let (on_progress, on_delta) = build_sse_callbacks(&tx);
        let data = review_clone.data();
        match scope_prompt_overrides(
            overrides,
            stream_file_summary(
                &req,
                &data.ledger,
                provider.as_ref(),
                &model_name,
                &review_clone.store,
                Some(on_progress),
                Some(on_delta),
            ),
        )
        .await
        {
            Ok(resp) => {
                let data_json = serde_json::to_string(&resp).unwrap_or_else(|_| "{}".to_string());
                let _ = tx
                    .send(Event::default().event("result").data(data_json))
                    .await;
            }
            Err(err) => {
                let api_err = ApiError::from(err);
                let _ = tx
                    .send(
                        Event::default()
                            .event("error")
                            .data(json!({ "error": api_err.message() }).to_string()),
                    )
                    .await;
            }
        }
    });

    Ok(channel_to_sse(rx, handle))
}

/// `POST /api/r/{review_id}/explain/chat/stream` — multi-turn Ask chat SSE stream emitting progress, live deltas, and token usage.
pub async fn explain_chat_stream(
    State(state): State<Arc<AppState>>,
    ReviewCtx(review): ReviewCtx,
    Json(req): Json<AskChatRequest>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, ApiError> {
    if is_sensitive_path(&req.file_path, &state.base_config.custom_sensitive_globs) {
        return Err(ApiError::forbidden(format!(
            "refusing to chat about sensitive file '{}': sensitive files stay local-only",
            req.file_path
        )));
    }
    if req
        .messages
        .last()
        .is_none_or(|m| m.role != "user" || m.content.trim().is_empty())
    {
        return Err(ApiError::bad_request(
            "Ask chat requires a non-empty user message",
        ));
    }

    let (provider, model_name) = resolve_runtime_provider(
        &state,
        &review,
        req.provider.as_deref(),
        req.model.as_deref(),
        req.effort.as_deref(),
    )
    .await?;

    let (tx, rx) = tokio::sync::mpsc::channel::<Event>(256);
    let review_clone = review.clone();
    let overrides = state.prompt_overrides();

    let handle = tokio::spawn(async move {
        let _ = tx
            .send(
                Event::default()
                    .event("progress")
                    .data(json!({ "message": "Thinking…" }).to_string()),
            )
            .await;

        let (on_progress, on_delta) = build_sse_callbacks(&tx);
        let data = review_clone.data();
        match scope_prompt_overrides(
            overrides,
            stream_ask_chat(
                &req,
                &data.ledger,
                &data.repos,
                provider.as_ref(),
                &model_name,
                Some(on_progress),
                Some(on_delta),
            ),
        )
        .await
        {
            Ok(resp) => {
                let data_json = serde_json::to_string(&resp).unwrap_or_else(|_| "{}".to_string());
                let _ = tx
                    .send(Event::default().event("result").data(data_json))
                    .await;
            }
            Err(err) => {
                let api_err = ApiError::from(err);
                let _ = tx
                    .send(
                        Event::default()
                            .event("error")
                            .data(json!({ "error": api_err.message() }).to_string()),
                    )
                    .await;
            }
        }
    });

    Ok(channel_to_sse(rx, handle))
}

/// `DELETE /api/r/{review_id}/explain/chat/session/{session_id}` — closes a warm persistent CLI chat session.
pub async fn close_ask_chat_session(
    State(state): State<Arc<AppState>>,
    ReviewCtx(_review): ReviewCtx,
    Path((_review_id, session_id)): Path<(String, String)>,
) -> Result<StatusCode, ApiError> {
    state.agy_chat_sessions.close_session(&session_id).await;
    Ok(StatusCode::NO_CONTENT)
}

/// `GET /api/r/{review_id}/explain/widget/{widget_id}` — serves a sanitized interactive Explain widget under its own strict CSP.
pub async fn get_explain_widget(
    State(state): State<Arc<AppState>>,
    ReviewCtx(review): ReviewCtx,
    Path((_review_id, widget_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let html = state
        .get_explain_widget(&review.id, &widget_id)
        .ok_or_else(|| ApiError::not_found("explain widget not found"))?;
    let mut resp = (StatusCode::OK, html).into_response();
    let headers = resp.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(EXPLAIN_WIDGET_CSP),
    );
    headers.insert(
        header::X_FRAME_OPTIONS,
        HeaderValue::from_static("SAMEORIGIN"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(resp)
}

fn resolve_note_stream_key(
    ledger: &HunkLedger,
    draft: &ReviewNoteDraft,
) -> Result<String, ApiError> {
    if let Some(repo_id) = draft.repo_id.as_deref() {
        return ledger
            .repos
            .iter()
            .find(|r| r.repo_id.as_str() == repo_id)
            .map(|r| r.stream_key.clone())
            .ok_or_else(|| ApiError::not_found(format!("unknown repository '{repo_id}'")));
    }

    if let Some(hash) = draft.content_hash.as_deref()
        && let Some(repo_id) = ledger.files.iter().find_map(|f| {
            f.hunks
                .iter()
                .any(|h| h.content_hash.as_str() == hash)
                .then_some(f.repo_id.as_str())
        })
        && let Some(repo) = ledger.repos.iter().find(|r| r.repo_id.as_str() == repo_id)
    {
        return Ok(repo.stream_key.clone());
    }

    if let Some(hunk_id) = draft.hunk_id.as_deref()
        && let Some(repo_id) = ledger.files.iter().find_map(|f| {
            f.hunks
                .iter()
                .any(|h| h.id.as_str() == hunk_id)
                .then_some(f.repo_id.as_str())
        })
        && let Some(repo) = ledger.repos.iter().find(|r| r.repo_id.as_str() == repo_id)
    {
        return Ok(repo.stream_key.clone());
    }

    Ok(ledger
        .repos
        .first()
        .map(|r| r.stream_key.clone())
        .unwrap_or_else(|| "default".to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn abort_on_drop_cancels_spawned_sse_task() {
        let task = tokio::spawn(async {
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
        });
        let abort_handle = task.abort_handle();
        {
            let _guard = AbortOnDrop(task);
            assert!(!abort_handle.is_finished());
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        assert!(abort_handle.is_finished());
    }
}
