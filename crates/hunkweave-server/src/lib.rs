//! Local `axum` HTTP/SSE server, auth/CSRF middleware, and embedded SPA assets for hunkweave.

pub mod auth;
pub mod pool;
pub mod review;
pub mod routes;
#[cfg(feature = "schemars")]
pub mod schema;
pub mod start;

pub use hunkweave_core::{collect, discover, pr, selection};

use std::fmt::Write as _;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::panic::AssertUnwindSafe;
use std::str::FromStr;
use std::sync::Arc;
use std::sync::atomic::{AtomicU16, Ordering};

use axum::Router;
use axum::extract::Request;
use axum::http::{HeaderValue, header};
use axum::middleware::{self, Next};
use axum::response::Response;
use axum::routing::{get, patch, post, put};
use futures::FutureExt as _;
use hunkweave_ai::AgySessionPool;
use hunkweave_ai::analyzer::{
    AnalysisProgress, Analyzer, AstHybridAnalyzer, DigestAiAnalyzer, StrategyKind,
};
use hunkweave_ai::provider::{
    AiError, AiProvider, ProviderChoice, resolve_provider_with_session_pool,
};
use hunkweave_core::config::Config;
use hunkweave_core::git::RepoInput;
use hunkweave_core::store::StateStore;
use hunkweave_core::types::{CoreError, HunkLedger, ReviewPlan};
use hunkweave_core::verifier::VerificationReport;
use rand::RngExt;
use thiserror::Error;
use tokio::net::TcpListener;
use tokio::sync::{Mutex, RwLock, Semaphore, broadcast, mpsc};
use tokio::task::JoinHandle;

use crate::auth::{host_and_csrf_middleware, require_api_auth};
use crate::collect::{CollectError, ReviewData, collect_review_data};
use crate::pool::{MAX_PROVIDER_CALLS, PooledProvider};
use crate::review::{MAX_OPEN_REVIEWS, Review, ReviewRegistry};
use crate::routes::{
    api_health, api_not_found, auth_handshake, check_cli_upgrade, close_ask_chat_session,
    close_review, create_note, delete_note, explain_chat_stream, explain_selection,
    explain_selection_stream, export_agent_prompt, export_markdown, file_summary_stream,
    generate_walkthrough, get_blast_radius, get_call_sites, get_explain_widget, get_file_context,
    get_file_folding, get_review_doc_drift, get_start_doc_drift, hydrate_context,
    sync_review_index, sync_start_index,
    get_review_context_health,
    get_review_repo_map, get_revision, get_session, get_start_context_health, get_start_repo_map,
    locate_explore_task, preview_explore, start_explore,
    list_prompts, list_reviews,
    refresh_review, rerun_analysis, reset_all_prompts, reset_prompt, reset_review_progress,
    resolve_all_notes, run_cli_upgrade, set_chapter_reviewed, set_hunk_status, static_spa_handler,
    stream_analysis, summarize_file, sync_context_from_review, update_note, update_prompt,
    watch_review,
};
use crate::selection::ReviewSelection;

/// Strict CSP sent on main SPA and API responses (no `'unsafe-inline'` in `script-src`).
pub const CONTENT_SECURITY_POLICY: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/// CSP sent on sandboxed Explain Selection interactive widget HTML responses.
pub const EXPLAIN_WIDGET_CSP: &str = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; font-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";

/// Default lifetime for the single-use browser `/auth` launch token.
pub const DEFAULT_LAUNCH_TOKEN_TTL: std::time::Duration = std::time::Duration::from_secs(300);

const MAX_EXPLAIN_WIDGETS: usize = 64;

