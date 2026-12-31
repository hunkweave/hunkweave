use std::collections::HashSet;
use std::path::PathBuf;
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use axum::Json;
use axum::extract::{Path, Query, State};
use hunkweave_ai::analyzer::StrategyKind;
use hunkweave_ai::provider::ProviderChoice;
use hunkweave_core::collect::{
    ReviewData, apply_exclude_filters, collect_review_data, collect_unfiltered_review_data,
};
use hunkweave_core::discover::{ScopeChoice, SendSummary, send_summary};
use hunkweave_core::selection::{ReviewContextItem, ReviewSelection, normalize_exclude_globs};
use hunkweave_core::types::{CoreError, FileRole, NoiseClass};
use serde::{Deserialize, Serialize};

use crate::AppState;
use crate::review::Review;
use crate::routes::{ApiError, ReopenCtx};

use super::prs::{canonical_pr_urls, pr_selection, remembered_repos};
use super::repos::{RepoScopeBody, selection_for};
use super::{AnalysisChoice, LAST_ANALYSIS_KEY, START_TIMEOUT, StartOptions, blocking_bounded};

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct StartRequest {
    #[serde(default)]
    pub repos: Vec<RepoScopeBody>,
    #[serde(default)]
    pub prs: Vec<String>,
    #[serde(flatten)]
    pub options: StartOptions,
    #[serde(default)]
    pub context_items: Vec<ReviewContextItem>,
    #[serde(default)]
    pub group_id: Option<String>,
    /// The fingerprint of the preview the user consented to; required for an AI start.
    #[serde(default)]
    pub fingerprint: Option<String>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct StartResponse {
    pub review_id: String,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct ContextDraftRequest {
    #[serde(default)]
    pub context_items: Vec<ReviewContextItem>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct ContextDraftResponse {
    pub context_items: Vec<ReviewContextItem>,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct ForkContextRequest {
    pub context_items: Vec<ReviewContextItem>,
    #[serde(default)]
    pub fingerprint: Option<String>,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct VerificationVersionRequest {
    #[serde(default)]
    pub fingerprint: Option<String>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct ForkContextPreview {
    pub preview: StartPreview,
    pub title: String,
    pub strategy: String,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct RepoPreview {
    pub path: String,
    pub files: usize,
    pub added: usize,
    pub removed: usize,
}

/// What a preview depends on; analysis choices (intent, provider, model) are shown by the client.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct PreviewRequest {
    #[serde(default)]
    pub repos: Vec<RepoScopeBody>,
    #[serde(default)]
    pub prs: Vec<String>,
    #[serde(default)]
    pub spec_paths: Vec<String>,
    #[serde(default)]
    pub context_items: Vec<ReviewContextItem>,
    #[serde(default)]
    pub exclude_globs: Vec<String>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct PreviewFileItem {
    pub repo_id: String,
    pub repo_name: String,
    pub rel_path: String,
    pub role: FileRole,
    pub noise: NoiseClass,
    pub is_sensitive: bool,
    pub added: usize,
    pub removed: usize,
    pub excluded: bool,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct StartPreview {
    pub repos: Vec<RepoPreview>,
    pub send: SendSummary,
    pub commit_subjects: usize,
    pub spec_names: Vec<String>,
    /// PR titles and descriptions sent as context.
    pub pr_specs: usize,
    /// Identifies the previewed data; Start must send it back unchanged.
    pub fingerprint: String,
    #[serde(default)]
    pub files: Vec<PreviewFileItem>,
}

const MAX_CONTEXT_ITEMS: usize = 100;
const MAX_CONTEXT_BYTES: usize = 8 * 1024 * 1024;
const CONTEXT_DRAFT_KEY: &str = "start_context_draft";

/// `GET /api/start/draft` — saved editor context waiting to be reviewed.
pub async fn get_context_draft(
    State(state): State<Arc<AppState>>,
) -> Result<Json<ContextDraftResponse>, ApiError> {
    let context_items: Vec<ReviewContextItem> = state
        .store
        .get_setting(CONTEXT_DRAFT_KEY)?
        .map(|json| serde_json::from_str(&json))
        .transpose()
        .map_err(|err| ApiError::internal(format!("could not read saved context draft: {err}")))?
        .unwrap_or_default();
    if let Err(err) =
        validate_context_items(&context_items, &state.base_config.custom_sensitive_globs)
    {
        eprintln!("[hunkweave] ignoring invalid saved context draft: {}", err.message());
        return Ok(Json(ContextDraftResponse {
            context_items: Vec::new(),
        }));
    }
    Ok(Json(ContextDraftResponse { context_items }))
}

/// `PUT /api/start/draft` — persists editor context across IDE and server restarts.
pub async fn save_context_draft(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ContextDraftRequest>,
) -> Result<Json<ContextDraftResponse>, ApiError> {
    validate_context_items(&req.context_items, &state.base_config.custom_sensitive_globs)?;
    let json = serde_json::to_string(&req.context_items)
        .map_err(|err| ApiError::internal(format!("could not save context draft: {err}")))?;
    state.store.set_setting(CONTEXT_DRAFT_KEY, &json)?;
    Ok(Json(ContextDraftResponse {
        context_items: req.context_items,
    }))
}

fn validate_context_items(
    context_items: &[ReviewContextItem],
    custom_sensitive_globs: &[String],
) -> Result<(), ApiError> {
    if context_items.len() > MAX_CONTEXT_ITEMS {
        return Err(ApiError::bad_request(
            "at most 100 context items can be added",
        ));
    }
    let mut total_context_bytes = 0usize;
    for item in context_items {
        if item.name.trim().is_empty()
            || item.name.len() > 512
            || item.name.contains('\0')
            || item.content.trim().is_empty()
        {
            return Err(ApiError::bad_request(
                "context items need a name and non-empty content",
            ));
        }
        let (candidate, _) = hunkweave_core::collect::parse_context_item_path_and_line(&item.name);
        if hunkweave_core::noise::is_sensitive_path(&candidate, custom_sensitive_globs) {
            return Err(ApiError::bad_request(format!(
                "context item '{}' refers to a sensitive file",
                item.name
            )));
        }
        if item.content.len() as u64 > hunkweave_core::collect::MAX_SPEC_FILE_BYTES {
            return Err(ApiError::bad_request(format!(
                "context item '{}' exceeds {} MiB",
                item.name,
                hunkweave_core::collect::MAX_SPEC_FILE_BYTES / (1024 * 1024)
            )));
        }
        if item.content.contains('\0') {
            return Err(ApiError::bad_request(format!(
                "context item '{}' contains binary data",
                item.name
            )));
        }
        total_context_bytes = total_context_bytes.saturating_add(item.content.len());
        if total_context_bytes > MAX_CONTEXT_BYTES {
            return Err(ApiError::bad_request("combined context exceeds 8 MiB"));
        }
    }
    Ok(())
}

fn context_fork(
    base: &Review,
    new_items: Vec<ReviewContextItem>,
    custom_sensitive_globs: &[String],
) -> Result<(ReviewSelection, ReviewData, String), ApiError> {
    if new_items.is_empty() {
        return Err(ApiError::bad_request(
            "add at least one context item before creating a review version",
        ));
    }
    let mut selection = base.selection();
    // A context fork is a snapshot fork, not another verification version of the source's parent.
    selection.verification_parent_id = None;
    let mut data = (*base.data()).clone();
    let mut added = 0usize;
    for item in new_items {
        if selection.context_items.contains(&item) {
            continue;
        }
        selection.context_items.push(item.clone());
        data.spec_texts
            .push((item.name.clone(), item.content.clone()));
        added += 1;
    }
    if added == 0 {
        return Err(ApiError::conflict(
            "all added context is already included in this review",
        ));
    }
    validate_context_items(&selection.context_items, custom_sensitive_globs)?;
    let title = format!("{} (+{added} context)", base.title());
    Ok((selection, data, title))
}

fn context_fork_preview(
    selection: &ReviewSelection,
    data: &ReviewData,
    title: String,
) -> ForkContextPreview {
    let repos = selection
        .repos
        .iter()
        .map(|repo| {
            let files: Vec<_> = data
                .ledger
                .files
                .iter()
                .filter(|file| file.repo_id.as_str() == repo.repo_id)
                .collect();
            RepoPreview {
                path: repo.root.display().to_string(),
                files: files.len(),
                added: files.iter().map(|file| file.added_lines).sum(),
                removed: files.iter().map(|file| file.removed_lines).sum(),
            }
        })
        .collect();
    let spec_names = selection
        .spec_paths
        .iter()
        .map(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("spec")
                .to_string()
        })
        .chain(selection.context_items.iter().map(|item| item.name.clone()))
        .collect();
    let files = data
        .ledger
        .files
        .iter()
        .take(500)
        .map(|file| {
            let repo_name = selection
                .repos
                .iter()
                .find(|r| r.repo_id == file.repo_id.as_str())
                .and_then(|r| r.root.file_name())
                .and_then(|n| n.to_str())
                .unwrap_or_else(|| file.repo_id.as_str())
                .to_string();
            PreviewFileItem {
                repo_id: file.repo_id.to_string(),
                repo_name,
                rel_path: file.rel_path.clone(),
                role: file.role,
                noise: file.noise,
                is_sensitive: file.is_sensitive,
                added: file.added_lines,
                removed: file.removed_lines,
                excluded: false,
            }
        })
        .collect();
    ForkContextPreview {
        preview: StartPreview {
            repos,
            send: send_summary(&data.ledger),
            commit_subjects: data.commit_subjects.len(),
            spec_names,
            pr_specs: selection.extra_specs.len(),
            fingerprint: preview_fingerprint(selection, data),
            files,
        },
        title,
        strategy: selection.strategy.clone(),
    }
}

/// Previews a new context version from the exact in-memory snapshot of an open review.
pub async fn preview_context_fork(
    State(state): State<Arc<AppState>>,
    Path(review_id): Path<String>,
    Json(req): Json<ForkContextRequest>,
) -> Result<Json<ForkContextPreview>, ApiError> {
    let base = state
        .reviews
        .get(&review_id)
        .ok_or_else(|| ApiError::conflict("open the review before creating a context version"))?;
    let (selection, data, title) = context_fork(
        &base,
        req.context_items,
        &state.base_config.custom_sensitive_globs,
    )?;
    Ok(Json(context_fork_preview(&selection, &data, title)))
}

/// Creates a new review from an open review's snapshot plus additional editor context.
pub async fn start_context_fork(
    State(state): State<Arc<AppState>>,
    Path(review_id): Path<String>,
    Json(req): Json<ForkContextRequest>,
) -> Result<Json<StartResponse>, ApiError> {
    let base = state
        .reviews
        .get(&review_id)
        .ok_or_else(|| ApiError::conflict("open the review before creating a context version"))?;
    let (mut selection, data, title) = context_fork(
        &base,
        req.context_items,
        &state.base_config.custom_sensitive_globs,
    )?;
    let preview = context_fork_preview(&selection, &data, title.clone());
    if req.fingerprint.as_deref() != Some(&preview.preview.fingerprint) {
        return Err(ApiError::conflict(
            "the review snapshot changed since preview",
        ));
    }
    let strategy = *base.strategy.read().await;
    let provider = base.provider.read().await.clone();
    if strategy != StrategyKind::None && provider.is_none() {
        return Err(ApiError::conflict(
            "the source review's AI provider is no longer available",
        ));
    }
    selection.strategy = strategy.to_string();
    selection.provider = if strategy == StrategyKind::None {
        None
    } else {
        Some(base.active_provider_name.read().await.clone())
    };
    selection.model = base.active_model_name.read().await.clone();
    selection.effort = base.active_effort.read().await.clone();
    let id = selection.review_id();
    if state.reviews.get(&id).is_some() {
        return Ok(Json(StartResponse { review_id: id }));
    }
    let mut config = base.base_config.clone();
    config.default_model = selection.model.clone();
    config.default_effort = selection.effort.clone();
    let review = Review::new(
        id.clone(),
        title,
        selection,
        data,
        state.store.clone(),
        provider,
        strategy,
        config,
    );
    let opened = state.open_review(review).await?;
    let _ = state.store.clone_notes_to_session(&base.id, &id)?;
    let _ = state.store.clone_reviewed_to_session(&base.id, &id)?;
    if strategy == StrategyKind::None {
        opened.settle_plan_offline().await;
    } else {
        state
            .start_analysis(opened, false)
            .map_err(|err| ApiError::conflict(err.to_string()))?;
    }
    Ok(Json(StartResponse { review_id: id }))
}

/// Previews a separate verification review from the source selection collected as it is now.
pub async fn preview_verification_version(
    State(state): State<Arc<AppState>>,
    ReopenCtx(base): ReopenCtx,
) -> Result<Json<ForkContextPreview>, ApiError> {
    let (selection, data) = state.recollect(base.selection()).await?;
    ensure_verification_content(&selection, &data)?;
    Ok(Json(verification_version_preview(
        &selection,
        &data,
        &base.title(),
    )))
}

/// Starts a separately identified review after the user consents to the current diff preview.
pub async fn start_verification_version(
    State(state): State<Arc<AppState>>,
    ReopenCtx(base): ReopenCtx,
    Json(req): Json<VerificationVersionRequest>,
) -> Result<Json<StartResponse>, ApiError> {
    let (mut selection, data) = state.recollect(base.selection()).await?;
    ensure_verification_content(&selection, &data)?;
    let preview = verification_version_preview(&selection, &data, &base.title());
    if req.fingerprint.as_deref() != Some(&preview.preview.fingerprint) {
        return Err(ApiError::conflict(
            "the working diff changed since verification preview",
        ));
    }
    let title = preview.title.clone();

    let strategy = *base.strategy.read().await;
    let provider = base.provider.read().await.clone();
    if strategy != StrategyKind::None && provider.is_none() {
        return Err(ApiError::conflict(
            "the source review's AI provider is no longer available",
        ));
    }
    let fingerprint_suffix = &preview.preview.fingerprint[..12];
    selection.verification_parent_id = Some(base.id.clone());
    selection.session_name = Some(format!(
        "{}-verification-{fingerprint_suffix}",
        selection.session_name.as_deref().unwrap_or_default()
    ));
    selection.strategy = strategy.to_string();
    selection.provider = if strategy == StrategyKind::None {
        None
    } else {
        Some(base.active_provider_name.read().await.clone())
    };
    selection.model = base.active_model_name.read().await.clone();
    selection.effort = base.active_effort.read().await.clone();
    let id = selection.review_id();
    if state.reviews.get(&id).is_some() {
        return Ok(Json(StartResponse { review_id: id }));
    }
    let mut config = base.base_config.clone();
    config.default_model = selection.model.clone();
    config.default_effort = selection.effort.clone();
    let review = Review::new(
        id.clone(),
        title,
        selection,
        data,
        state.store.clone(),
        provider,
        strategy,
        config,
    );
    let opened = state.open_review(review).await?;
    let _ = state.store.clone_notes_to_session(&base.id, &id)?;
    let _ = state.store.clone_reviewed_to_session(&base.id, &id)?;
    if strategy == StrategyKind::None {
        opened.settle_plan_offline().await;
    } else {
        state
            .start_analysis(opened, false)
            .map_err(|err| ApiError::conflict(err.to_string()))?;
    }
    Ok(Json(StartResponse { review_id: id }))
}

fn ensure_verification_content(
    selection: &ReviewSelection,
    data: &ReviewData,
) -> Result<(), ApiError> {
    if data.ledger.files.is_empty()
        && selection.context_items.is_empty()
        && selection.spec_paths.is_empty()
        && selection.extra_specs.is_empty()
    {
        return Err(ApiError::bad_request(
            "there are no current changes or context to verify",
        ));
    }
    Ok(())
}

fn verification_version_preview(
    selection: &ReviewSelection,
    data: &ReviewData,
    source_title: &str,
) -> ForkContextPreview {
    let mut preview = context_fork_preview(selection, data, String::new());
    preview.title = format!(
        "{source_title} (verification {})",
        &preview.preview.fingerprint[..6]
    );
    preview
}

/// What the preview showed: the ledger, commit subjects and the spec files (not the intent,
/// which the page shows from its own state).
fn preview_fingerprint(selection: &ReviewSelection, data: &ReviewData) -> String {
    let mut hasher = blake3::Hasher::new();
    let mut put = |text: &str| {
        hasher.update(&(text.len() as u64).to_le_bytes());
        hasher.update(text.as_bytes());
    };
    put(&data.ledger.ledger_fingerprint());
    put(&data.commit_subjects.len().to_string());
    for subject in &data.commit_subjects {
        put(subject);
    }
    // Spec files come first in `spec_texts`, in `spec_paths` order.
    let specs = &data.spec_texts[..selection.spec_paths.len().min(data.spec_texts.len())];
    put(&specs.len().to_string());
    for (name, body) in specs {
        put(name);
        put(&blake3::hash(body.as_bytes()).to_hex());
    }
    // PR titles and descriptions are sent too.
    put(&selection.extra_specs.len().to_string());
    for (name, body) in &selection.extra_specs {
        put(name);
        put(&blake3::hash(body.as_bytes()).to_hex());
    }
    put(&selection.context_items.len().to_string());
    for item in &selection.context_items {
        put(&item.name);
        put(&blake3::hash(item.content.as_bytes()).to_hex());
    }
    let excludes = normalize_exclude_globs(&selection.exclude_globs);
    put(&excludes.len().to_string());
    for pattern in &excludes {
        put(pattern);
    }
    hasher.finalize().to_hex().to_string()
}

/// An AI run names its provider: the client sends the one its Start button shows.
fn require_provider(options: &StartOptions) -> Result<StrategyKind, ApiError> {
    let strategy = StrategyKind::from_str(options.strategy.trim())?;
    let named = options
        .provider
        .as_deref()
        .is_some_and(|p| !p.trim().is_empty());
    if strategy != StrategyKind::None && !named {
        return Err(ApiError::bad_request("pick a provider for the AI analysis"));
    }
    Ok(strategy)
}

/// Collects the request's diff on a heavy-job slot; PRs are fetched first.
async fn collect_with(
    state: &AppState,
    repos: Vec<RepoScopeBody>,
    prs: Vec<String>,
    options: StartOptions,
    context_items: Vec<ReviewContextItem>,
    what: &'static str,
    filtered: bool,
) -> Result<(ReviewSelection, ReviewData), ApiError> {
    let has_context_target =
        !context_items.is_empty() || options.spec_paths.iter().any(|p| !p.trim().is_empty());
    match (repos.is_empty(), prs.is_empty()) {
        (false, false) => {
            return Err(ApiError::bad_request(
                "choose repositories or pull requests, not both",
            ));
        }
        (true, true) if !has_context_target => {
            return Err(ApiError::bad_request(
                "pick at least one repository or pull request",
            ));
        }
        _ => {}
    }
    let prs = canonical_pr_urls(&prs)?;
    let config = state.base_config.clone();
    let host = state.pr_host();
    let (cache_base, remembered, limit) = if prs.is_empty() {
        (PathBuf::new(), Vec::new(), START_TIMEOUT)
    } else {
        (
            state.pr_cache_base()?,
            remembered_repos(state)?,
            state.pr_timeout(),
        )
    };
    blocking_bounded(state.heavy_jobs.clone(), limit, what, move || {
        let mut selection = if prs.is_empty() {
            if repos.is_empty() {
                super::repos::selection_for_options(&options, &config.custom_sensitive_globs)?
            } else {
                selection_for(&repos, &options, &config.custom_sensitive_globs)?
            }
        } else {
            pr_selection(
                &prs,
                host,
                &cache_base,
                &remembered,
                &options,
                &config.custom_sensitive_globs,
            )?
        };
        validate_context_items(&context_items, &config.custom_sensitive_globs)?;
        selection.context_items = context_items;
        let data = if filtered {
            collect_review_data(&selection, &config)
        } else {
            collect_unfiltered_review_data(&selection, &config)
        }
        .map_err(|err| ApiError::from(crate::ReviewLookupError::Collect(err)))?;
        Ok((selection, data))
    })
    .await
}

const PREVIEW_CACHE_TTL: Duration = Duration::from_secs(30);

/// `POST /api/start/preview` — what Start would send; never calls a provider.
pub async fn preview_start(
    State(state): State<Arc<AppState>>,
    Json(req): Json<PreviewRequest>,
) -> Result<Json<StartPreview>, ApiError> {
    let normalized_excludes = normalize_exclude_globs(&req.exclude_globs);
    let repos_key = serde_json::to_string(&(&req.repos, &req.prs)).unwrap_or_default();
    let target_key =
        serde_json::to_string(&(&req.repos, &req.prs, &req.spec_paths, &req.context_items))
            .unwrap_or_default();

    let cached_hit = {
        let mut guard = state.preview_cache.lock().await;
        if let Some(entry) = guard.as_mut()
            && entry.target_key == target_key
            && entry.last_excludes != normalized_excludes
            && entry.collected_at.elapsed() < PREVIEW_CACHE_TTL
        {
            entry.last_excludes = normalized_excludes.clone();
            let mut selection = entry.selection.clone();
            selection.exclude_globs = normalized_excludes.clone();
            Some((selection, entry.data.clone()))
        } else {
            None
        }
    };

    let (selection, unfiltered) = match cached_hit {
        Some(hit) => hit,
        None => {
            let options = StartOptions {
                spec_paths: req.spec_paths,
                strategy: "none".to_string(),
                exclude_globs: normalized_excludes.clone(),
                ..StartOptions::default()
            };
            let (selection, unfiltered) = collect_with(
                &state,
                req.repos,
                req.prs,
                options,
                req.context_items,
                "preparing the preview",
                false,
            )
            .await?;
            let mut guard = state.preview_cache.lock().await;
            *guard = Some(crate::CachedPreview {
                target_key,
                repos_key,
                last_excludes: normalized_excludes.clone(),
                collected_at: std::time::Instant::now(),
                selection: selection.clone(),
                data: unfiltered.clone(),
            });
            (selection, unfiltered)
        }
    };

    let (data, preview_files) = apply_exclude_filters(&unfiltered, &normalized_excludes, true)
        .map_err(|err| ApiError::from(crate::ReviewLookupError::Collect(err)))?;
    let repos = selection
        .repos
        .iter()
        .map(|repo| {
            let files: Vec<_> = data
                .ledger
                .files
                .iter()
                .filter(|f| f.repo_id.as_str() == repo.repo_id)
                .collect();
            RepoPreview {
                path: repo.root.display().to_string(),
                files: files.len(),
                added: files.iter().map(|f| f.added_lines).sum(),
                removed: files.iter().map(|f| f.removed_lines).sum(),
            }
        })
        .collect();
    let spec_names = selection
        .spec_paths
        .iter()
        .map(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("spec")
                .to_string()
        })
        .chain(selection.context_items.iter().map(|item| item.name.clone()))
        .collect();
    let files = preview_files
        .into_iter()
        .take(500)
        .map(|f| PreviewFileItem {
            repo_id: f.repo_id,
            repo_name: f.repo_name,
            rel_path: f.rel_path,
            role: f.role,
            noise: f.noise,
            is_sensitive: f.is_sensitive,
            added: f.added,
            removed: f.removed,
            excluded: f.excluded,
        })
        .collect();
    Ok(Json(StartPreview {
        repos,
        send: send_summary(&data.ledger),
        commit_subjects: data.commit_subjects.len(),
        spec_names,
        pr_specs: selection.extra_specs.len(),
        fingerprint: preview_fingerprint(&selection, &data),
        files,
    }))
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct PreviewFileDiffRequest {
    #[serde(default)]
    pub repos: Vec<RepoScopeBody>,
    #[serde(default)]
    pub prs: Vec<String>,
    pub repo_id: String,
    pub rel_path: String,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct PreviewFileDiffResponse {
    pub file: hunkweave_core::types::FileEntry,
}

/// `POST /api/start/preview/file` — returns the diff hunks for a single preview file.
pub async fn preview_file_diff(
    State(state): State<Arc<AppState>>,
    Json(req): Json<PreviewFileDiffRequest>,
) -> Result<Json<PreviewFileDiffResponse>, ApiError> {
    let repos_key = serde_json::to_string(&(&req.repos, &req.prs)).unwrap_or_default();
    let cached_file = {
        let guard = state.preview_cache.lock().await;
        guard.as_ref().and_then(|entry| {
            if entry.repos_key == repos_key && entry.collected_at.elapsed() < PREVIEW_CACHE_TTL {
                entry
                    .data
                    .ledger
                    .files
                    .iter()
                    .find(|f| f.repo_id.0 == req.repo_id && f.rel_path == req.rel_path)
                    .cloned()
            } else {
                None
            }
        })
    };

    if let Some(file) = cached_file {
        return Ok(Json(PreviewFileDiffResponse { file }));
    }

    let options = StartOptions {
        strategy: "none".to_string(),
        ..StartOptions::default()
    };
    let (_selection, unfiltered) = collect_with(
        &state,
        req.repos,
        req.prs,
        options,
        Vec::new(),
        "loading file diff",
        false,
    )
    .await?;
    let file = unfiltered
        .ledger
        .files
        .into_iter()
        .find(|f| f.repo_id.0 == req.repo_id && f.rel_path == req.rel_path)
        .ok_or_else(|| ApiError::not_found(format!("file not found in diff: {}", req.rel_path)))?;
    Ok(Json(PreviewFileDiffResponse { file }))
}

/// `POST /api/start` — opens the selection as a review. With an AI strategy, pressing
/// Start is the consent for this review, so the analysis starts here.
pub async fn start_review(
    State(state): State<Arc<AppState>>,
    Json(req): Json<StartRequest>,
) -> Result<Json<StartResponse>, ApiError> {
    let strategy = require_provider(&req.options)?;
    let consented = req.fingerprint.clone().filter(|f| !f.is_empty());
    if strategy != StrategyKind::None && consented.is_none() {
        return Err(ApiError::bad_request(
            "preview the selection before an AI start",
        ));
    }
    let group_id = req.group_id.clone();
    let (mut selection, data) = collect_with(
        &state,
        req.repos,
        req.prs,
        req.options,
        req.context_items,
        "collecting the diff",
        true,
    )
    .await?;
    if data.ledger.files.is_empty()
        && selection.context_items.is_empty()
        && selection.spec_paths.is_empty()
        && selection.extra_specs.is_empty()
    {
        return Err(ApiError::bad_request("nothing to review in this selection"));
    }
    // The consent covers what the preview showed; anything else goes back for a new look.
    if strategy != StrategyKind::None
        && consented.as_deref() != Some(preview_fingerprint(&selection, &data).as_str())
    {
        return Err(ApiError::conflict("changed since preview"));
    }

    let mut config = state.base_config.clone();
    if selection.model.is_some() {
        config.default_model = selection.model.clone();
    }
    if selection.effort.is_some() {
        config.default_effort = selection.effort.clone();
    }
    let provider = match (strategy, selection.provider.as_deref()) {
        (StrategyKind::None, _) | (_, None) => None,
        (_, Some(name)) => {
            let choice = ProviderChoice::from_str(name)?;
            Some(
                state
                    .resolve_provider_with_config(choice, selection.model.as_deref(), &config)
                    .await?,
            )
        }
    };
    selection.strategy = strategy.to_string();
    selection.provider = provider.as_ref().map(|p| p.name().to_string());

    let id = selection.review_id();
    let review = Review::new(
        id.clone(),
        selection.title(),
        selection.clone(),
        data,
        state.store.clone(),
        provider,
        strategy,
        config,
    );
    let opened = state.open_review(review).await?;
    // Remembered first, so a 409 below still keeps the choices for the opened review.
    remember_choices(&state, &selection, group_id.as_deref());
    if strategy == StrategyKind::None {
        opened.settle_plan_offline().await;
    } else {
        state
            .start_analysis(opened.clone(), false)
            .map_err(|err| ApiError::conflict(err.to_string()))?;
    }
    Ok(Json(StartResponse { review_id: id }))
}

/// Best effort: a failed save only loses a preselection.
fn remember_choices(state: &AppState, selection: &ReviewSelection, group_id: Option<&str>) {
    let choice = AnalysisChoice {
        strategy: selection.strategy.clone(),
        provider: selection.provider.clone(),
        model: selection.model.clone(),
        effort: selection.effort.clone(),
    };
    // A group remembers spec, strategy and provider only (spec decision 7).
    let group_options = StartOptions {
        spec_paths: selection
            .spec_paths
            .iter()
            .map(|p| p.display().to_string())
            .collect(),
        strategy: selection.strategy.clone(),
        provider: selection.provider.clone(),
        ..StartOptions::default()
    };
    let result = serde_json::to_string(&choice)
        .map_err(CoreError::from)
        .and_then(|json| state.store.set_setting(LAST_ANALYSIS_KEY, &json))
        .and_then(|()| match group_id {
            Some(id) => serde_json::to_string(&group_options)
                .map_err(CoreError::from)
                .and_then(|json| state.store.set_group_last_options(id, &json)),
            None => Ok(()),
        });
    if let Err(err) = result {
        eprintln!("[hunkweave] could not save the start choices: {err}");
    }
}

pub const RECENT_LIMIT: usize = 20;

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct RecentRepo {
    pub name: String,
    pub path: String,
    pub scope: ScopeChoice,
    pub pr_url: Option<String>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct RecentReviewItem {
    pub id: String,
    pub title: String,
    pub repos: Vec<RecentRepo>,
    pub strategy: String,
    pub last_opened_at: i64,
    pub reviewed: Option<i64>,
    pub total: Option<i64>,
    pub open_notes: Option<i64>,
    pub open: bool,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct RecentReviewsQuery {
    pub q: Option<String>,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct RenameRecentReviewRequest {
    pub title: String,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct RenameRecentReviewResponse {
    pub renamed: bool,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct DeleteRecentReviewResponse {
    pub deleted: bool,
}

/// `GET /api/recent` — saved reviews, newest first. Never re-collects a diff.
pub async fn list_recent(
    State(state): State<Arc<AppState>>,
    Query(query): Query<RecentReviewsQuery>,
) -> Result<Json<Vec<RecentReviewItem>>, ApiError> {
    let open: HashSet<String> = state.reviews.list().iter().map(|r| r.id.clone()).collect();
    let search = query.q.as_deref().map(str::trim).filter(|q| !q.is_empty());
    if search.is_some_and(|q| q.chars().count() > 200) {
        return Err(ApiError::bad_request(
            "recent review search must be at most 200 characters",
        ));
    }
    let rows = match search {
        Some(query) => state.store.search_recent_reviews(query, RECENT_LIMIT)?,
        None => state.store.list_recent_reviews(RECENT_LIMIT)?,
    };
    let items = rows
        .into_iter()
        .filter_map(|row| {
            let selection: ReviewSelection = match serde_json::from_str(&row.selection_json) {
                Ok(selection) => selection,
                Err(err) => {
                    eprintln!(
                        "[hunkweave] saved selection of review {} is unreadable: {err}",
                        row.id
                    );
                    return None;
                }
            };
            Some(RecentReviewItem {
                title: row.title.clone().unwrap_or_else(|| selection.title()),
                repos: selection
                    .repos
                    .iter()
                    .map(|r| RecentRepo {
                        name: r.repo_id.clone(),
                        path: r.root.display().to_string(),
                        scope: ScopeChoice::from_scope(&r.scope, r.exclude_untracked),
                        pr_url: r.pr_url.clone(),
                    })
                    .collect(),
                strategy: selection.strategy,
                last_opened_at: row.last_opened_at.unwrap_or(0),
                reviewed: row.progress_reviewed,
                total: row.progress_total,
                open_notes: row.open_notes,
                open: open.contains(&row.id),
                id: row.id,
            })
        })
        .collect();
    Ok(Json(items))
}

/// `PATCH /api/recent/{review_id}` — renames a saved review without changing its selection.
pub async fn rename_recent_review(
    State(state): State<Arc<AppState>>,
    Path(review_id): Path<String>,
    axum::Json(req): axum::Json<RenameRecentReviewRequest>,
) -> Result<Json<RenameRecentReviewResponse>, ApiError> {
    let title = req.title.trim();
    if title.is_empty() || title.chars().count() > 120 || title.contains('\0') {
        return Err(ApiError::bad_request(
            "review title must contain 1 to 120 non-NUL characters",
        ));
    }
    if !state.rename_saved_review(&review_id, title).await? {
        return Err(ApiError::not_found("recent review not found"));
    }
    Ok(Json(RenameRecentReviewResponse { renamed: true }))
}

/// `DELETE /api/recent/{review_id}` — removes saved history and closes the review if open.
pub async fn delete_recent_review(
    State(state): State<Arc<AppState>>,
    Path(review_id): Path<String>,
) -> Result<Json<DeleteRecentReviewResponse>, ApiError> {
    if !state.delete_saved_review(&review_id).await? {
        return Err(ApiError::not_found("recent review not found"));
    }
    Ok(Json(DeleteRecentReviewResponse { deleted: true }))
}
