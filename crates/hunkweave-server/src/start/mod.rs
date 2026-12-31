//! Start-screen API: remembered repositories, groups, previews and starting a review.

mod groups;
mod launch;
mod prs;
mod repos;

use std::path::PathBuf;
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use axum::Json;
use axum::extract::{Query, State};
use hunkweave_ai::CliKind;
use hunkweave_ai::provider::{ProviderChoice, ProviderProbe, SystemProviderProbe};
use hunkweave_core::config::Config;
use serde::{Deserialize, Serialize};
use tokio::sync::Semaphore;

use crate::AppState;
use crate::routes::ApiError;

pub use groups::{
    DeleteGroupResponse, GroupBody, GroupItem, create_group, delete_group, list_groups,
    update_group,
};
pub use launch::{
    ContextDraftRequest, ContextDraftResponse, DeleteRecentReviewResponse, ForkContextPreview,
    ForkContextRequest, PreviewFileDiffRequest, PreviewFileDiffResponse, PreviewFileItem,
    PreviewRequest, RECENT_LIMIT, RecentRepo, RecentReviewItem, RecentReviewsQuery,
    RenameRecentReviewRequest, RenameRecentReviewResponse, RepoPreview, StartPreview, StartRequest,
    StartResponse, VerificationVersionRequest, delete_recent_review, get_context_draft,
    list_recent, preview_context_fork, preview_file_diff, preview_start,
    preview_verification_version, rename_recent_review, save_context_draft, start_context_fork,
    start_review, start_verification_version,
};
pub use prs::{PrBody, PrPreview, list_open_prs, lookup_pr};
pub use repos::{
    ForgetResponse, PathBody, RepoCommitsBody, RepoDetail, RepoScopeBody, RepoSummary, add_repo,
    canonical_spec_paths, canonical_spec_paths_with_globs, forget_repo, inspect_repo,
    list_repo_commits, list_repos, preview_repo, summarize_each,
};

pub const INSPECT_TIMEOUT: Duration = Duration::from_secs(8);
pub const PREVIEW_TIMEOUT: Duration = Duration::from_secs(15);
pub const START_TIMEOUT: Duration = Duration::from_secs(30);
pub const LAST_ANALYSIS_KEY: &str = "last_analysis";
/// Diff collections (previews, starts) that may run at once across the process.
pub const MAX_HEAVY_JOBS: usize = 2;
/// Lightweight git probes (`inspect`, `preview`, `prs/open`) that may run at once.
pub const MAX_GIT_PROBE_JOBS: usize = 6;
/// Default limit of a PR job: metadata lookup, fetch and collection.
pub const PR_TIMEOUT: Duration = Duration::from_secs(120);
pub const OPEN_PR_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct StartOptions {
    #[serde(default)]
    pub spec_paths: Vec<String>,
    #[serde(default)]
    pub intent: Option<String>,
    pub strategy: String,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub exclude_globs: Vec<String>,
}

/// Which analysis flags were passed explicitly on the command line.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct FlagsGiven {
    pub strategy: bool,
    pub provider: bool,
    pub model: bool,
}