/// Errors returned while initializing or binding `hunkweave-server`.
#[derive(Debug, Error)]
pub enum ServerError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("core error: {0}")]
    Core(#[from] CoreError),

    #[error("AI error: {0}")]
    Ai(#[from] AiError),

    #[error("refusing non-loopback bind: {0}")]
    InvalidBind(String),

    #[error("{0}")]
    Other(String),
}

/// Configuration for the local HTTP/SSE server.
#[derive(Debug, Clone, Default)]
pub struct ServerConfig {
    pub port: u16,
    pub dev_web_url: Option<String>,
}

type ProgressSink = Arc<dyn Fn(String) + Send + Sync>;

/// Short-lived cache of the last unfiltered start preview so exclude tweaks re-filter in memory.
pub(crate) struct CachedPreview {
    pub target_key: String,
    pub repos_key: String,
    pub last_excludes: Vec<String>,
    pub collected_at: std::time::Instant,
    pub selection: crate::selection::ReviewSelection,
    pub data: crate::collect::ReviewData,
}

struct LaunchTokenState {
    issued_at: std::time::Instant,
    ttl: std::time::Duration,
    consumed: bool,
}

/// Process-wide state. Everything about one review lives in `review::Review`.
pub struct AppState {
    pub reviews: ReviewRegistry,
    pub launch_review_id: std::sync::RwLock<Option<String>>,
    pub store: Arc<StateStore>,
    pub base_config: Config,
    pub launch_token: String,
    pub api_token: String,
    launch_token_state: std::sync::Mutex<LaunchTokenState>,
    pub session_cookie: String,
    pub server_config: ServerConfig,
    pub bound_port: AtomicU16,
    pub provider_pool: Arc<Semaphore>,
    /// Warm persistent `agy` CLI sessions keyed by session ID for multi-turn Ask chats.
    pub agy_chat_sessions: Arc<AgySessionPool>,
    pub start_defaults: std::sync::RwLock<crate::start::StartDefaults>,
    /// Bounds concurrent diff collections from the start screen.
    pub heavy_jobs: Arc<Semaphore>,
    /// Bounds concurrent lightweight git probe and PR list requests.
    pub probe_jobs: Arc<Semaphore>,
    pr_host: std::sync::RwLock<Arc<dyn crate::pr::PrMetadataFetcher>>,
    pr_cache_base: std::sync::RwLock<Option<std::path::PathBuf>>,
    pr_timeout: std::sync::RwLock<std::time::Duration>,
    progress_sink: std::sync::RwLock<Option<ProgressSink>>,
    /// One lock per review id, so a slow PR rebuild holds up only its own review.
    rebuild_locks: std::sync::Mutex<std::collections::HashMap<String, Arc<Mutex<()>>>>,
    /// In-memory cache of CLI-discovered provider models keyed by provider name.
    model_cache:
        tokio::sync::RwLock<std::collections::HashMap<String, hunkweave_ai::ProviderModels>>,
    /// Serializes model discovery subprocess spawns across concurrent requests.
    model_refresh_lock: Mutex<()>,
    /// Short-lived unfiltered start preview cache so changing exclude globs does not re-run `git diff`.
    pub(crate) preview_cache: Mutex<Option<CachedPreview>>,
    /// Bounded ring buffer of sanitized Explain Selection interactive HTML widgets.
    explain_widgets: std::sync::Mutex<std::collections::VecDeque<(String, String, String)>>,
    /// Serializes `hunkweave upgrade` subprocess checks and binary swaps.
    pub(crate) upgrade_lock: Mutex<()>,
    /// Test override for the executable invoked by CLI upgrade endpoints.
    upgrade_bin_override: std::sync::RwLock<Option<std::path::PathBuf>>,
    /// Active built-in prompt overrides persisted in `config.toml`.
    pub prompt_overrides: std::sync::RwLock<std::collections::BTreeMap<String, String>>,
    /// Serializes `config.toml` read-modify-write updates across concurrent requests.
    pub(crate) config_write_lock: Mutex<()>,
    /// Optional explicit `config.toml` path (used by tests and `--config`).
    config_path: std::sync::RwLock<Option<std::path::PathBuf>>,
}

/// Another review now holds this id (it was reloaded); the caller's copy must not run.
#[derive(Debug, Error)]
#[error("review was reloaded; open it again")]
pub struct ReviewReplaced;

#[derive(Debug, Error)]
pub enum ReviewLookupError {
    #[error("review not found")]
    NotFound,
    /// A PR review rebuilds (and fetches) only when it is opened or refreshed.
    #[error("review is not open; reload to reopen it")]
    NotOpen,
    #[error(transparent)]
    Collect(#[from] CollectError),
    #[error(transparent)]
    Core(#[from] CoreError),
    /// A page error from a bounded job (time limit, PR host failure).
    #[error("{0}")]
    Api(crate::routes::ApiError),
}

impl AppState {
    /// A server with no review yet.
    pub fn empty(store: Arc<StateStore>, base_config: Config, server_config: ServerConfig) -> Self {
        let initial_port = server_config.port;
        let start_defaults = crate::start::StartDefaults {
            cwd_repo: None,
            options: crate::start::StartOptions {
                strategy: base_config.default_strategy.clone(),
                provider: Some(base_config.default_provider.clone()),
                model: base_config.default_model.clone(),
                ..crate::start::StartOptions::default()
            },
            flags_given: crate::start::FlagsGiven::default(),
        };
        let initial_prompts = base_config.prompts.clone();
        Self {
            reviews: ReviewRegistry::new(MAX_OPEN_REVIEWS),
            launch_review_id: std::sync::RwLock::new(None),
            store,
            base_config,
            launch_token: generate_secret_hex(),
            api_token: generate_secret_hex(),
            launch_token_state: std::sync::Mutex::new(LaunchTokenState {
                issued_at: std::time::Instant::now(),
                ttl: DEFAULT_LAUNCH_TOKEN_TTL,
                consumed: false,
            }),
            session_cookie: generate_secret_hex(),
            server_config,
            bound_port: AtomicU16::new(initial_port),
            provider_pool: Arc::new(Semaphore::new(MAX_PROVIDER_CALLS)),
            agy_chat_sessions: Arc::new(AgySessionPool::new()),
            start_defaults: std::sync::RwLock::new(start_defaults),
            heavy_jobs: Arc::new(Semaphore::new(crate::start::MAX_HEAVY_JOBS)),
            probe_jobs: Arc::new(Semaphore::new(crate::start::MAX_GIT_PROBE_JOBS)),
            pr_host: std::sync::RwLock::new(Arc::new(crate::pr::CliPrMetadataFetcher::default())),
            pr_cache_base: std::sync::RwLock::new(None),
            pr_timeout: std::sync::RwLock::new(crate::start::PR_TIMEOUT),
            progress_sink: std::sync::RwLock::new(None),
            rebuild_locks: std::sync::Mutex::new(std::collections::HashMap::new()),
            model_cache: tokio::sync::RwLock::new(std::collections::HashMap::new()),
            model_refresh_lock: Mutex::new(()),
            preview_cache: Mutex::new(None),
            explain_widgets: std::sync::Mutex::new(std::collections::VecDeque::new()),
            upgrade_lock: Mutex::new(()),
            upgrade_bin_override: std::sync::RwLock::new(None),
            prompt_overrides: std::sync::RwLock::new(initial_prompts),
            config_write_lock: Mutex::new(()),
            config_path: std::sync::RwLock::new(None),
        }
    }

    /// Returns cached CLI model discovery output unless `refresh` is requested or uncached.
    pub async fn cached_provider_models(
        &self,
        provider: hunkweave_ai::CliKind,
        refresh: bool,
    ) -> hunkweave_ai::ProviderModels {
        let key = provider.as_str();
        if !refresh {
            let guard = self.model_cache.read().await;
            if let Some(hit) = guard.get(key) {
                return hit.clone();
            }
        }
        let _refresh_guard = self.model_refresh_lock.lock().await;
        if !refresh {
            let guard = self.model_cache.read().await;
            if let Some(hit) = guard.get(key) {
                return hit.clone();
            }
        }
        let discovered = hunkweave_ai::discover_provider_models(provider, &self.base_config).await;
        if discovered.error.is_none() {
            let mut guard = self.model_cache.write().await;
            guard.insert(key.to_string(), discovered.clone());
        }
        discovered
    }

    pub fn set_start_defaults(&self, defaults: crate::start::StartDefaults) {
        *self
            .start_defaults
            .write()
            .unwrap_or_else(|e| e.into_inner()) = defaults;
    }

    pub fn prompt_overrides(&self) -> std::collections::BTreeMap<String, String> {
        self.prompt_overrides
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn config_path(&self) -> Option<std::path::PathBuf> {
        self.config_path
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn with_config_path(self, path: std::path::PathBuf) -> Self {
        *self.config_path.write().unwrap_or_else(|e| e.into_inner()) = Some(path);
        self
    }

    pub fn with_agy_chat_sessions(mut self, pool: Arc<AgySessionPool>) -> Self {
        self.agy_chat_sessions = pool;
        self
    }

    pub fn set_pr_host(&self, host: Arc<dyn crate::pr::PrMetadataFetcher>) {
        *self.pr_host.write().unwrap_or_else(|e| e.into_inner()) = host;
    }

    pub fn pr_host(&self) -> Arc<dyn crate::pr::PrMetadataFetcher> {
        self.pr_host
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn set_pr_cache_base(&self, dir: std::path::PathBuf) {
        *self
            .pr_cache_base
            .write()
            .unwrap_or_else(|e| e.into_inner()) = Some(dir);
    }

    /// Resolved lazily, so a server that never sees a PR never needs a cache directory.
    pub fn pr_cache_base(&self) -> Result<std::path::PathBuf, CoreError> {
        match self
            .pr_cache_base
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
        {
            Some(dir) => Ok(dir),
            None => crate::pr::default_xdg_cache_base(),
        }
    }

    /// The time limit of a PR job (lookup, collection, refresh); `PR_TIMEOUT` unless changed.
    pub fn set_pr_timeout(&self, limit: std::time::Duration) {
        *self.pr_timeout.write().unwrap_or_else(|e| e.into_inner()) = limit;
    }

    pub fn pr_timeout(&self) -> std::time::Duration {
        *self.pr_timeout.read().unwrap_or_else(|e| e.into_inner())
    }

    /// Re-collects a saved selection as it is now. PRs are fetched again, on a heavy-job slot
    /// under the PR time limit.
    pub async fn recollect(
        &self,
        selection: ReviewSelection,
    ) -> Result<(ReviewSelection, ReviewData), ReviewLookupError> {
        let config = self.base_config.clone();
        if selection.repos.iter().all(|r| r.pr_url.is_none()) {
            return Ok(tokio::task::spawn_blocking(move || {
                collect_review_data(&selection, &config).map(|data| (selection, data))
            })
            .await
            .map_err(|err| CoreError::Storage(format!("diff collection task failed: {err}")))??);
        }
        let host = self.pr_host();
        let cache_base = self.pr_cache_base()?;
        let collect_error =
            |err: CollectError| crate::routes::ApiError::from(ReviewLookupError::Collect(err));
        crate::start::blocking_bounded(
            self.heavy_jobs.clone(),
            self.pr_timeout(),
            "fetching the pull request",
            move || {
                let fresh = collect::refresh_pull_requests(&selection, host.as_ref(), &cache_base)
                    .map_err(collect_error)?;
                let data = collect_review_data(&fresh, &config).map_err(collect_error)?;
                Ok((fresh, data))
            },
        )
        .await
        .map_err(ReviewLookupError::Api)
    }

    /// Print each analysis's progress to stderr, prefixed with the review's title.
    pub fn log_progress_to_stderr(&self) {
        self.log_progress_with(|line| eprintln!("{line}"));
    }

    /// Sends each analysis progress line, prefixed with the review's title, to `sink`.
    pub fn log_progress_with(&self, sink: impl Fn(String) + Send + Sync + 'static) {
        *self
            .progress_sink
            .write()
            .unwrap_or_else(|e| e.into_inner()) = Some(Arc::new(sink));
    }

    fn progress_sink(&self) -> Option<ProgressSink> {
        self.progress_sink
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn start_defaults(&self) -> crate::start::StartDefaults {
        self.start_defaults
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// A server holding one launched review whose id is `session_id`.
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        session_id: impl Into<String>,
        ledger: HunkLedger,
        repos: Vec<RepoInput>,
        spec_texts: Vec<(String, String)>,
        current_plan: Option<ReviewPlan>,
        store: Arc<StateStore>,
        provider: Option<Arc<dyn AiProvider>>,
        strategy: StrategyKind,
        base_config: Config,
        server_config: ServerConfig,
    ) -> Self {
        let state = Self::empty(store.clone(), base_config.clone(), server_config);
        let id = session_id.into();
        let selection = ReviewSelection {
            repos: repos.clone(),
            extra_specs: spec_texts.clone(),
            strategy: strategy.to_string(),
            provider: provider.as_ref().map(|p| p.name().to_string()),
            model: base_config.default_model.clone(),
            ..ReviewSelection::default()
        };
        let data = ReviewData {
            ledger,
            repos,
            spec_texts,
            commit_subjects: Vec::new(),
            wt_fingerprint: None,
        };
        let mut review = Review::new(
            id.clone(),
            selection.title(),
            selection,
            data,
            store,
            provider.map(|p| state.pooled(p)),
            strategy,
            base_config,
        );
        review.current_plan = RwLock::new(current_plan);
        // Best effort here; `open_review` is the path that must not lose the selection.
        if let Err(err) = review.persist_selection() {
            eprintln!("[hunkweave] could not save review {id}: {err}");
        }
        state.reviews.insert(review);
        state.set_launch_review(&id);
        state
    }

    /// Overrides the auto-generated launch token and session cookie (useful for deterministic tests).
    pub fn with_tokens(
        mut self,
        launch_token: impl Into<String>,
        session_cookie: impl Into<String>,
    ) -> Self {
        self.launch_token = launch_token.into();
        self.session_cookie = session_cookie.into();
        self
    }

    /// Overrides the auto-generated Bearer API token (useful for deterministic tests).
    pub fn with_api_token(mut self, api_token: impl Into<String>) -> Self {
        self.api_token = api_token.into();
        self
    }

    /// Overrides the executable invoked by `/api/cli/upgrade*` (useful for deterministic tests).
    pub fn with_upgrade_bin(self, path: impl Into<std::path::PathBuf>) -> Self {
        *self
            .upgrade_bin_override
            .write()
            .unwrap_or_else(|e| e.into_inner()) = Some(path.into());
        self
    }

    pub(crate) fn upgrade_bin(&self) -> Result<std::path::PathBuf, std::io::Error> {
        if let Some(path) = self
            .upgrade_bin_override
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
        {
            return Ok(path);
        }
        std::env::current_exe()
    }

    /// Sets the TTL of the single-use `/auth` launch token (useful for expiry tests).
    pub fn with_launch_token_ttl(self, ttl: std::time::Duration) -> Self {
        let mut guard = self
            .launch_token_state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.ttl = ttl;
        drop(guard);
        self
    }

    /// Validates and consumes the single-use `/auth` launch token if it has not expired.
    pub fn consume_launch_token(&self, provided: &str) -> Result<(), &'static str> {
        let mut guard = self
            .launch_token_state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if !crate::auth::constant_time_eq(provided, &self.launch_token) {
            return Err("invalid launch token");
        }
        if guard.consumed {
            return Err("launch token already used");
        }
        if guard.ttl.is_zero() || guard.issued_at.elapsed() > guard.ttl {
            return Err("launch token expired");
        }
        guard.consumed = true;
        Ok(())
    }

    /// Stores a sanitized Explain Selection widget HTML document and returns its random widget id.
    pub fn store_explain_widget(&self, review_id: &str, html: String) -> String {
        let widget_id = generate_secret_hex();
        let mut guard = self
            .explain_widgets
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if guard.len() >= MAX_EXPLAIN_WIDGETS {
            guard.pop_front();
        }
        guard.push_back((review_id.to_string(), widget_id.clone(), html));
        widget_id
    }

    /// Retrieves a previously stored Explain Selection widget HTML document for `review_id`.
    pub fn get_explain_widget(&self, review_id: &str, widget_id: &str) -> Option<String> {
        let guard = self
            .explain_widgets
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard
            .iter()
            .rev()
            .find(|(rid, wid, _)| rid == review_id && wid == widget_id)
            .map(|(_, _, html)| html.clone())
    }

    /// Attaches commit subjects to the launched review.
    pub fn with_commit_subjects(self, commit_subjects: Vec<String>) -> Self {
        if let Some(review) = self.launch_review() {
            review.set_commit_subjects(commit_subjects);
        }
        self
    }

    /// Name of the session cookie, scoped to the bound port (cookies ignore ports).
    pub fn session_cookie_name(&self) -> String {
        auth::session_cookie_name(self.bound_port.load(Ordering::Relaxed))
    }

    /// Every provider a review uses goes through the one shared pool. Wrap each provider once.
    pub fn pooled(&self, provider: Arc<dyn AiProvider>) -> Arc<dyn AiProvider> {
        PooledProvider::wrap(provider, self.provider_pool.clone())
    }

    /// Resolves a CLI provider wired with the server's concurrency pool and persistent `agy` chat session pool.
    pub async fn resolve_provider(
        &self,
        choice: ProviderChoice,
        model: Option<&str>,
    ) -> Result<Arc<dyn AiProvider>, AiError> {
        self.resolve_provider_with_config(choice, model, &self.base_config)
            .await
    }

    /// Resolves a CLI provider using an explicit config (e.g., per-review `default_model`),
    /// wired with the concurrency pool and persistent `agy` chat session pool.
    pub async fn resolve_provider_with_config(
        &self,
        choice: ProviderChoice,
        model: Option<&str>,
        config: &Config,
    ) -> Result<Arc<dyn AiProvider>, AiError> {
        let provider = resolve_provider_with_session_pool(
            choice,
            model,
            config,
            Some(Arc::clone(&self.agy_chat_sessions)),
        )
        .await?;
        Ok(self.pooled(provider))
    }

    /// Persists the review's selection, then holds it in memory.
    /// Serialized per review id so concurrent opens, renames, and deletes cannot interleave.
    pub async fn open_review(&self, review: Review) -> Result<Arc<Review>, CoreError> {
        let id = review.id.clone();
        let lock = self.rebuild_lock(&id);
        let result = {
            let _guard = lock.lock().await;
            self.open_review_locked(review).await
        };
        self.release_rebuild_lock(&id, lock);
        result
    }

    /// Call only while holding `self.rebuild_lock(&review.id)`.
    async fn open_review_locked(&self, review: Review) -> Result<Arc<Review>, CoreError> {
        if let Some(saved_title) = self.store.load_review_title(&review.id)?
            && !saved_title.trim().is_empty()
        {
            review.set_title(saved_title);
        }
        review.persist_selection()?;
        // The same selection opened again refreshes the open review, so other tabs see a new revision.
        if let Some(existing) = self.reviews.get(&review.id) {
            existing.apply_options_from(&review).await;
            existing.replace_data((*review.data()).clone()).await;
            existing.settle_plan_offline().await;
            eprintln!("[hunkweave] reopened review: {}", existing.title());
            crate::routes::record_progress(&existing);
            return Ok(existing);
        }
        eprintln!("[hunkweave] opened review: {}", review.title());
        let review = self.reviews.insert(review);
        crate::routes::record_progress(&review);
        Ok(review)
    }

    /// Starts an analysis through the registry, so the review cannot be evicted while it runs.
    /// The returned task ends after the analysis, once idle reviews over the limit are dropped.
    pub fn start_analysis(
        &self,
        review: Arc<Review>,
        refresh: bool,
    ) -> Result<JoinHandle<()>, ReviewReplaced> {
        if !self.reviews.mark_running(&review) {
            return Err(ReviewReplaced);
        }
        // One forwarder per review: aborted runs publish no terminal event to end it on.
        if let Some(sink) = self.progress_sink()
            && !review.progress_forwarded.swap(true, Ordering::SeqCst)
        {
            forward_progress_lines(&review, move |line| sink(line));
        }
        review.set_prompt_overrides(self.prompt_overrides());
        let analysis = spawn_analysis(review, refresh);
        let reviews = self.reviews.clone();
        Ok(tokio::spawn(async move {
            let _ = analysis.await;
            reviews.trim();
        }))
    }

    pub fn set_launch_review(&self, id: &str) {
        *self
            .launch_review_id
            .write()
            .unwrap_or_else(|e| e.into_inner()) = Some(id.to_string());
    }

    pub fn launch_review(&self) -> Option<Arc<Review>> {
        let id = self
            .launch_review_id
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()?;
        self.reviews.get(&id)
    }

    /// The review from memory, or rebuilt from its saved selection. Never calls a provider.
    /// A PR review is rebuilt only when `reopen` is set, since that fetches from its host.
    pub async fn review_or_rebuild(
        &self,
        id: &str,
        reopen: bool,
    ) -> Result<Arc<Review>, ReviewLookupError> {
        if let Some(review) = self.reviews.get(id) {
            return Ok(review);
        }
        let selection = self.saved_selection(id)?;
        if !reopen && selection.repos.iter().any(|r| r.pr_url.is_some()) {
            return Err(ReviewLookupError::NotOpen);
        }

        let lock = self.rebuild_lock(id);
        let result = {
            let _guard = lock.lock().await;
            match self.reviews.get(id) {
                Some(review) => Ok(review),
                None => self.rebuild(id).await,
            }
        };
        self.release_rebuild_lock(id, lock);
        result
    }

    fn saved_selection(&self, id: &str) -> Result<ReviewSelection, ReviewLookupError> {
        let json = self
            .store
            .load_review_selection(id)?
            .ok_or(ReviewLookupError::NotFound)?;
        serde_json::from_str(&json).map_err(|err| {
            eprintln!("[hunkweave] saved selection of review {id} is unreadable: {err}");
            ReviewLookupError::NotFound
        })
    }

    fn rebuild_lock(&self, id: &str) -> Arc<Mutex<()>> {
        self.rebuild_locks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(id.to_string())
            .or_default()
            .clone()
    }

    /// Drops the id's lock once no other caller holds or waits on it.
    fn release_rebuild_lock(&self, id: &str, lock: Arc<Mutex<()>>) {
        let mut locks = self.rebuild_locks.lock().unwrap_or_else(|e| e.into_inner());
        // The map's copy and `lock` are the only ones left.
        if Arc::strong_count(&lock) == 2 {
            locks.remove(id);
        }
    }

    pub(crate) async fn rename_saved_review(
        &self,
        id: &str,
        title: &str,
    ) -> Result<bool, CoreError> {
        let lock = self.rebuild_lock(id);
        let result = {
            let _guard = lock.lock().await;
            match self.store.rename_recent_review(id, title) {
                Ok(renamed) => {
                    if renamed && let Some(review) = self.reviews.get(id) {
                        review.set_title(title);
                    }
                    Ok(renamed)
                }
                Err(err) => Err(err),
            }
        };
        self.release_rebuild_lock(id, lock);
        result
    }

    pub(crate) async fn delete_saved_review(&self, id: &str) -> Result<bool, CoreError> {
        let lock = self.rebuild_lock(id);
        let result = {
            let _guard = lock.lock().await;
            match self.store.delete_recent_review(id) {
                Ok(deleted) => {
                    if deleted {
                        self.reviews.close(id);
                    }
                    Ok(deleted)
                }
                Err(err) => Err(err),
            }
        };
        self.release_rebuild_lock(id, lock);
        result
    }

    /// Re-collects a saved review (fetching its PRs) and opens it. Call under the id's lock.
    async fn rebuild(&self, id: &str) -> Result<Arc<Review>, ReviewLookupError> {
        // Read again: a rebuild that held the lock before may have saved a fresh selection.
        let selection = self.saved_selection(id)?;
        let (selection, data) = self.recollect(selection).await?;

        let strategy = StrategyKind::from_str(&selection.strategy).unwrap_or_default();
        let provider = match (strategy, selection.provider.as_deref()) {
            (StrategyKind::None, _) | (_, None) => None,
            (_, Some(name)) => match ProviderChoice::from_str(name) {
                // Resolving only probes PATH; it sends nothing.
                Ok(choice) => {
                    match self
                        .resolve_provider(choice, selection.model.as_deref())
                        .await
                    {
                        Ok(p) => Some(p),
                        Err(err) => {
                            eprintln!(
                                "[hunkweave] review {id}: provider {name} unavailable: {err}"
                            );
                            None
                        }
                    }
                }
                Err(_) => None,
            },
        };
        let mut config = self.base_config.clone();
        if selection.model.is_some() {
            config.default_model = selection.model.clone();
        }
        if selection.effort.is_some() {
            config.default_effort = selection.effort.clone();
        }

        let title = self
            .store
            .load_review_title(id)?
            .unwrap_or_else(|| selection.title());
        let review = Review::new(
            id,
            title,
            selection,
            data,
            self.store.clone(),
            provider,
            strategy,
            config,
        );
        review.settle_plan_offline().await;
        // Saving again also updates last_opened_at for Recent reviews.
        Ok(self.open_review_locked(review).await?)
    }
}

/// Generates a random 256-bit (64-hex-char) secret token.
pub fn generate_secret_hex() -> String {
    let mut bytes = [0u8; 32];
    rand::rng().fill(&mut bytes);
    let mut hex = String::with_capacity(64);
    for b in bytes {
        let _ = write!(hex, "{b:02x}");
    }
    hex
}

/// Allows the advertised 8 MiB context payload plus JSON escaping overhead.
const CONTEXT_BODY_LIMIT: usize = 12 * 1024 * 1024;

/// Builds the full `axum::Router` with Host/CSRF protection, `/auth`, authenticated `/api/*`, and embedded SPA fallback.
pub fn build_router(state: Arc<AppState>) -> Router {
    let review_routes = Router::new()
        .route("/", axum::routing::delete(close_review))
        .route("/session", get(get_session))
        .route("/revision", get(get_revision))
        .route("/watch", get(watch_review))
        .route("/refresh", post(refresh_review))
        .route(
            "/fork/preview",
            post(crate::start::preview_context_fork)
                .layer(axum::extract::DefaultBodyLimit::max(CONTEXT_BODY_LIMIT)),
        )
        .route(
            "/fork",
            post(crate::start::start_context_fork)
                .layer(axum::extract::DefaultBodyLimit::max(CONTEXT_BODY_LIMIT)),
        )
        .route(
            "/verify-version/preview",
            post(crate::start::preview_verification_version),
        )
        .route(
            "/verify-version",
            post(crate::start::start_verification_version),
        )
        .route("/analysis/stream", get(stream_analysis))
        .route("/analysis/rerun", post(rerun_analysis))
        .route("/file-context", get(get_file_context))
        .route("/call-sites", get(get_call_sites))
        .route("/repo-map", get(get_review_repo_map))
        .route("/context-health", get(get_review_context_health))
        .route("/context-sync", post(sync_context_from_review))
        .route("/context/hydrate", post(hydrate_context))
        .route("/context/drift", get(get_review_doc_drift))
        .route("/index/sync", post(sync_review_index))
        .route("/blast-radius", get(get_blast_radius))
        .route("/walkthrough", post(generate_walkthrough))
        .route("/folding", post(get_file_folding))
        .route("/hunks/{content_hash}/status", put(set_hunk_status))
        .route("/chapters/{id}/reviewed", post(set_chapter_reviewed))
        .route("/reviewed/reset", post(reset_review_progress))
        .route("/notes", post(create_note))
        .route("/notes/resolve-all", post(resolve_all_notes))
        .route("/notes/{id}", patch(update_note).delete(delete_note))
        .route("/export/agent-prompt", post(export_agent_prompt))
        .route("/export/markdown", post(export_markdown))
        .route("/explain", post(explain_selection))
        .route("/explain/stream", post(explain_selection_stream))
        .route("/explain/chat/stream", post(explain_chat_stream))
        .route(
            "/explain/chat/session/{session_id}",
            axum::routing::delete(close_ask_chat_session),
        )
        .route("/explain/widget/{widget_id}", get(get_explain_widget))
        .route("/file-summary", post(summarize_file))
        .route("/file-summary/stream", post(file_summary_stream));

    let api_routes = Router::new()
        .route("/health", get(api_health))
        .route("/v1/health", get(api_health))
        .route("/cli/upgrade/check", post(check_cli_upgrade))
        .route("/cli/upgrade", post(run_cli_upgrade))
        .route(
            "/prompts",
            get(list_prompts).delete(reset_all_prompts),
        )
        .route(
            "/prompts/{id}",
            put(update_prompt).delete(reset_prompt),
        )
        .route(
            "/v1/prompts",
            get(list_prompts).delete(reset_all_prompts),
        )
        .route(
            "/v1/prompts/{id}",
            put(update_prompt).delete(reset_prompt),
        )
        .route("/reviews", get(list_reviews))
        .route("/providers/models", get(crate::start::list_provider_models))
        .route("/start/context", get(crate::start::start_context))
        .route("/start/repo-map", get(get_start_repo_map))
        .route("/start/context-health", get(get_start_context_health))
        .route("/start/context-drift", get(get_start_doc_drift))
        .route("/start/index/sync", post(sync_start_index))
        .route("/start/explore/preview", post(preview_explore))
        .route("/start/explore/locate", post(locate_explore_task))
        .route("/start/explore/start", post(start_explore))
        .route(
            "/start/draft",
            get(crate::start::get_context_draft)
                .put(crate::start::save_context_draft)
                .layer(axum::extract::DefaultBodyLimit::max(CONTEXT_BODY_LIMIT)),
        )
        .route(
            "/repos",
            get(crate::start::list_repos).post(crate::start::add_repo),
        )
        .route("/repos/forget", post(crate::start::forget_repo))
        .route("/repos/inspect", post(crate::start::inspect_repo))
        .route("/repos/commits", post(crate::start::list_repo_commits))
        .route("/repos/preview", post(crate::start::preview_repo))
        .route(
            "/start/preview",
            post(crate::start::preview_start)
                .layer(axum::extract::DefaultBodyLimit::max(CONTEXT_BODY_LIMIT)),
        )
        .route("/start/preview/file", post(crate::start::preview_file_diff))
        .route(
            "/start",
            post(crate::start::start_review)
                .layer(axum::extract::DefaultBodyLimit::max(CONTEXT_BODY_LIMIT)),
        )
        .route("/prs/lookup", post(crate::start::lookup_pr))
        .route("/prs/open", post(crate::start::list_open_prs))
        .route("/recent", get(crate::start::list_recent))
        .route(
            "/recent/{review_id}",
            patch(crate::start::rename_recent_review).delete(crate::start::delete_recent_review),
        )
        .route(
            "/groups",
            get(crate::start::list_groups).post(crate::start::create_group),
        )
        .route(
            "/groups/{id}",
            put(crate::start::update_group).delete(crate::start::delete_group),
        )
        .nest("/r/{review_id}", review_routes)
        .fallback(api_not_found)
        .layer(middleware::from_fn_with_state(
            state.clone(),
            require_api_auth,
        ));

    Router::new()
        .route("/auth", get(auth_handshake))
        .nest("/api", api_routes)
        .fallback(static_spa_handler)
        .layer(middleware::from_fn_with_state(
            state.clone(),
            host_and_csrf_middleware,
        ))
        .layer(middleware::from_fn(security_headers_middleware))
        .with_state(state)
}

/// Sets the baseline security headers on every response, including error responses.
pub async fn security_headers_middleware(req: Request, next: Next) -> Response {
    let mut resp = next.run(req).await;
    let headers = resp.headers_mut();
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers
        .entry(header::X_FRAME_OPTIONS)
        .or_insert_with(|| HeaderValue::from_static("DENY"));
    headers
        .entry(header::CONTENT_SECURITY_POLICY)
        .or_insert_with(|| HeaderValue::from_static(CONTENT_SECURITY_POLICY));
    resp
}

/// Binds strictly to `127.0.0.1:<port>` (never `0.0.0.0`) and spawns the `axum::serve` task.
pub async fn bind_and_serve(
    state: Arc<AppState>,
    port: u16,
) -> Result<(SocketAddr, JoinHandle<Result<(), std::io::Error>>), ServerError> {
    let bind_addr = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port));
    let listener = TcpListener::bind(bind_addr).await?;
    let local_addr = listener.local_addr()?;
    if !local_addr.ip().is_loopback() {
        return Err(ServerError::InvalidBind(format!(
            "bound address {} is not loopback",
            local_addr
        )));
    }

    state.bound_port.store(local_addr.port(), Ordering::Relaxed);
    let router = build_router(state);
    let handle = tokio::spawn(async move { axum::serve(listener, router).await });
    Ok((local_addr, handle))
}

/// Spawns background analysis on `review`, broadcasting `AnalysisProgress` events over `review.sse_tx`.
/// Any analysis still running is aborted first; a panic in the task is published as `Failed`.
pub fn spawn_analysis(review: Arc<Review>, refresh: bool) -> JoinHandle<()> {
    if review.abort_running_analysis() {
        // Invalidate the aborted run so its drop guard cannot clear `analysis_running`.
        review.analysis_generation.fetch_add(1, Ordering::SeqCst);
    }
    let expected_gen = review.analysis_generation.load(Ordering::SeqCst);
    review.analysis_running.store(true, Ordering::SeqCst);

    let worker = tokio::spawn({
        let review = review.clone();
        async move {
            let _ = run_analysis_once_for_generation(review, refresh, expected_gen).await;
        }
    });
    *review
        .analysis_task
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = Some(worker.abort_handle());

    tokio::spawn(async move {
        if let Err(err) = worker.await
            && err.is_panic()
        {
            let failed = AnalysisProgress::Failed("analysis task panicked".to_string());
            publish_if_current(&review, expected_gen, None, failed).await;
        }
    })
}

struct RunningFlagGuard {
    review: Arc<Review>,
    expected_gen: u64,
}

impl Drop for RunningFlagGuard {
    fn drop(&mut self) {
        if self.review.analysis_generation.load(Ordering::SeqCst) == self.expected_gen {
            self.review.analysis_running.store(false, Ordering::SeqCst);
        }
    }
}

/// Runs analysis (checking `analysis_cache` unless `refresh == true`), updates `current_plan` and `last_progress`,
/// and broadcasts `AnalysisProgress` updates over `review.sse_tx`.
pub async fn run_analysis_once(review: Arc<Review>, refresh: bool) -> Result<ReviewPlan, AiError> {
    let expected_gen = review.analysis_generation.load(Ordering::SeqCst);
    run_analysis_once_for_generation(review, refresh, expected_gen).await
}

pub(crate) async fn run_analysis_once_for_generation(
    review: Arc<Review>,
    refresh: bool,
    expected_gen: u64,
) -> Result<ReviewPlan, AiError> {
    // A deterministic `None` rerun is cheap and must not queue behind a slow AI run; the
    // generation guard on every publish keeps the superseded AI run from clobbering it.
    let _guard = if *review.strategy.read().await == StrategyKind::None {
        None
    } else {
        Some(review.analysis_lock.lock().await)
    };
    let _running_reset = RunningFlagGuard {
        review: review.clone(),
        expected_gen,
    };

    if review.analysis_generation.load(Ordering::SeqCst) != expected_gen {
        return Err(AiError::Analysis(
            "analysis superseded by newer rerun".into(),
        ));
    }
    review.analysis_running.store(true, Ordering::SeqCst);

    let snap = review.analysis_snapshot().await;
    let strategy = snap.strategy;
    let provider_opt = review.provider.read().await.clone();

    if !refresh && let Some((plan, metrics)) = review.cached_plan(&snap) {
        if review.analysis_generation.load(Ordering::SeqCst) != expected_gen {
            return Err(AiError::Analysis(
                "analysis superseded by newer rerun".into(),
            ));
        }
        let progress = AnalysisProgress::Complete {
            plan: plan.clone(),
            report: VerificationReport::default(),
            metrics,
        };
        publish_if_current(&review, expected_gen, Some(plan.clone()), progress).await;
        return Ok(plan);
    }

    if strategy == StrategyKind::None {
        if review.analysis_generation.load(Ordering::SeqCst) != expected_gen {
            return Err(AiError::Analysis(
                "analysis superseded by newer rerun".into(),
            ));
        }
        let (plan, report, metrics) = review.offline_plan(&snap);
        let progress = AnalysisProgress::Complete {
            plan: plan.clone(),
            report,
            metrics,
        };
        publish_if_current(&review, expected_gen, Some(plan.clone()), progress).await;
        return Ok(plan);
    }

    let Some(provider) = provider_opt else {
        let msg = "no AI provider configured for analysis".to_string();
        let failed = AnalysisProgress::Failed(msg.clone());
        publish_if_current(&review, expected_gen, None, failed).await;
        return Err(AiError::ProviderNotFound(msg));
    };

    let input = snap.input();
    let (mpsc_tx, mut mpsc_rx) = mpsc::channel::<AnalysisProgress>(64);
    let forward_review = review.clone();
    let cache_key_for_forward = snap.cache_key.clone();
    let provider_name_for_forward = provider.name().to_string();
    let model_for_forward = snap.model.clone().unwrap_or_default();

    let forward_handle = tokio::spawn(async move {
        while let Some(ev) = mpsc_rx.recv().await {
            if forward_review.analysis_generation.load(Ordering::SeqCst) != expected_gen {
                continue;
            }
            if let AnalysisProgress::Complete { plan, metrics, .. } = &ev {
                // Persist and update `current_plan` BEFORE publishing `Complete` on `sse_tx`
                // so clients reacting to `Complete` never hit 409 Conflict or stale data.
                let metrics_json = serde_json::to_string(metrics).ok();
                let _ = forward_review.store.put_cached_analysis(
                    &cache_key_for_forward,
                    strategy.as_str(),
                    &provider_name_for_forward,
                    &model_for_forward,
                    plan,
                    metrics_json.as_deref(),
                );
            }
            let plan_for_state = match &ev {
                AnalysisProgress::Complete { plan, .. } => Some(plan.clone()),
                _ => None,
            };
            publish_if_current(&forward_review, expected_gen, plan_for_state, ev).await;
        }
    });

    // A panic becomes an error so the forwarder drains first and `Failed` is published last.
    let overrides = review.prompt_overrides();
    let analysis = AssertUnwindSafe(hunkweave_ai::scope_prompt_overrides(overrides, async {
        match strategy {
            StrategyKind::DigestAi => {
                DigestAiAnalyzer
                    .analyze(&input, provider.as_ref(), mpsc_tx)
                    .await
            }
            StrategyKind::AstHybrid => {
                AstHybridAnalyzer
                    .analyze(&input, provider.as_ref(), mpsc_tx)
                    .await
            }
            StrategyKind::None => unreachable!(),
        }
    }));
    let result = analysis
        .catch_unwind()
        .await
        .unwrap_or_else(|_| Err(AiError::Analysis("analysis task panicked".into())));

    let _ = forward_handle.await;

    match result {
        Ok((plan, _report, _metrics)) => Ok(plan),
        Err(err) => {
            let needs_failed_emit = !matches!(
                &*review.last_progress.read().await,
                Some(AnalysisProgress::Failed(_))
            );
            if needs_failed_emit {
                let failed = AnalysisProgress::Failed(err.to_string());
                publish_if_current(&review, expected_gen, None, failed).await;
            }
            Err(err)
        }
    }
}

/// Hands each progress line of `review`'s analyses to `sink`, prefixed with its title,
/// until the review is closed or dropped.
pub fn forward_progress_lines<F>(review: &Review, sink: F) -> JoinHandle<()>
where
    F: Fn(String) + Send + 'static,
{
    let mut rx = review.sse_tx.subscribe();
    let mut closed = review.closed_signal();
    let title = review.title();
    tokio::spawn(async move {
        loop {
            // Biased so lines already published are printed before the close is seen.
            let ev = tokio::select! {
                biased;
                ev = rx.recv() => ev,
                _ = closed.wait_for(|c| *c) => break,
            };
            match ev {
                Ok(ev) => {
                    if let Some(entry) = format_progress_entry(&ev) {
                        sink(format!("[{title}] {entry}"));
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    })
}

/// Formats an `AnalysisProgress` event as a concise human-readable activity log line.
pub fn format_progress_entry(ev: &AnalysisProgress) -> Option<String> {
    match ev {
        AnalysisProgress::Stage(msg) => Some(msg.clone()),
        AnalysisProgress::BatchStarted { index, total } => {
            Some(format!("Analyzing batch {index}/{total}…"))
        }
        AnalysisProgress::BatchDone { index, total } => {
            Some(format!("Completed batch {index}/{total}"))
        }
        AnalysisProgress::Synthesizing => Some("Synthesizing chapters…".to_string()),
        AnalysisProgress::Verifying => Some("Verifying 100% hunk coverage…".to_string()),
        AnalysisProgress::Usage { .. } => None,
        AnalysisProgress::Log(msg) => Some(msg.clone()),
        AnalysisProgress::Complete { metrics, .. } => Some(format!(
            "Analysis complete (provider={}, strategy={}, {:.1}s, tokens={}/{})",
            metrics.provider,
            metrics.strategy,
            metrics.wall_ms as f64 / 1000.0,
            metrics.total_input_tokens,
            metrics.total_output_tokens
        )),
        AnalysisProgress::Failed(err) => Some(format!("Analysis failed: {err}")),
    }
}

/// Publishes `progress` (and optionally the finished `plan`) only while `expected_gen` is still
/// current. The generation is re-checked while holding both write locks, so a superseded run can
/// never overwrite state published by a newer rerun.
async fn publish_if_current(
    review: &Review,
    expected_gen: u64,
    plan: Option<ReviewPlan>,
    progress: AnalysisProgress,
) -> bool {
    let mut current_plan = review.current_plan.write().await;
    let mut last_progress = review.last_progress.write().await;
    let mut progress_log = review.progress_log.write().await;
    let mut progress_events = review.progress_events.write().await;
    if review.analysis_generation.load(Ordering::SeqCst) != expected_gen {
        return false;
    }
    if let Some(plan) = plan {
        *current_plan = Some(plan);
    }
    if let Some(entry) = format_progress_entry(&progress)
        && progress_log.last().map(String::as_str) != Some(entry.as_str())
    {
        progress_log.push(entry);
        if progress_log.len() > 100 {
            let excess = progress_log.len() - 100;
            progress_log.drain(..excess);
        }
    }
    if !matches!(
        progress,
        AnalysisProgress::Complete { .. } | AnalysisProgress::Failed(_)
    ) {
        progress_events.push(progress.clone());
        if progress_events.len() > 200 {
            let excess = progress_events.len() - 200;
            progress_events.drain(..excess);
        }
    }
    *last_progress = Some(progress.clone());
    let _ = review.sse_tx.send(progress);
    true
}

pub(crate) fn compute_analysis_cache_key(
    ledger: &HunkLedger,
    strategy: &str,
    provider_name: &str,
    model_name: &str,
    spec_texts: &[(String, String)],
    commit_subjects: &[String],
    prompt_overrides: &std::collections::BTreeMap<String, String>,
) -> String {
    let mut hasher = blake3::Hasher::new();
    let fp = ledger.ledger_fingerprint();
    hash_key_part(&mut hasher, &fp);
    hash_key_part(&mut hasher, strategy);
    hash_key_part(&mut hasher, provider_name);
    hash_key_part(&mut hasher, model_name);
    hasher.update(&(spec_texts.len() as u64).to_le_bytes());
    for (name, body) in spec_texts {
        hash_key_part(&mut hasher, name);
        hash_key_part(&mut hasher, body);
    }
    hasher.update(&(commit_subjects.len() as u64).to_le_bytes());
    for subject in commit_subjects {
        hash_key_part(&mut hasher, subject);
    }
    hunkweave_ai::prompts::hash_prompt_overrides(
        &mut hasher,
        prompt_overrides,
        &[
            hunkweave_ai::prompts::PROMPT_DIGEST_SINGLE_PASS,
            hunkweave_ai::prompts::PROMPT_DIGEST_MAP_BATCH,
            hunkweave_ai::prompts::PROMPT_DIGEST_REDUCE,
            hunkweave_ai::prompts::PROMPT_AST_HYBRID,
        ],
    );
    hasher.finalize().to_hex().to_string()
}

fn hash_key_part(hasher: &mut blake3::Hasher, part: &str) {
    hasher.update(&(part.len() as u64).to_le_bytes());
    hasher.update(part.as_bytes());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn analysis_cache_key_changes_when_analysis_prompt_is_overridden() {
        let ledger = HunkLedger::default();
        let default_key = compute_analysis_cache_key(
            &ledger,
            "digest-ai",
            "claude",
            "sonnet",
            &[],
            &[],
            &std::collections::BTreeMap::new(),
        );
        let overridden = std::collections::BTreeMap::from([(
            hunkweave_ai::prompts::PROMPT_DIGEST_SINGLE_PASS.to_string(),
            "Group strictly by security boundary.".to_string(),
        )]);
        let override_key = compute_analysis_cache_key(
            &ledger,
            "digest-ai",
            "claude",
            "sonnet",
            &[],
            &[],
            &overridden,
        );
        assert_ne!(default_key, override_key);
    }
}
