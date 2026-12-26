#[cfg(feature = "embed-ui")]
use std::borrow::Cow;
use std::process::Stdio;
use std::sync::Arc;

use axum::Json;
#[cfg(feature = "embed-ui")]
use axum::body::Body;
use axum::extract::{Query, State};
#[cfg(feature = "embed-ui")]
use axum::http::header;
use axum::http::{StatusCode, Uri};
use axum::response::{IntoResponse, Redirect, Response};
use hunkweave_core::git::{
    RepoInput, read_file_context_with_total, read_full_blob, resolve_full_diff_args,
    resolve_scope_endpoints,
};
use hunkweave_core::types::{CoreError, FileEntry, FileStatus, HunkLedger};
#[cfg(feature = "embed-ui")]
use rust_embed::RustEmbed;
use serde::{Deserialize, Serialize};
use tokio::process::Command;

use crate::AppState;

use super::{ApiError, ReviewCtx};

#[cfg(feature = "embed-ui")]
#[derive(RustEmbed)]
#[folder = "../../web/dist"]
struct WebAssets;

#[derive(Debug, Deserialize)]
pub struct FileContextQuery {
    pub repo_id: String,
    pub path: String,
    #[serde(default)]
    pub side: Option<String>,
    #[serde(default)]
    pub start_line: Option<usize>,
    #[serde(default)]
    pub end_line: Option<usize>,
    #[serde(default)]
    pub full_diff: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct FileContextResponse {
    pub repo_id: String,
    pub path: String,
    pub side: String,
    pub start_line: usize,
    pub end_line: usize,
    pub is_binary: bool,
    pub full_diff: bool,
    #[serde(default)]
    pub total_lines: Option<usize>,
    pub lines: Vec<String>,
    pub diff_lines: Vec<String>,
}

/// `GET /api/r/{review_id}/file-context` — fetches file lines (`±` context) or full diff for folded `BulkData` files.
pub async fn get_file_context(
    ReviewCtx(review): ReviewCtx,
    Query(query): Query<FileContextQuery>,
) -> Result<Json<FileContextResponse>, ApiError> {
    let data = review.data();
    let file_entry =
        find_ledger_file(&data.ledger, &query.repo_id, &query.path).ok_or_else(|| {
            ApiError::not_found(format!(
                "file '{}:{}' not found in hunk ledger",
                query.repo_id, query.path
            ))
        })?;

    let repo = data
        .repos
        .iter()
        .find(|r| r.repo_id == query.repo_id)
        .ok_or_else(|| ApiError::not_found(format!("repository '{}' not found", query.repo_id)))?;

    let side = query
        .side
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("head")
        .to_ascii_lowercase();
    let full_diff = query.full_diff.unwrap_or(false);
    let start_line = query.start_line.unwrap_or(1).max(1);
    let end_line = query
        .end_line
        .unwrap_or_else(|| start_line.saturating_add(300))
        .max(start_line)
        .min(start_line.saturating_add(200_000));

    if full_diff {
        let diff_lines = read_file_full_diff(repo, file_entry).await?;
        return Ok(Json(FileContextResponse {
            repo_id: query.repo_id,
            path: query.path,
            side,
            start_line,
            end_line,
            is_binary: file_entry.is_binary,
            full_diff: true,
            total_lines: None,
            lines: Vec::new(),
            diff_lines,
        }));
    }

    if file_entry.is_binary {
        return Ok(Json(FileContextResponse {
            repo_id: query.repo_id,
            path: query.path,
            side,
            start_line,
            end_line,
            is_binary: true,
            full_diff: false,
            total_lines: None,
            lines: Vec::new(),
            diff_lines: Vec::new(),
        }));
    }

    let repo_root = repo.root.clone();
    let repo_scope = repo.scope.clone();
    let old_path = file_entry.old_path.clone();
    let rel_path = file_entry.rel_path.clone();
    let side_clone = side.clone();

    let (lines, total_lines) = tokio::task::spawn_blocking(move || {
        let endpoints = resolve_scope_endpoints(&repo_root, &repo_scope)?;
        let (ref_spec, path_to_read) = match side_clone.as_str() {
            "old" | "base" => (
                endpoints.base_ref,
                old_path.as_deref().unwrap_or(rel_path.as_str()),
            ),
            "head_commit" => (Some("HEAD".to_string()), rel_path.as_str()),
            _ => (endpoints.head_ref, rel_path.as_str()),
        };

        match read_file_context_with_total(
            &repo_root,
            ref_spec.as_deref(),
            path_to_read,
            start_line,
            end_line,
        ) {
            Ok((lines, total)) => Ok((lines, Some(total))),
            Err(CoreError::NotFound(_)) => Ok((Vec::new(), Some(0))),
            Err(err) => Err(ApiError::from(err)),
        }
    })
    .await
    .map_err(|err| ApiError::internal(format!("file context worker failed: {err}")))??;

    Ok(Json(FileContextResponse {
        repo_id: query.repo_id,
        path: query.path,
        side,
        start_line,
        end_line,
        is_binary: false,
        full_diff: false,
        total_lines,
        lines,
        diff_lines: Vec::new(),
    }))
}

/// Serves embedded SPA assets from `web/dist/` (with `index.html` client-routing fallback) or redirects in dev mode.
pub async fn static_spa_handler(State(state): State<Arc<AppState>>, uri: Uri) -> Response {
    if let Some(dev_url) = state.server_config.dev_web_url.as_deref() {
        let target = format!(
            "{}{}",
            dev_url.trim_end_matches('/'),
            uri.path_and_query().map(|pq| pq.as_str()).unwrap_or("/")
        );
        return Redirect::temporary(&target).into_response();
    }

    #[cfg(feature = "embed-ui")]
    {
        let raw_path = uri.path().trim_start_matches('/');
        let asset_path = if raw_path.is_empty() {
            "index.html"
        } else {
            raw_path
        };

        if let Some(file) = WebAssets::get(asset_path) {
            let precompressed = asset_path.ends_with(".gz");
            let logical_path = asset_path.strip_suffix(".gz").unwrap_or(asset_path);
            return embedded_asset_response(logical_path, file.data, precompressed);
        }

        if !asset_path.ends_with(".gz")
            && let Some(gz_file) = WebAssets::get(&format!("{asset_path}.gz"))
        {
            return embedded_asset_response(asset_path, gz_file.data, true);
        }

        // Only extension-less client routes fall back to the SPA shell.
        if is_asset_like_path(asset_path) {
            return (StatusCode::NOT_FOUND, "asset not found").into_response();
        }

        if let Some(index) = WebAssets::get("index.html") {
            return embedded_asset_response("index.html", index.data, false);
        }

        (StatusCode::NOT_FOUND, "embedded frontend assets missing").into_response()
    }

    #[cfg(not(feature = "embed-ui"))]
    {
        let _ = uri;
        (
            StatusCode::NOT_FOUND,
            "headless server: web UI not embedded",
        )
            .into_response()
    }
}

#[cfg(feature = "embed-ui")]
fn is_asset_like_path(path: &str) -> bool {
    path.starts_with("assets/")
        || path
            .rsplit('/')
            .next()
            .is_some_and(|segment| segment.contains('.'))
}

#[cfg(feature = "embed-ui")]
fn embedded_asset_response(path: &str, bytes: Cow<'static, [u8]>, gzipped: bool) -> Response {
    let mime = mime_guess::from_path(path).first_or_octet_stream();
    let content_type = if path == "index.html" || mime == mime_guess::mime::TEXT_HTML {
        "text/html; charset=utf-8".to_string()
    } else {
        mime.as_ref().to_string()
    };
    // Vite fingerprints everything under assets/; the shell must always revalidate.
    let cache_control = if path.starts_with("assets/") {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    };

    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CACHE_CONTROL, cache_control);
    if gzipped {
        builder = builder
            .header(header::CONTENT_ENCODING, "gzip")
            .header(header::VARY, "Accept-Encoding");
    }
    builder
        .body(Body::from(bytes))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn find_ledger_file<'a>(
    ledger: &'a HunkLedger,
    repo_id: &str,
    rel_path: &str,
) -> Option<&'a FileEntry> {
    ledger.files.iter().find(|file| {
        file.repo_id.as_str() == repo_id
            && (file.rel_path == rel_path || file.old_path.as_deref() == Some(rel_path))
    })
}

