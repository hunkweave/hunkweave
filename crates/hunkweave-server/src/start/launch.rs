use std::collections::HashSet;
use std::path::PathBuf;
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use axum::Json;
use axum::extract::State;
use hunkweave_ai::analyzer::StrategyKind;
use hunkweave_ai::provider::ProviderChoice;
use hunkweave_core::collect::{
    ReviewData, apply_exclude_filters, collect_review_data, collect_unfiltered_review_data,
};
use hunkweave_core::discover::{ScopeChoice, SendSummary, send_summary};
use hunkweave_core::selection::{ReviewSelection, normalize_exclude_globs};
use hunkweave_core::types::{CoreError, FileRole, NoiseClass};
use serde::{Deserialize, Serialize};

use crate::AppState;
use crate::review::Review;
use crate::routes::ApiError;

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
    what: &'static str,
    filtered: bool,
) -> Result<(ReviewSelection, ReviewData), ApiError> {
    match (repos.is_empty(), prs.is_empty()) {
        (false, false) => {
            return Err(ApiError::bad_request(
                "choose repositories or pull requests, not both",
            ));
        }
        (true, true) => {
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
        let selection = if prs.is_empty() {
            selection_for(&repos, &options, &config.custom_sensitive_globs)?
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
        serde_json::to_string(&(&req.repos, &req.prs, &req.spec_paths)).unwrap_or_default();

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
        "collecting the diff",
        true,
    )
    .await?;
    if data.ledger.files.is_empty() {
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

/// `GET /api/recent` — saved reviews, newest first. Never re-collects a diff.
pub async fn list_recent(
    State(state): State<Arc<AppState>>,
) -> Result<Json<Vec<RecentReviewItem>>, ApiError> {
    let open: HashSet<String> = state.reviews.list().iter().map(|r| r.id.clone()).collect();
    let items = state
        .store
        .list_recent_reviews(RECENT_LIMIT)?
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
