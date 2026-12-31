mod cli_upgrade;
mod codebase;
mod files_and_spa;
mod notes_and_export;
mod prompts;
mod review;

use std::collections::HashMap;
use std::sync::Arc;

use axum::Json;
use axum::extract::{FromRequestParts, Path, Query, State};
use axum::http::request::Parts;
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use hunkweave_ai::provider::AiError;
use hunkweave_core::collect::CollectError;
use hunkweave_core::types::CoreError;
use serde::{Deserialize, Serialize};

use crate::review::Review;
use crate::{AppState, ReviewLookupError};

pub use cli_upgrade::{CliUpgradeRequest, CliUpgradeResponse, check_cli_upgrade, run_cli_upgrade};
pub use codebase::{
    BlastRadiusResponse, ContextSyncRequest, ContextSyncResponse, ExploreLocateRequest,
    ExplorePreviewRequest, ExploreStartRequest, ExploreStartResponse, ExternalCallerGroup,
    ExternalCallerSite, FoldingRequest, FoldingResponse, HydrateContextRequest,
    HydrateContextResponse, ReviewRepoQuery, StartRepoPathQuery, WalkthroughLine,
    WalkthroughRequest, WalkthroughResponse, WalkthroughStep, generate_walkthrough,
    get_blast_radius, get_file_folding, get_review_context_health, get_review_doc_drift,
    get_review_repo_map, get_start_context_health, get_start_doc_drift, get_start_repo_map,
    hydrate_context, locate_explore_task, preview_explore, start_explore,
    sync_context_from_review, sync_review_index, sync_start_index,
};
pub use files_and_spa::{
    CallSitesQuery, FileContextQuery, FileContextResponse, get_call_sites, get_file_context,
    static_spa_handler,
};
pub use notes_and_export::{
    ChapterReviewedRequest, ChapterReviewedResponse, DeleteNoteResponse, ExportMarkdownResponse,
    ExportPromptRequest, ExportPromptResponse, HunkStatusRequest, HunkStatusResponse,
    ResetProgressResponse, ResolveAllNotesResponse, UpdateNoteRequest, close_ask_chat_session,
    create_note, delete_note, explain_chat_stream, explain_selection, explain_selection_stream,
    export_agent_prompt, export_markdown, file_summary_stream, get_explain_widget,
    reset_review_progress, resolve_all_notes, set_chapter_reviewed, set_hunk_status,
    summarize_file, update_note,
};
pub use prompts::{
    PromptItem, PromptsResponse, UpdatePromptRequest, list_prompts, reset_all_prompts,
    reset_prompt, update_prompt,
};
pub(crate) use review::record_progress;
pub use review::{
    CloseReviewResponse, RefreshRequest, RerunResponse, ReviewListItem, RevisionResponse,
    SessionResponse, WatchResponse, close_review, get_revision, get_session, list_reviews,
    refresh_review, rerun_analysis, stream_analysis, watch_review,
};

pub use hunkweave_core::types::HealthResponse;

/// `GET /api/v1/health` (and `/api/health`) — machine-readable server capabilities and status for IDE clients.
pub async fn api_health(State(state): State<Arc<AppState>>) -> Json<HealthResponse> {
    Json(HealthResponse {
        api_version: 1,
        server_version: env!("CARGO_PKG_VERSION").to_string(),
        embed_ui: cfg!(feature = "embed-ui"),
        open_reviews: state.reviews.len(),
        providers: ["claude", "codex", "agy", "copilot"]
            .map(String::from)
            .to_vec(),
    })
}

#[derive(Debug, Deserialize)]
pub struct AuthQuery {
    pub token: Option<String>,
    #[serde(default)]
    pub next: Option<String>,
}

#[derive(Debug, Serialize)]
struct ApiErrorBody {
    error: String,
}

#[derive(Debug)]
pub struct ApiError {
    status: StatusCode,
    message: String,
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl ApiError {
    pub(crate) fn bad_request(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            message: msg.into(),
        }
    }

    pub(crate) fn not_found(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            message: msg.into(),
        }
    }

    pub(crate) fn forbidden(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::FORBIDDEN,
            message: msg.into(),
        }
    }

    pub(crate) fn conflict(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::CONFLICT,
            message: msg.into(),
        }
    }

    pub(crate) fn unavailable(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::SERVICE_UNAVAILABLE,
            message: msg.into(),
        }
    }

    pub fn internal(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            message: msg.into(),
        }
    }

    pub(crate) fn is_timeout(&self) -> bool {
        self.status == StatusCode::GATEWAY_TIMEOUT
    }

    pub(crate) fn message(&self) -> String {
        self.message.clone()
    }

    pub(crate) fn bad_gateway(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_GATEWAY,
            message: msg.into(),
        }
    }

    pub(crate) fn gateway_timeout(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::GATEWAY_TIMEOUT,
            message: msg.into(),
        }
    }
}

impl From<CoreError> for ApiError {
    fn from(err: CoreError) -> Self {
        match err {
            CoreError::NotFound(msg) => Self::not_found(msg),
            CoreError::InvalidConfig(msg) => Self::bad_request(msg),
            other => Self::internal(other.to_string()),
        }
    }
}