async fn run_git_cmd(
    root: &std::path::Path,
    args: &[&str],
) -> Result<std::process::Output, ApiError> {
    let mut cmd = Command::new("git");
    cmd.arg("-c")
        .arg("core.quotePath=false")
        .arg("-c")
        .arg("diff.noprefix=false")
        .arg("-c")
        .arg("diff.mnemonicPrefix=false")
        .arg("-C")
        .arg(root)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    match tokio::time::timeout(std::time::Duration::from_secs(30), cmd.output()).await {
        Ok(res) => res.map_err(|err| ApiError::internal(format!("failed to run git: {err}"))),
        Err(_) => Err(ApiError::internal("git command timed out")),
    }
}

async fn read_file_full_diff(
    repo: &RepoInput,
    file_entry: &FileEntry,
) -> Result<Vec<String>, ApiError> {
    if file_entry.is_binary {
        return Ok(Vec::new());
    }

    if !file_entry.hunks.is_empty() && file_entry.hunks.iter().all(|h| !h.is_bulk_placeholder) {
        let mut lines = Vec::new();
        for hunk in &file_entry.hunks {
            lines.push(hunk.header.clone());
            lines.extend(hunk.lines.iter().cloned());
        }
        return Ok(lines);
    }

    if file_entry.status == FileStatus::Untracked {
        let root = repo.root.clone();
        let rel_path = file_entry.rel_path.clone();
        return tokio::task::spawn_blocking(move || {
            let content = read_full_blob(&root, None, &rel_path)?;
            let raw_lines: Vec<&str> = content.lines().collect();
            let mut out = Vec::with_capacity(raw_lines.len() + 1);
            out.push(format!("@@ -0,0 +1,{} @@", raw_lines.len()));
            out.extend(raw_lines.into_iter().map(|line| format!("+{line}")));
            Ok::<Vec<String>, ApiError>(out)
        })
        .await
        .map_err(|err| ApiError::internal(format!("diff reader worker failed: {err}")))?;
    }

    let root_for_scope = repo.root.clone();
    let scope_for_args = repo.scope.clone();
    let scope_args = tokio::task::spawn_blocking(move || {
        resolve_full_diff_args(&root_for_scope, &scope_for_args).map_err(ApiError::from)
    })
    .await
    .map_err(|err| ApiError::internal(format!("diff args worker failed: {err}")))??;
    let mut args = vec![
        "diff".to_string(),
        "--unified=3".to_string(),
        "--no-color".to_string(),
        "--find-renames".to_string(),
        "--no-ext-diff".to_string(),
        "--no-textconv".to_string(),
    ];
    args.extend(scope_args);
    args.push("--".to_string());
    args.push(file_entry.rel_path.clone());
    if let Some(old_path) = file_entry.old_path.as_ref() {
        args.push(old_path.clone());
    }

    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let output = run_git_cmd(&repo.root, &arg_refs).await?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(ApiError::internal(format!("git diff failed: {stderr}")));
    }

    let text = String::from_utf8_lossy(&output.stdout);
    Ok(text.lines().map(str::to_string).collect())
}