/// What the CLI knew at launch: the folder it ran in and the flags it was given.
#[derive(Debug, Clone, Default)]
pub struct StartDefaults {
    pub cwd_repo: Option<PathBuf>,
    pub options: StartOptions,
    pub flags_given: FlagsGiven,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct ProviderStatus {
    pub name: String,
    pub available: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct AnalysisChoice {
    pub strategy: String,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct ProviderModelsQuery {
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub refresh: bool,
}

/// `GET /api/providers/models?provider=agy&refresh=false`
pub async fn list_provider_models(
    State(state): State<Arc<AppState>>,
    Query(query): Query<ProviderModelsQuery>,
) -> Result<Json<hunkweave_ai::ProviderModels>, ApiError> {
    let raw = query
        .provider
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("auto");
    let choice = ProviderChoice::from_str(raw)?;
    let kind = match choice {
        ProviderChoice::Auto => {
            let detected = detect_providers(&state.base_config).await;
            let Some(first) = auto_provider(&detected) else {
                return Ok(Json(hunkweave_ai::ProviderModels {
                    provider: "auto".to_string(),
                    available: false,
                    supports_live_list: false,
                    models: Vec::new(),
                    hint: "No AI CLI (`claude`, `codex`, `agy`, `copilot`) was found on PATH."
                        .to_string(),
                    source: None,
                    error: Some("no AI provider CLI is available".to_string()),
                }));
            };
            match first.as_str() {
                "claude" => CliKind::Claude,
                "codex" => CliKind::Codex,
                "agy" => CliKind::Agy,
                "copilot" => CliKind::Copilot,
                _ => unreachable!("auto_provider only returns known provider names"),
            }
        }
        ProviderChoice::Claude => CliKind::Claude,
        ProviderChoice::Codex => CliKind::Codex,
        ProviderChoice::Agy => CliKind::Agy,
        ProviderChoice::Copilot => CliKind::Copilot,
    };
    Ok(Json(
        state.cached_provider_models(kind, query.refresh).await,
    ))
}

/// Only probes PATH; never starts a provider.
pub async fn detect_providers(config: &Config) -> Vec<ProviderStatus> {
    let probe = SystemProviderProbe;
    let mut statuses = Vec::new();
    for (name, bin) in [
        ("claude", &config.claude_bin),
        ("codex", &config.codex_bin),
        ("agy", &config.agy_bin),
        ("copilot", &config.copilot_bin),
    ] {
        statuses.push(ProviderStatus {
            name: name.to_string(),
            available: probe.is_cli_available(bin).await,
        });
    }
    statuses
}

/// The provider `auto` resolves to: the first installed CLI, in `resolve_provider`'s order.
pub fn auto_provider(list: &[ProviderStatus]) -> Option<String> {
    list.iter().find(|p| p.available).map(|p| p.name.clone())
}

/// Runs blocking git work off the async workers, with a time limit.
pub async fn blocking<T, F>(limit: Duration, what: &'static str, f: F) -> Result<T, ApiError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, ApiError> + Send + 'static,
{
    let deadline = tokio::time::Instant::now() + limit;
    run_blocking_until(deadline, limit, what, f).await
}

fn timed_out(what: &str, limit: Duration) -> ApiError {
    ApiError::gateway_timeout(format!("{what} took longer than {}s", limit.as_secs()))
}

async fn run_blocking_until<T, F>(
    deadline: tokio::time::Instant,
    limit: Duration,
    what: &'static str,
    f: F,
) -> Result<T, ApiError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, ApiError> + Send + 'static,
{
    match tokio::time::timeout_at(deadline, tokio::task::spawn_blocking(f)).await {
        Ok(Ok(result)) => result,
        Ok(Err(err)) => {
            eprintln!("hunkweave: {what} failed: {err}");
            Err(ApiError::internal(format!("{what} failed")))
        }
        Err(_) => Err(timed_out(what, limit)),
    }
}

/// Like [`blocking`], but holds one of `jobs`' permits while the work runs, even past
/// the time limit, so timed-out heavy git work cannot pile up threads.
pub async fn blocking_bounded<T, F>(
    jobs: Arc<Semaphore>,
    limit: Duration,
    what: &'static str,
    f: F,
) -> Result<T, ApiError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, ApiError> + Send + 'static,
{
    let deadline = tokio::time::Instant::now() + limit;
    let permit = match tokio::time::timeout_at(deadline, jobs.acquire_owned()).await {
        Ok(Ok(permit)) => permit,
        Ok(Err(_)) => return Err(ApiError::unavailable("the server is shutting down")),
        Err(_) => return Err(timed_out(what, limit)),
    };
    run_blocking_until(deadline, limit, what, move || {
        let _permit = permit;
        f()
    })
    .await
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct StartContext {
    pub cwd_repo: Option<String>,
    pub defaults: StartOptions,
    pub flags_given: FlagsGiven,
    pub providers: Vec<ProviderStatus>,
    pub auto_provider: Option<String>,
    pub last_analysis: Option<AnalysisChoice>,
}

/// `GET /api/start/context`
pub async fn start_context(
    State(state): State<Arc<AppState>>,
) -> Result<Json<StartContext>, ApiError> {
    let defaults = state.start_defaults();
    let providers = detect_providers(&state.base_config).await;
    let last_analysis = state
        .store
        .get_setting(LAST_ANALYSIS_KEY)?
        .and_then(|json| serde_json::from_str(&json).ok());
    Ok(Json(StartContext {
        cwd_repo: defaults.cwd_repo.map(|p| p.display().to_string()),
        defaults: defaults.options,
        flags_given: defaults.flags_given,
        auto_provider: auto_provider(&providers),
        providers,
        last_analysis,
    }))
}