impl From<AiError> for ApiError {
    fn from(err: AiError) -> Self {
        match err {
            AiError::Config(msg) => Self::bad_request(msg),
            AiError::ProviderNotFound(msg) => Self::unavailable(msg),
            err @ AiError::AuthRequired { .. } => Self::unavailable(err.to_string()),
            AiError::Forbidden(msg) => Self::forbidden(msg),
            AiError::NotFound(msg) => Self::not_found(msg),
            other => Self::internal(other.to_string()),
        }
    }
}

/// The review named by the `{review_id}` path segment, rebuilt from its saved selection if needed.
/// A PR review that is not in memory is not rebuilt here; see [`ReopenCtx`].
pub struct ReviewCtx(pub Arc<Review>);

/// Like [`ReviewCtx`], but also rebuilds a PR review, fetching it again: open and refresh only.
pub struct ReopenCtx(pub Arc<Review>);

async fn review_from_parts(
    parts: &mut Parts,
    state: &Arc<AppState>,
    reopen: bool,
) -> Result<Arc<Review>, ApiError> {
    let params = Path::<HashMap<String, String>>::from_request_parts(parts, state)
        .await
        .map_err(|_| ApiError::not_found("review not found"))?;
    let id = params
        .0
        .get("review_id")
        .ok_or_else(|| ApiError::not_found("review not found"))?;
    Ok(state.review_or_rebuild(id, reopen).await?)
}

impl FromRequestParts<Arc<AppState>> for ReviewCtx {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &Arc<AppState>,
    ) -> Result<Self, Self::Rejection> {
        review_from_parts(parts, state, false).await.map(Self)
    }
}

impl FromRequestParts<Arc<AppState>> for ReopenCtx {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &Arc<AppState>,
    ) -> Result<Self, Self::Rejection> {
        review_from_parts(parts, state, true).await.map(Self)
    }
}

impl From<ReviewLookupError> for ApiError {
    fn from(err: ReviewLookupError) -> Self {
        match err {
            ReviewLookupError::NotFound => Self::not_found("review not found"),
            not_open @ ReviewLookupError::NotOpen => Self::not_found(not_open.to_string()),
            ReviewLookupError::Collect(
                gone @ (CollectError::MissingRepo(_) | CollectError::MissingSpec(_)),
            ) => Self {
                status: StatusCode::GONE,
                message: gone.to_string(),
            },
            ReviewLookupError::Collect(CollectError::PullRequest(msg)) => Self::bad_gateway(msg),
            ReviewLookupError::Collect(CollectError::Core(core)) => core.into(),
            ReviewLookupError::Core(core) => core.into(),
            ReviewLookupError::Api(err) => err,
        }
    }
}

/// Only `/r/<id>` with a plain id is accepted as a post-auth destination.
fn safe_review_path(next: Option<&str>) -> Option<String> {
    let id = next?.strip_prefix("/r/")?;
    let plain = !id.is_empty()
        && id.len() <= 80
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    plain.then(|| format!("/r/{id}"))
}

fn launch_review_path(state: &AppState) -> Option<String> {
    state
        .launch_review_id
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .map(|id| format!("/r/{id}"))
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let message = if self.status == StatusCode::INTERNAL_SERVER_ERROR {
            eprintln!("[hunkweave] internal server error: {}", self.message);
            "internal server error".to_string()
        } else {
            self.message
        };
        (self.status, Json(ApiErrorBody { error: message })).into_response()
    }
}

/// `GET /auth?token=<T>&next=/r/<id>` — validates and consumes the single-use launch token, sets `HttpOnly; SameSite=Strict` cookie, redirects to a local review route.
pub async fn auth_handshake(
    State(state): State<Arc<AppState>>,
    Query(query): Query<AuthQuery>,
) -> Response {
    let Some(token) = query.token.as_deref() else {
        return (StatusCode::UNAUTHORIZED, "missing launch token").into_response();
    };
    if let Err(msg) = state.consume_launch_token(token) {
        return (StatusCode::UNAUTHORIZED, msg).into_response();
    }

    let cookie_header = format!(
        "{}={}; HttpOnly; SameSite=Strict; Path=/",
        state.session_cookie_name(),
        state.session_cookie
    );

    let location = safe_review_path(query.next.as_deref())
        .or_else(|| launch_review_path(&state))
        .unwrap_or_else(|| "/".to_string());
    let mut resp = (StatusCode::FOUND, [(header::LOCATION, location)]).into_response();
    let headers = resp.headers_mut();
    if let Ok(val) = HeaderValue::from_str(&cookie_header) {
        headers.insert(header::SET_COOKIE, val);
    }
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    resp
}

/// Fallback for unmatched `/api/*` paths so API misses return 404 JSON rather than `index.html`.
pub async fn api_not_found() -> Response {
    (
        StatusCode::NOT_FOUND,
        Json(ApiErrorBody {
            error: "API endpoint not found".to_string(),
        }),
    )
        .into_response()
}
