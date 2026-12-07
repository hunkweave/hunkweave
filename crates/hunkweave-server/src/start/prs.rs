use std::collections::HashSet;
use std::path::{Path as FsPath, PathBuf};
use std::sync::Arc;

use axum::Json;
use axum::extract::State;
use hunkweave_core::discover::{disambiguate_slug, quick_size};
use hunkweave_core::pr::{OpenPr, PrMetadataFetcher, PrRef, ResolvedPr, parse_pr_ref, resolve_pr};
use hunkweave_core::selection::ReviewSelection;
use serde::{Deserialize, Serialize};

use crate::AppState;
use crate::routes::ApiError;

use super::repos::{PathBody, canonical_repo, selection_for_options};
use super::{OPEN_PR_TIMEOUT, StartOptions, blocking_bounded};

/// Each PR as its canonical URL, sorted and deduplicated; a review takes PRs by URL only.
pub(super) fn canonical_pr_urls(prs: &[String]) -> Result<Vec<String>, ApiError> {
    let mut urls = Vec::with_capacity(prs.len());
    for pr in prs {
        match parse_pr_ref(pr)? {
            PrRef::Url { url, .. } => urls.push(url),
            PrRef::Number(_) => {
                return Err(ApiError::bad_request(
                    "look the PR number up first and start from its URL",
                ));
            }
        }
    }
    urls.sort();
    urls.dedup();
    Ok(urls)
}

pub(super) fn remembered_repos(state: &AppState) -> Result<Vec<PathBuf>, ApiError> {
    Ok(state
        .store
        .list_remembered_repos()?
        .into_iter()
        .map(PathBuf::from)
        .collect())
}

/// Blocking: resolves and fetches one PR, pinned to the commits it points at now.
fn resolve_blocking(
    host: &dyn PrMetadataFetcher,
    cache_base: &FsPath,
    pr: &str,
    cwd: &FsPath,
    candidates: &[PathBuf],
) -> Result<ResolvedPr, ApiError> {
    futures::executor::block_on(resolve_pr(pr, host, candidates, cache_base, cwd))
        .map_err(|err| ApiError::bad_gateway(format!("could not open pull request {pr}: {err}")))
}

/// A PR review: one repository per PR, with each PR's title and description as context.
pub(super) fn pr_selection(
    prs: &[String],
    host: Arc<dyn PrMetadataFetcher>,
    cache_base: &FsPath,
    remembered: &[PathBuf],
    options: &StartOptions,
    custom_sensitive_globs: &[String],
) -> Result<ReviewSelection, ApiError> {
    let mut used = HashSet::new();
    let mut repos = Vec::with_capacity(prs.len());
    let mut extra_specs = Vec::with_capacity(prs.len());
    let cwd = std::env::temp_dir();
    for pr in prs {
        let resolved = resolve_blocking(host.as_ref(), cache_base, pr, &cwd, remembered)?;
        let mut repo = resolved.pinned_repo();
        repo.repo_id = disambiguate_slug(&repo.repo_id, &mut used);
        repos.push(repo);
        extra_specs.push(resolved.spec);
    }
    Ok(ReviewSelection {
        repos,
        extra_specs,
        ..selection_for_options(options, custom_sensitive_globs)?
    })
}

#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct PrBody {
    pub pr: String,
    #[serde(default)]
    pub repo_path: Option<String>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct PrPreview {
    pub url: String,
    pub number: u64,
    pub title: String,
    pub author: String,
    pub base_ref: String,
    pub head_ref: String,
    pub repo_name: String,
    pub files: usize,
    pub added: usize,
    pub removed: usize,
}

/// The git toplevel of `path`, which must be a remembered repository.
fn remembered_repo(path: &str, remembered: &[PathBuf]) -> Result<PathBuf, ApiError> {
    let root = canonical_repo(path)?;
    if !remembered.contains(&root) {
        return Err(ApiError::bad_request(format!(
            "not a remembered repository: {}",
            root.display()
        )));
    }
    Ok(root)
}

/// `POST /api/prs/lookup {pr, repo_path?}` — resolves and fetches one PR, then counts it.
/// Never calls a provider.
pub async fn lookup_pr(
    State(state): State<Arc<AppState>>,
    Json(body): Json<PrBody>,
) -> Result<Json<PrPreview>, ApiError> {
    // Validated before anything is spawned.
    let parsed = parse_pr_ref(&body.pr)?;
    let repo_path = body
        .repo_path
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(str::to_string);
    if matches!(parsed, PrRef::Number(_)) && repo_path.is_none() {
        return Err(ApiError::bad_request("a PR number needs a repository"));
    }
    let remembered = remembered_repos(&state)?;
    let host = state.pr_host();
    let cache_base = state.pr_cache_base()?;
    let limit = state.pr_timeout();
    let preview = blocking_bounded(
        state.heavy_jobs.clone(),
        limit,
        "looking up the pull request",
        move || {
            let (cwd, candidates) = match repo_path {
                Some(path) => {
                    let root = remembered_repo(&path, &remembered)?;
                    (root.clone(), vec![root])
                }
                None => (std::env::temp_dir(), remembered),
            };
            let resolved =
                resolve_blocking(host.as_ref(), &cache_base, &body.pr, &cwd, &candidates)?;
            let size = quick_size(&resolved.pinned_repo())?;
            let meta = resolved.meta;
            Ok(PrPreview {
                url: meta.url,
                number: meta.number,
                title: meta.title,
                author: meta.author,
                base_ref: meta.base_ref_name,
                head_ref: meta.head_ref_name,
                repo_name: meta.repo,
                files: size.files,
                added: size.added,
                removed: size.removed,
            })
        },
    )
    .await?;
    Ok(Json(preview))
}

/// `POST /api/prs/open {path}` — a remembered repository's open PRs/MRs, on request only.
pub async fn list_open_prs(
    State(state): State<Arc<AppState>>,
    Json(body): Json<PathBody>,
) -> Result<Json<Vec<OpenPr>>, ApiError> {
    let remembered = remembered_repos(&state)?;
    let host = state.pr_host();
    let list = blocking_bounded(
        state.probe_jobs.clone(),
        OPEN_PR_TIMEOUT,
        "listing open pull requests",
        move || {
            let root = remembered_repo(&body.path, &remembered)?;
            futures::executor::block_on(host.list_open(&root))
                .map_err(|err| ApiError::bad_gateway(err.to_string()))
        },
    )
    .await?;
    Ok(Json(list))
}
