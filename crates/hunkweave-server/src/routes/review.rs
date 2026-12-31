use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::str::FromStr;
use std::sync::Arc;
use std::sync::atomic::Ordering;

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::response::sse::{Event, KeepAlive, Sse};
use futures::stream::Stream;
use hunkweave_ai::analyzer::{AnalysisMetrics, AnalysisProgress, StrategyKind};
use hunkweave_ai::provider::{AiProvider, ProviderChoice};
use hunkweave_core::git::compute_working_tree_fingerprint;
use hunkweave_core::selection::{ReviewSelection, normalize_exclude_globs};
use hunkweave_core::store::LoadedNotes;
use hunkweave_core::types::{AnalyzeOptions, CoreError, HunkLedger, ReviewPlan, SessionState};
use hunkweave_core::verifier::VerificationReport;
use serde::{Deserialize, Serialize};
use tokio_stream::StreamExt as _;
use tokio_stream::wrappers::BroadcastStream;

use crate::review::Review;
use crate::{AppState, ReviewReplaced, run_analysis_once_for_generation};

use super::{ApiError, ReopenCtx, ReviewCtx};

#[derive(Debug, Serialize)]
pub struct SessionResponse {
    #[serde(flatten)]
    pub session: SessionState,
    pub active_strategy: String,
    pub active_provider: String,
    #[serde(default)]
    pub active_model: Option<String>,
    #[serde(default)]
    pub active_effort: Option<String>,
    pub review_id: String,
    pub verification_parent: Option<ReviewVersionLink>,
    pub verification_versions: Vec<ReviewVersionLink>,
    pub title: String,
    pub revision: u64,
    pub analysis_state: &'static str,
    /// The provider `auto` would pick now; `None` when no provider CLI is installed.
    pub auto_provider: Option<String>,
    #[serde(default)]
    pub exclude_globs: Vec<String>,
    #[serde(default)]
    pub ignore_whitespace: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ReviewVersionLink {
    pub review_id: String,
    pub title: String,
}

#[derive(Debug, Default, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct RefreshRequest {
    #[serde(default)]
    pub ignore_whitespace: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct RevisionResponse {
    pub revision: u64,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct WatchResponse {
    pub revision: u64,
    pub changed: bool,
}

#[derive(Debug, Serialize)]
pub struct CloseReviewResponse {
    pub closed: bool,
}

#[derive(Debug, Serialize)]
pub struct ReviewListItem {
    pub id: String,
    pub title: String,
    pub revision: u64,
    pub analysis_state: &'static str,
}

#[derive(Debug, Serialize)]
pub struct RerunResponse {
    pub status: String,
    pub strategy: String,
    pub provider: String,
    pub plan: Option<ReviewPlan>,
    pub revision: u64,
}

/// `GET /api/r/{review_id}/session`
pub async fn get_session(ReopenCtx(review): ReopenCtx) -> Result<Json<SessionResponse>, ApiError> {
    let data = review.data();
    let all_hashes = collect_all_content_hashes(&data.ledger);
    let reviewed_set = review
        .store
        .load_reviewed_hashes_for_session(&review.id, &all_hashes)?;
    let loaded_notes = review
        .store
        .load_notes_for_session(&review.id, &data.ledger)?;
    save_progress(&review, &all_hashes, &reviewed_set, &loaded_notes);
    let mut reviewed_hashes: Vec<String> = reviewed_set.into_iter().collect();
    reviewed_hashes.sort();

    let auto_provider =
        crate::start::auto_provider(&crate::start::detect_providers(&review.base_config).await);
    let selection = review.selection();
    let (parent_row, child_rows) = review
        .store
        .load_verification_links(&review.id, selection.verification_parent_id.as_deref())?;
    let link_from_row = |row: hunkweave_core::store::VerificationLinkRow| {
        let title = row
            .title
            .filter(|t| !t.trim().is_empty())
            .or_else(|| {
                serde_json::from_str::<ReviewSelection>(&row.selection_json)
                    .ok()
                    .map(|s| s.title())
            })
            .unwrap_or_else(|| row.id.clone());
        ReviewVersionLink {
            review_id: row.id,
            title,
        }
    };
    let verification_parent = parent_row.map(link_from_row);
    let verification_versions = child_rows.into_iter().map(link_from_row).collect();
    let response = SessionResponse {
        session: SessionState {
            session_id: review.id.clone(),
            ledger: data.ledger.clone(),
            reviewed_hashes,
            plan: review.current_plan.read().await.clone(),
            notes: loaded_notes.attached,
            changed_notes: loaded_notes.changed_notes,
            editor_uri_template: review.editor_uri_template.clone(),
        },
        active_strategy: review.strategy.read().await.to_string(),
        active_provider: review.active_provider_name.read().await.clone(),
        active_model: review.active_model_name.read().await.clone(),
        active_effort: review.active_effort.read().await.clone(),
        review_id: review.id.clone(),
        verification_parent,
        verification_versions,
        title: review.title(),
        revision: review.revision.load(Ordering::SeqCst),
        analysis_state: review.analysis_state().await,
        auto_provider,
        exclude_globs: selection.exclude_globs,
        ignore_whitespace: selection.ignore_whitespace,
    };
    Ok(Json(response))
}

/// Updates the Recent reviews snapshot; a failure only leaves it stale.
pub(crate) fn record_progress(review: &Review) {
    let data = review.data();
    let hashes = collect_all_content_hashes(&data.ledger);
    let loaded = review
        .store
        .load_reviewed_hashes_for_session(&review.id, &hashes)
        .and_then(|reviewed| {
            let notes = review
                .store
                .load_notes_for_session(&review.id, &data.ledger)?;
            Ok((reviewed, notes))
        });
    match loaded {
        Ok((reviewed, notes)) => save_progress(review, &hashes, &reviewed, &notes),
        Err(err) => progress_not_saved(review, &err),
    }
}

/// Saves the snapshot from already-loaded reviewed hashes and notes.
fn save_progress(
    review: &Review,
    hashes: &[String],
    reviewed_set: &HashSet<String>,
    notes: &LoadedNotes,
) {
    let reviewed = hashes.iter().filter(|h| reviewed_set.contains(*h)).count();
    let open = notes
        .attached
        .iter()
        .chain(notes.changed_notes.iter())
        .filter(|n| !n.resolved)
        .count();
    if let Err(err) = review.store.save_review_progress(
        &review.id,
        reviewed as i64,
        hashes.len() as i64,
        open as i64,
    ) {
        progress_not_saved(review, &err);
    }
}

fn progress_not_saved(review: &Review, err: &CoreError) {
    eprintln!(
        "[hunkweave] could not record progress of review {}: {err}",
        review.id
    );
}

/// `GET /api/r/{review_id}/revision`
pub async fn get_revision(ReviewCtx(review): ReviewCtx) -> Json<RevisionResponse> {
    Json(RevisionResponse {
        revision: review.revision.load(Ordering::SeqCst),
    })
}

/// `GET /api/r/{review_id}/watch` — lightweight check whether the local working tree changed since collection.
pub async fn watch_review(ReviewCtx(review): ReviewCtx) -> Json<WatchResponse> {
    let revision = review.revision.load(Ordering::SeqCst);
    let baseline = review.collected_wt_fingerprint();
    let repos = review.selection().repos;
    let current = tokio::task::spawn_blocking(move || compute_working_tree_fingerprint(&repos))
        .await
        .ok()
        .flatten();
    let changed = match (baseline, current) {
        (Some(prev), Some(curr)) => prev != curr,
        _ => false,
    };
    Json(WatchResponse { revision, changed })
}

/// `POST /api/r/{review_id}/refresh` — re-collects the diff in place. Never calls a provider.
pub async fn refresh_review(
    State(state): State<Arc<AppState>>,
    ReopenCtx(review): ReopenCtx,
    body: Bytes,
) -> Result<Json<RevisionResponse>, ApiError> {
    let req: RefreshRequest = if body.iter().all(|b| b.is_ascii_whitespace()) {
        RefreshRequest::default()
    } else {
        serde_json::from_slice(&body)
            .map_err(|err| CoreError::InvalidConfig(format!("invalid refresh request: {err}")))?
    };
    let saved = review.selection();
    let mut target = saved.clone();
    if let Some(ignore_ws) = req.ignore_whitespace {
        target.ignore_whitespace = ignore_ws;
    }
    let (fresh, data) = state.recollect(target).await?;
    // Data first: a reader that sees the new commits also sees the ledger built from them.
    let revision = review.replace_data(data).await;
    if fresh != saved {
        review.set_selection(fresh);
        review.persist_selection()?;
    }
    review.settle_plan_offline().await;
    record_progress(&review);
    Ok(Json(RevisionResponse { revision }))
}

/// `DELETE /api/r/{review_id}` — drops the review from memory and cancels its analysis.
pub async fn close_review(
    State(state): State<Arc<AppState>>,
    Path(params): Path<HashMap<String, String>>,
) -> Json<CloseReviewResponse> {
    let id = params.get("review_id").cloned().unwrap_or_default();
    let closed = state.reviews.close(&id);
    if closed {
        eprintln!("[hunkweave] closed review {id}");
    }
    Json(CloseReviewResponse { closed })
}

/// `GET /api/reviews` — the reviews currently held in memory.
pub async fn list_reviews(State(state): State<Arc<AppState>>) -> Json<Vec<ReviewListItem>> {
    let mut items = Vec::new();
    for review in state.reviews.list() {
        items.push(ReviewListItem {
            id: review.id.clone(),
            title: review.title(),
            revision: review.revision.load(Ordering::SeqCst),
            analysis_state: review.analysis_state().await,
        });
    }
    Json(items)
}

/// `GET /api/r/{review_id}/analysis/stream` — passive SSE stream of `AnalysisProgress` events (or the finished plan).
/// It never starts an analysis.
pub async fn stream_analysis(
    ReviewCtx(review): ReviewCtx,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let rx = review.sse_tx.subscribe();
    let closed = review.closed_signal();
    let last_progress = review.last_progress.read().await.clone();
    let current_plan = review.current_plan.read().await.clone();
    let strategy = *review.strategy.read().await;
    let provider_name = review.active_provider_name.read().await.clone();

    let immediate = match &last_progress {
        Some(ev @ (AnalysisProgress::Complete { .. } | AnalysisProgress::Failed(_))) => {
            Some(ev.clone())
        }
        _ => current_plan.map(|plan| AnalysisProgress::Complete {
            plan,
            report: VerificationReport::default(),
            metrics: AnalysisMetrics {
                strategy: strategy.to_string(),
                provider: provider_name,
                ..AnalysisMetrics::default()
            },
        }),
    };

    let mut replay_queue = std::collections::VecDeque::new();
    if let Some(ev) = immediate {
        replay_queue.push_back((ev, true));
    } else {
        let events_snapshot = review.progress_events.read().await;
        if !events_snapshot.is_empty() {
            for ev in events_snapshot.iter() {
                replay_queue.push_back((ev.clone(), false));
            }
        } else {
            let log_snapshot = review.progress_log.read().await;
            for entry in log_snapshot.iter() {
                replay_queue.push_back((AnalysisProgress::Log(entry.clone()), false));
            }
            if let Some(ev) = last_progress
                && !matches!(ev, AnalysisProgress::Log(_))
            {
                replay_queue.push_back((ev, false));
            }
        }
    }

    let stream = futures::stream::unfold(
        (replay_queue, BroadcastStream::new(rx), closed, false),
        |(mut replay, mut live, mut closed, done)| async move {
            if done {
                return None;
            }
            if let Some((ev, is_terminal)) = replay.pop_front() {
                return Some((
                    Ok(progress_to_event(&ev)),
                    (replay, live, closed, is_terminal),
                ));
            }
            loop {
                let item = tokio::select! {
                    item = live.next() => item?,
                    // A closed review ends the stream even while other holders keep it alive.
                    _ = closed.wait_for(|c| *c) => return None,
                };
                if let Ok(ev) = item {
                    let is_terminal = matches!(
                        ev,
                        AnalysisProgress::Complete { .. } | AnalysisProgress::Failed(_)
                    );
                    return Some((
                        Ok(progress_to_event(&ev)),
                        (replay, live, closed, is_terminal),
                    ));
                }
            }
        },
    );

    Sse::new(stream).keep_alive(KeepAlive::default())
}

/// `POST /api/r/{review_id}/analysis/rerun` — switches strategy/provider/model and reruns analysis.
pub async fn rerun_analysis(
    State(state): State<Arc<AppState>>,
    ReviewCtx(review): ReviewCtx,
    Json(opts): Json<AnalyzeOptions>,
) -> Result<Json<RerunResponse>, ApiError> {
    let strategy = StrategyKind::from_str(&opts.strategy)?;
    let requested_model = opts.model.as_deref().map(|s| {
        let trimmed = s.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    });
    if let Some(Some(ref model_id)) = requested_model
        && !hunkweave_ai::is_valid_model_id(model_id)
    {
        return Err(ApiError::bad_request(format!(
            "invalid model identifier: {model_id}"
        )));
    }
    let effective_model = match &requested_model {
        Some(next) => next.clone(),
        None => review.active_model_name.read().await.clone(),
    };
    let requested_effort = opts.effort.as_deref().map(|raw| {
        let trimmed = raw.trim();
        if trimmed.is_empty()
            || trimmed.eq_ignore_ascii_case("auto")
            || trimmed.eq_ignore_ascii_case("default")
        {
            None
        } else {
            hunkweave_ai::normalize_effort(Some(trimmed))
        }
    });
    if let Some(raw) = opts.effort.as_deref().map(str::trim).filter(|s| !s.is_empty())
        && !hunkweave_ai::is_valid_effort(raw)
    {
        return Err(ApiError::bad_request(format!(
            "invalid effort level: {raw}"
        )));
    }
    let effective_effort = match &requested_effort {
        Some(next) => next.clone(),
        None => review.active_effort.read().await.clone(),
    };
    let requested_provider = opts
        .provider
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    // Resolve everything fallible before touching shared state.
    let mut provider_cfg = state.base_config.clone();
    provider_cfg.default_effort = effective_effort.clone();
    let mut next_provider: Option<(Option<Arc<dyn AiProvider>>, String)> = None;
    if let Some(provider_str) = requested_provider {
        if provider_str.eq_ignore_ascii_case("none") {
            next_provider = Some((None, "none".to_string()));
        } else {
            let choice = ProviderChoice::from_str(provider_str)?;
            let resolved = state
                .resolve_provider_with_config(choice, effective_model.as_deref(), &provider_cfg)
                .await?;
            let name = resolved.name().to_string();
            next_provider = Some((Some(resolved), name));
        }
    } else if requested_model.is_some() || requested_effort.is_some() {
        let current_name = review.active_provider_name.read().await.clone();
        if let Ok(choice) = ProviderChoice::from_str(&current_name) {
            let resolved = state
                .resolve_provider_with_config(choice, effective_model.as_deref(), &provider_cfg)
                .await?;
            let name = resolved.name().to_string();
            next_provider = Some((Some(resolved), name));
        }
    }

    if strategy != StrategyKind::None {
        let has_provider = match &next_provider {
            Some((provider, _)) => provider.is_some(),
            None => review.provider.read().await.is_some(),
        };
        if !has_provider {
            return Err(ApiError::bad_request(format!(
                "strategy '{strategy}' needs an AI provider, but the provider is 'none'"
            )));
        }
    }

    let requested_excludes = opts.exclude_globs.as_deref().map(normalize_exclude_globs);
    if let Some(next_excludes) = requested_excludes
        && next_excludes != review.selection().exclude_globs
    {
        let mut next_selection = review.selection();
        next_selection.exclude_globs = next_excludes;
        let (fresh, data) = state.recollect(next_selection).await?;
        if data.ledger.files.is_empty() {
            return Err(ApiError::bad_request(
                "all changed files were excluded by exclude patterns",
            ));
        }
        review.replace_data(data).await;
        review.set_selection(fresh);
        review.persist_selection()?;
        record_progress(&review);
    }

    if let Some(model) = requested_model {
        *review.active_model_name.write().await = model;
    }
    if let Some(effort) = requested_effort {
        *review.active_effort.write().await = effort;
    }
    if let Some((provider, name)) = next_provider {
        *review.provider.write().await = provider;
        *review.active_provider_name.write().await = name;
    }

    // Bump generation and clear prior plan/progress unconditionally so SSE subscribers
    // never observe a stale `ReviewPlan` from a previous strategy/provider/model.
    let next_gen = review.analysis_generation.fetch_add(1, Ordering::SeqCst) + 1;
    review.abort_running_analysis();
    *review.strategy.write().await = strategy;
    *review.last_progress.write().await = None;
    *review.current_plan.write().await = None;
    review.progress_log.write().await.clear();
    review.progress_events.write().await.clear();

    // Save before marking running: a store error must not leave the review stuck running.
    save_choices(&review, strategy).await?;
    review.set_prompt_overrides(state.prompt_overrides());
    if strategy == StrategyKind::None {
        if !state.reviews.mark_running(&review) {
            return Err(ApiError::conflict(ReviewReplaced.to_string()));
        }
        let result = run_analysis_once_for_generation(review.clone(), opts.refresh, next_gen).await;
        state.reviews.trim();
        let plan = result.map_err(|err| {
            if review.analysis_generation.load(Ordering::SeqCst) != next_gen {
                ApiError::conflict("analysis superseded by a newer rerun")
            } else {
                ApiError::from(err)
            }
        })?;
        let provider = review.active_provider_name.read().await.clone();
        return Ok(Json(RerunResponse {
            status: "complete".to_string(),
            strategy: strategy.to_string(),
            provider,
            plan: Some(plan),
            revision: review.revision.load(Ordering::SeqCst),
        }));
    }

    state
        .start_analysis(review.clone(), opts.refresh)
        .map_err(|err| ApiError::conflict(err.to_string()))?;
    let provider = review.active_provider_name.read().await.clone();
    Ok(Json(RerunResponse {
        status: "running".to_string(),
        strategy: strategy.to_string(),
        provider,
        plan: None,
        revision: review.revision.load(Ordering::SeqCst),
    }))
}

/// A rebuilt review keeps the strategy, provider and model chosen in a rerun.
async fn save_choices(review: &Review, strategy: StrategyKind) -> Result<(), ApiError> {
    let mut saved = review.selection();
    saved.strategy = strategy.as_str().to_string();
    saved.provider = Some(review.active_provider_name.read().await.clone());
    saved.model = review.active_model_name.read().await.clone();
    saved.effort = review.active_effort.read().await.clone();
    review.set_selection(saved);
    Ok(review.persist_selection()?)
}

fn progress_to_event(progress: &AnalysisProgress) -> Event {
    let json = serde_json::to_string(progress).unwrap_or_else(|_| "{}".to_string());
    Event::default().data(json)
}

fn collect_all_content_hashes(ledger: &HunkLedger) -> Vec<String> {
    ledger
        .files
        .iter()
        .flat_map(|f| f.hunks.iter().map(|h| h.content_hash.0.clone()))
        .collect()
}