#[derive(Debug, Deserialize)]
pub struct CallSitesQuery {
    pub repo_id: String,
    pub file_path: String,
    pub symbol: String,
}

/// `GET /api/r/{review_id}/call-sites` — AST-backed blast-radius caller lookup for a symbol.
pub async fn get_call_sites(
    State(state): State<Arc<AppState>>,
    ReviewCtx(review): ReviewCtx,
    Query(query): Query<CallSitesQuery>,
) -> Result<Json<hunkweave_ast::SymbolCallSites>, ApiError> {
    if query.symbol.trim().is_empty() {
        return Err(ApiError::bad_request("symbol query parameter is required"));
    }
    let data = review.data();
    let repo = data
        .repos
        .iter()
        .find(|r| r.repo_id == query.repo_id)
        .ok_or_else(|| ApiError::bad_request(format!("unknown repository '{}'", query.repo_id)))?;
    let globs = state.base_config.custom_sensitive_globs.clone();
    if hunkweave_core::noise::is_sensitive_path(&query.file_path, &globs) {
        return Err(ApiError::forbidden("sensitive files cannot be scanned for call sites"));
    }
    let diff_files: std::collections::HashSet<String> = data
        .ledger
        .files
        .iter()
        .filter(|f| f.repo_id.as_str() == query.repo_id)
        .map(|f| f.rel_path.replace('\\', "/"))
        .collect();
    let repo_root = repo.root.clone();
    let file_path = query.file_path.clone();
    let symbol = query.symbol.clone();

    let result = tokio::task::spawn_blocking(move || {
        hunkweave_ast::find_symbol_call_sites_with_globs(
            &repo_root,
            &file_path,
            &symbol,
            &diff_files,
            25,
            &globs,
        )
    })
    .await
    .map_err(|err| ApiError::internal(format!("call-site lookup failed: {err}")))?;

    Ok(Json(result))
}
