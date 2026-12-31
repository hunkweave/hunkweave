use std::collections::HashSet;
use std::path::{Path as FsPath, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use axum::Json;
use axum::extract::State;
use hunkweave_core::discover::{
    CommitPage, CommitSummary, DiffSize, RECENT_COMMIT_LIMIT, ScopeChoice, WorkingState, branches,
    current_branch, default_base_branch, derive_repo_slug, detect_default_scope, disambiguate_slug,
    list_commits_page, quick_size, recent_commits, repo_toplevel, working_state,
};
use hunkweave_core::git::RepoInput;
use hunkweave_core::selection::{ReviewSelection, normalize_exclude_globs};
use serde::{Deserialize, Serialize};

use crate::AppState;
use crate::routes::ApiError;

use super::{INSPECT_TIMEOUT, PREVIEW_TIMEOUT, StartOptions, blocking, blocking_bounded};

#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct PathBody {
    pub path: String,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct RepoSummary {
    pub path: String,
    pub name: String,
    pub branch: Option<String>,
    pub missing: bool,
    pub error: Option<String>,
}

fn summarize(path: &str) -> RepoSummary {
    let root = PathBuf::from(path);
    // A vanished `.git` inside another repository resolves to the parent: still missing.
    let ok = repo_toplevel(&root).is_ok_and(|top| top == root);
    RepoSummary {
        path: path.to_string(),
        name: derive_repo_slug(&root),
        branch: if ok { current_branch(&root) } else { None },
        missing: !ok,
        error: None,
    }
}

/// Inspects each path on its own blocking task with its own time limit, so one slow
/// repository only marks its own row.
pub async fn summarize_each<F>(paths: Vec<String>, limit: Duration, inspect: F) -> Vec<RepoSummary>
where
    F: Fn(&str) -> RepoSummary + Send + Sync + Clone + 'static,
{
    let jobs = paths.into_iter().map(|path| {
        let inspect = inspect.clone();
        async move {
            let probe = path.clone();
            match blocking(limit, "inspecting the repository", move || {
                Ok(inspect(&probe))
            })
            .await
            {
                Ok(summary) => summary,
                Err(err) => {
                    let message = if err.is_timeout() {
                        "timed out".to_string()
                    } else {
                        err.message()
                    };
                    RepoSummary {
                        name: derive_repo_slug(FsPath::new(&path)),
                        path,
                        branch: None,
                        missing: false,
                        error: Some(message),
                    }
                }
            }
        }
    });
    use futures::StreamExt;
    futures::stream::iter(jobs).buffered(8).collect().await
}

/// `GET /api/repos` — remembered repositories, in the order they were added.
pub async fn list_repos(
    State(state): State<Arc<AppState>>,
) -> Result<Json<Vec<RepoSummary>>, ApiError> {
    let paths = state.store.list_remembered_repos()?;
    Ok(Json(
        summarize_each(paths, INSPECT_TIMEOUT, summarize).await,
    ))
}

pub(super) fn canonical_repo(path: &str) -> Result<PathBuf, ApiError> {
    Ok(repo_toplevel(FsPath::new(path.trim()))?)
}

/// `POST /api/repos {path}` — validates, canonicalizes to the git toplevel, remembers.
pub async fn add_repo(
    State(state): State<Arc<AppState>>,
    Json(body): Json<PathBody>,
) -> Result<Json<RepoSummary>, ApiError> {
    let summary = blocking(INSPECT_TIMEOUT, "checking the repository", move || {
        let root = canonical_repo(&body.path)?;
        Ok(summarize(&root.display().to_string()))
    })
    .await?;
    state.store.remember_repo(&summary.path)?;
    Ok(Json(summary))
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct ForgetResponse {
    pub forgotten: bool,
}

/// `POST /api/repos/forget {path}`
pub async fn forget_repo(
    State(state): State<Arc<AppState>>,
    Json(body): Json<PathBody>,
) -> Result<Json<ForgetResponse>, ApiError> {
    Ok(Json(ForgetResponse {
        forgotten: state.store.forget_repo(body.path.trim())?,
    }))
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct RepoDetail {
    pub path: String,
    pub name: String,
    pub branch: Option<String>,
    pub default_scope: ScopeChoice,
    pub base_branch: Option<String>,
    pub branches: Vec<String>,
    pub recent_commits: Vec<CommitSummary>,
    pub working: WorkingState,
}

/// `POST /api/repos/inspect {path}`
pub async fn inspect_repo(
    State(state): State<Arc<AppState>>,
    Json(body): Json<PathBody>,
) -> Result<Json<RepoDetail>, ApiError> {
    let detail = blocking_bounded(
        state.probe_jobs.clone(),
        INSPECT_TIMEOUT,
        "inspecting the repository",
        move || {
            let root = canonical_repo(&body.path)?;
            let scope = detect_default_scope(&root)?;
            Ok(RepoDetail {
                path: root.display().to_string(),
                name: derive_repo_slug(&root),
                branch: current_branch(&root),
                default_scope: ScopeChoice::from_scope(&scope, false),
                base_branch: default_base_branch(&root),
                branches: branches(&root),
                recent_commits: recent_commits(&root, RECENT_COMMIT_LIMIT),
                working: working_state(&root)?,
            })
        },
    )
    .await?;
    Ok(Json(detail))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct RepoScopeBody {
    pub path: String,
    pub scope: ScopeChoice,
}

/// A selection over `repos`, ids assigned in path order.
pub(crate) fn selection_for(
    repos: &[RepoScopeBody],
    options: &StartOptions,
    custom_sensitive_globs: &[String],
) -> Result<ReviewSelection, ApiError> {
    if repos.is_empty() {
        return Err(ApiError::bad_request(
            "pick at least one repository or pull request",
        ));
    }
    let mut resolved = Vec::with_capacity(repos.len());
    for item in repos {
        let root = canonical_repo(&item.path)?;
        let (scope, exclude_untracked) = item.scope.to_scope(&root)?;
        resolved.push((root, scope, exclude_untracked));
    }
    // Stable ids whatever order the client sent the rows in.
    resolved.sort_by(|a, b| a.0.cmp(&b.0));
    let mut used = HashSet::new();
    let repos = resolved
        .into_iter()
        .map(|(root, scope, exclude_untracked)| RepoInput {
            repo_id: disambiguate_slug(&derive_repo_slug(&root), &mut used),
            root,
            scope,
            branch_hint: None,
            pr_url: None,
            is_readonly_cache: false,
            exclude_untracked,
        })
        .collect();
    Ok(ReviewSelection {
        repos,
        ..selection_for_options(options, custom_sensitive_globs)?
    })
}

/// The option half of a selection: spec paths, intent, strategy, provider and model.
pub(super) fn selection_for_options(
    options: &StartOptions,
    custom_sensitive_globs: &[String],
) -> Result<ReviewSelection, ApiError> {
    let clean = |s: &Option<String>| {
        s.as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let model = clean(&options.model);
    if let Some(ref model_id) = model
        && !hunkweave_ai::is_valid_model_id(model_id)
    {
        return Err(ApiError::bad_request(format!(
            "invalid model identifier: {model_id}"
        )));
    }
    let effort = options
        .effort
        .as_deref()
        .and_then(|e| hunkweave_ai::normalize_effort(Some(e)));
    if let Some(ref raw_effort) = clean(&options.effort)
        && !hunkweave_ai::is_valid_effort(raw_effort)
    {
        return Err(ApiError::bad_request(format!(
            "invalid effort level: {raw_effort}"
        )));
    }
    Ok(ReviewSelection {
        spec_paths: canonical_spec_paths_with_globs(&options.spec_paths, custom_sensitive_globs)?,
        intent: clean(&options.intent),
        strategy: options.strategy.trim().to_string(),
        provider: clean(&options.provider),
        model,
        effort,
        exclude_globs: normalize_exclude_globs(&options.exclude_globs),
        ..ReviewSelection::default()
    })
}

/// Each spec path must be a readable, non-sensitive, size-bounded file; returned canonicalized.
pub fn canonical_spec_paths(paths: &[String]) -> Result<Vec<PathBuf>, ApiError> {
    canonical_spec_paths_with_globs(paths, &[])
}

/// Like [`canonical_spec_paths`], additionally checking against configured sensitive globs.
pub fn canonical_spec_paths_with_globs(
    paths: &[String],
    custom_sensitive_globs: &[String],
) -> Result<Vec<PathBuf>, ApiError> {
    paths
        .iter()
        .map(|p| p.trim())
        .filter(|p| !p.is_empty())
        .map(|p| {
            let unreadable = || ApiError::bad_request(format!("spec file not readable: {p}"));
            let path = std::fs::canonicalize(p).map_err(|_| unreadable())?;
            if hunkweave_core::noise::is_sensitive_path(
                &path.to_string_lossy(),
                custom_sensitive_globs,
            ) {
                return Err(ApiError::bad_request(format!(
                    "sensitive file cannot be used as spec context: {p}"
                )));
            }
            if !path.is_file() {
                return Err(unreadable());
            }
            let file = std::fs::File::open(&path).map_err(|_| unreadable())?;
            let meta = file.metadata().map_err(|_| unreadable())?;
            if meta.len() > hunkweave_core::collect::MAX_SPEC_FILE_BYTES {
                return Err(ApiError::bad_request(format!(
                    "spec file exceeds {} MiB limit: {p}",
                    hunkweave_core::collect::MAX_SPEC_FILE_BYTES / (1024 * 1024)
                )));
            }
            Ok(path)
        })
        .collect()
}

#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct RepoCommitsBody {
    pub path: String,
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub offset: usize,
    #[serde(default)]
    pub limit: Option<usize>,
}

/// `POST /api/repos/commits {path, query?, offset?, limit?}` — paginated commit list for range selection.
pub async fn list_repo_commits(
    State(state): State<Arc<AppState>>,
    Json(body): Json<RepoCommitsBody>,
) -> Result<Json<CommitPage>, ApiError> {
    let page = blocking_bounded(
        state.probe_jobs.clone(),
        INSPECT_TIMEOUT,
        "loading commits",
        move || {
            let root = canonical_repo(&body.path)?;
            Ok(list_commits_page(
                &root,
                body.query.as_deref(),
                body.offset,
                body.limit.unwrap_or(25),
            ))
        },
    )
    .await?;
    Ok(Json(page))
}

/// `POST /api/repos/preview {path, scope}` — file and line counts from `git diff --numstat`
/// (see [`quick_size`]); never builds the ledger or calls a provider.
pub async fn preview_repo(
    State(state): State<Arc<AppState>>,
    Json(body): Json<RepoScopeBody>,
) -> Result<Json<DiffSize>, ApiError> {
    let size = blocking_bounded(
        state.probe_jobs.clone(),
        PREVIEW_TIMEOUT,
        "counting changes",
        move || {
            let options = StartOptions {
                strategy: "none".to_string(),
                ..StartOptions::default()
            };
            let selection = selection_for(std::slice::from_ref(&body), &options, &[])?;
            Ok(quick_size(&selection.repos[0])?)
        },
    )
    .await?;
    Ok(Json(size))
}
