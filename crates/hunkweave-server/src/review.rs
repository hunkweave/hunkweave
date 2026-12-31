//! One review: its diff, plan and analysis state. Several live side by side in a registry.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use hunkweave_ai::analyzer::{
    AnalysisInput, AnalysisMetrics, AnalysisProgress, StrategyKind, deterministic_none_plan,
};
use hunkweave_ai::provider::AiProvider;
use hunkweave_core::config::Config;
use hunkweave_core::ledger::build_ai_input_digests;
use hunkweave_core::store::StateStore;
use hunkweave_core::types::{CoreError, ReviewPlan};
use hunkweave_core::verifier::VerificationReport;
use tokio::sync::{Mutex, RwLock, broadcast, watch};
use tokio::task::AbortHandle;

use crate::collect::ReviewData;
use crate::compute_analysis_cache_key;
use crate::selection::ReviewSelection;

pub const MAX_OPEN_REVIEWS: usize = 5;
const SSE_CHANNEL_CAPACITY: usize = 128;

/// Process-wide, so a review rebuilt under the same id never reuses a revision a tab still holds.
static REVISION_CLOCK: AtomicU64 = AtomicU64::new(0);

fn next_revision() -> u64 {
    REVISION_CLOCK.fetch_add(1, Ordering::SeqCst) + 1
}

pub struct Review {
    pub id: String,
    title: std::sync::RwLock<String>,
    pub selection: std::sync::RwLock<ReviewSelection>,
    data: std::sync::RwLock<Arc<ReviewData>>,
    collected_wt_fingerprint: std::sync::RwLock<Option<String>>,
    /// Bumped whenever the diff is re-collected; clients reload when it changes.
    pub revision: AtomicU64,
    pub(crate) last_used: AtomicU64,
    pub current_plan: RwLock<Option<ReviewPlan>>,
    pub last_progress: RwLock<Option<AnalysisProgress>>,
    pub progress_log: RwLock<Vec<String>>,
    pub progress_events: RwLock<Vec<AnalysisProgress>>,
    pub store: Arc<StateStore>,
    pub provider: RwLock<Option<Arc<dyn AiProvider>>>,
    pub strategy: RwLock<StrategyKind>,
    pub active_provider_name: RwLock<String>,
    pub active_model_name: RwLock<Option<String>>,
    pub active_effort: RwLock<Option<String>>,
    pub base_config: Config,
    /// Active built-in prompt overrides synced from `AppState`.
    pub prompt_overrides: std::sync::RwLock<std::collections::BTreeMap<String, String>>,
    pub editor_uri_template: String,
    pub sse_tx: broadcast::Sender<AnalysisProgress>,
    pub analysis_running: AtomicBool,
    pub analysis_generation: AtomicU64,
    pub analysis_lock: Mutex<()>,
    pub analysis_task: std::sync::Mutex<Option<AbortHandle>>,
    /// A progress forwarder to the terminal is already attached.
    pub(crate) progress_forwarded: AtomicBool,
    /// Set once the review leaves the registry; open analysis streams end on it.
    closed: watch::Sender<bool>,
}

impl Review {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        id: impl Into<String>,
        title: impl Into<String>,
        selection: ReviewSelection,
        data: ReviewData,
        store: Arc<StateStore>,
        provider: Option<Arc<dyn AiProvider>>,
        strategy: StrategyKind,
        base_config: Config,
    ) -> Self {
        let (sse_tx, _) = broadcast::channel(SSE_CHANNEL_CAPACITY);
        let active_provider_name = provider
            .as_ref()
            .map(|p| p.name().to_string())
            .unwrap_or_else(|| "none".to_string());
        let wt_fingerprint = data.wt_fingerprint.clone();
        Self {
            id: id.into(),
            title: std::sync::RwLock::new(title.into()),
            selection: std::sync::RwLock::new(selection),
            data: std::sync::RwLock::new(Arc::new(data)),
            collected_wt_fingerprint: std::sync::RwLock::new(wt_fingerprint),
            revision: AtomicU64::new(next_revision()),
            last_used: AtomicU64::new(0),
            current_plan: RwLock::new(None),
            last_progress: RwLock::new(None),
            progress_log: RwLock::new(Vec::new()),
            progress_events: RwLock::new(Vec::new()),
            store,
            provider: RwLock::new(provider),
            strategy: RwLock::new(strategy),
            active_provider_name: RwLock::new(active_provider_name),
            active_model_name: RwLock::new(base_config.default_model.clone()),
            active_effort: RwLock::new(base_config.default_effort.clone()),
            editor_uri_template: base_config.editor_uri_template.clone(),
            prompt_overrides: std::sync::RwLock::new(base_config.prompts.clone()),
            base_config,
            sse_tx,
            analysis_running: AtomicBool::new(false),
            analysis_generation: AtomicU64::new(0),
            analysis_lock: Mutex::new(()),
            analysis_task: std::sync::Mutex::new(None),
            progress_forwarded: AtomicBool::new(false),
            closed: watch::Sender::new(false),
        }
    }

    pub fn closed_signal(&self) -> watch::Receiver<bool> {
        self.closed.subscribe()
    }

    /// Cancels the analysis and ends open streams; used when the review leaves the registry for good.
    fn shut_down(&self) {
        self.analysis_generation.fetch_add(1, Ordering::SeqCst);
        self.abort_running_analysis();
        self.closed.send_replace(true);
    }

    pub fn selection(&self) -> ReviewSelection {
        self.selection
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn title(&self) -> String {
        self.title.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn prompt_overrides(&self) -> std::collections::BTreeMap<String, String> {
        self.prompt_overrides
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn set_prompt_overrides(&self, overrides: std::collections::BTreeMap<String, String>) {
        *self
            .prompt_overrides
            .write()
            .unwrap_or_else(|e| e.into_inner()) = overrides;
    }

    pub fn set_title(&self, title: impl Into<String>) {
        *self.title.write().unwrap_or_else(|e| e.into_inner()) = title.into();
    }

    pub fn collected_wt_fingerprint(&self) -> Option<String> {
        self.collected_wt_fingerprint
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn set_selection(&self, selection: ReviewSelection) {
        *self.selection.write().unwrap_or_else(|e| e.into_inner()) = selection;
    }

    /// Saves the selection so the review can be rebuilt from its id; also bumps last_opened_at.
    pub fn persist_selection(&self) -> Result<(), CoreError> {
        let json = serde_json::to_string(&self.selection())
            .map_err(|err| CoreError::Storage(format!("cannot serialize selection: {err}")))?;
        self.store
            .save_review_selection(&self.id, &self.title(), &json)
    }

    /// Takes over another review's selection, strategy, provider and model (same id, reopened).
    pub async fn apply_options_from(&self, other: &Review) {
        self.set_selection(other.selection());
        *self.strategy.write().await = *other.strategy.read().await;
        *self.provider.write().await = other.provider.read().await.clone();
        *self.active_provider_name.write().await = other.active_provider_name.read().await.clone();
        *self.active_model_name.write().await = other.active_model_name.read().await.clone();
        *self.active_effort.write().await = other.active_effort.read().await.clone();
    }

    /// A consistent snapshot of the diff; cheap to clone.
    pub fn data(&self) -> Arc<ReviewData> {
        self.data.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn abort_running_analysis(&self) -> bool {
        let previous = self
            .analysis_task
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        match previous {
            Some(handle) if !handle.is_finished() => {
                handle.abort();
                true
            }
            _ => false,
        }
    }

    pub fn build_analysis_input(&self) -> AnalysisInput {
        analysis_input_from(&self.data())
    }

    /// Sets prompt context without counting as a new revision (used right after construction).
    pub fn set_commit_subjects(&self, subjects: Vec<String>) {
        let mut guard = self.data.write().unwrap_or_else(|e| e.into_inner());
        let mut next = (**guard).clone();
        next.commit_subjects = subjects;
        *guard = Arc::new(next);
    }

    /// Swaps in a freshly collected diff. Any running analysis is cancelled and can no longer publish.
    pub async fn replace_data(&self, data: ReviewData) -> u64 {
        let next_fp = data.wt_fingerprint.clone();
        // Swap before bumping: whoever sees the new generation also sees the new diff.
        *self.data.write().unwrap_or_else(|e| e.into_inner()) = Arc::new(data);
        *self
            .collected_wt_fingerprint
            .write()
            .unwrap_or_else(|e| e.into_inner()) = next_fp;
        self.analysis_generation.fetch_add(1, Ordering::SeqCst);
        self.abort_running_analysis();
        self.analysis_running.store(false, Ordering::SeqCst);
        let mut plan = self.current_plan.write().await;
        let mut progress = self.last_progress.write().await;
        let mut log = self.progress_log.write().await;
        let mut events = self.progress_events.write().await;
        *plan = None;
        *progress = None;
        log.clear();
        events.clear();
        let revision = next_revision();
        self.revision.store(revision, Ordering::SeqCst);
        revision
    }

    pub async fn analysis_state(&self) -> &'static str {
        if self.analysis_running.load(Ordering::SeqCst) {
            return "running";
        }
        if matches!(
            &*self.last_progress.read().await,
            Some(AnalysisProgress::Failed(_))
        ) {
            return "failed";
        }
        if self.current_plan.read().await.is_some() {
            "complete"
        } else {
            "idle"
        }
    }

    /// The `analysis_cache` key for the current diff, strategy, provider and model.
    pub async fn analysis_cache_key(&self) -> String {
        self.analysis_snapshot().await.cache_key
    }

    /// One diff snapshot with the settings, so the cache key always matches the analysed diff.
    pub(crate) async fn analysis_snapshot(&self) -> AnalysisSnapshot {
        let data = self.data();
        let strategy = *self.strategy.read().await;
        let provider_name = self.active_provider_name.read().await.clone();
        let model = self.active_model_name.read().await.clone();
        let overrides = self.prompt_overrides();
        let cache_key = cache_key_for(&data, strategy, &provider_name, model.as_deref(), &overrides);
        AnalysisSnapshot {
            data,
            strategy,
            provider_name,
            model,
            cache_key,
        }
    }

    /// The cached plan for the snapshot, if any.
    pub(crate) fn cached_plan(
        &self,
        snap: &AnalysisSnapshot,
    ) -> Option<(ReviewPlan, AnalysisMetrics)> {
        let (plan, metrics_json) = self.store.get_cached_analysis(&snap.cache_key).ok()??;
        let metrics = metrics_json
            .as_deref()
            .and_then(|raw| serde_json::from_str::<AnalysisMetrics>(raw).ok())
            .unwrap_or_else(|| AnalysisMetrics {
                strategy: snap.strategy.to_string(),
                provider: snap.provider_name.clone(),
                ..AnalysisMetrics::default()
            });
        Some((plan, metrics))
    }

    /// Offline grouping for the snapshot, written to the cache.
    pub(crate) fn offline_plan(
        &self,
        snap: &AnalysisSnapshot,
    ) -> (ReviewPlan, VerificationReport, AnalysisMetrics) {
        let (plan, report, metrics) = deterministic_none_plan(&snap.input());
        let metrics_json = serde_json::to_string(&metrics).ok();
        let _ = self.store.put_cached_analysis(
            &snap.cache_key,
            snap.strategy.as_str(),
            &snap.provider_name,
            snap.model.as_deref().unwrap_or(""),
            &plan,
            metrics_json.as_deref(),
        );
        (plan, report, metrics)
    }

    /// Gives the review a plan without any provider call: the cached one, or offline grouping.
    pub async fn settle_plan_offline(&self) {
        let generation = self.analysis_generation.load(Ordering::SeqCst);
        let snap = self.analysis_snapshot().await;

        let settled = if let Some((plan, metrics)) = self.cached_plan(&snap) {
            Some((plan, VerificationReport::default(), metrics))
        } else if snap.strategy == StrategyKind::None {
            Some(self.offline_plan(&snap))
        } else {
            None
        };

        if let Some((plan, report, metrics)) = settled {
            let mut current_plan = self.current_plan.write().await;
            let mut last_progress = self.last_progress.write().await;
            // replace_data bumps the generation; a plan for the old diff must not land.
            if self.analysis_generation.load(Ordering::SeqCst) != generation {
                return;
            }
            *current_plan = Some(plan.clone());
            *last_progress = Some(AnalysisProgress::Complete {
                plan,
                report,
                metrics,
            });
        }
    }
}

impl Drop for Review {
    fn drop(&mut self) {
        self.abort_running_analysis();
    }
}

pub(crate) struct AnalysisSnapshot {
    pub data: Arc<ReviewData>,
    pub strategy: StrategyKind,
    pub provider_name: String,
    pub model: Option<String>,
    pub cache_key: String,
}

impl AnalysisSnapshot {
    pub fn input(&self) -> AnalysisInput {
        analysis_input_from(&self.data)
    }
}

fn analysis_input_from(data: &ReviewData) -> AnalysisInput {
    AnalysisInput {
        digests: build_ai_input_digests(&data.ledger),
        ledger: data.ledger.clone(),
        commit_subjects: data.commit_subjects.clone(),
        spec_texts: data.spec_texts.clone(),
        repos: data.repos.clone(),
    }
}

fn cache_key_for(
    data: &ReviewData,
    strategy: StrategyKind,
    provider_name: &str,
    model: Option<&str>,
    prompt_overrides: &std::collections::BTreeMap<String, String>,
) -> String {
    compute_analysis_cache_key(
        &data.ledger,
        strategy.as_str(),
        provider_name,
        model.unwrap_or(""),
        &data.spec_texts,
        &data.commit_subjects,
        prompt_overrides,
    )
}

/// The reviews held in memory, most recently used kept. Clones share the same reviews.
#[derive(Clone)]
pub struct ReviewRegistry {
    reviews: Arc<std::sync::Mutex<Vec<Arc<Review>>>>,
    clock: Arc<AtomicU64>,
    limit: usize,
}

impl ReviewRegistry {
    pub fn new(limit: usize) -> Self {
        Self {
            reviews: Arc::new(std::sync::Mutex::new(Vec::new())),
            clock: Arc::new(AtomicU64::new(1)),
            limit: limit.max(1),
        }
    }

    fn touch(&self, review: &Review) {
        review
            .last_used
            .store(self.clock.fetch_add(1, Ordering::SeqCst), Ordering::SeqCst);
    }

    pub fn get(&self, id: &str) -> Option<Arc<Review>> {
        let reviews = self.reviews.lock().unwrap_or_else(|e| e.into_inner());
        let found = reviews.iter().find(|r| r.id == id).cloned();
        if let Some(review) = &found {
            self.touch(review);
        }
        found
    }

    pub fn insert(&self, review: Review) -> Arc<Review> {
        let review = Arc::new(review);
        self.touch(&review);
        let mut reviews = self.reviews.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(pos) = reviews.iter().position(|r| r.id == review.id) {
            reviews.remove(pos).shut_down();
        }
        reviews.push(review.clone());
        self.evict_over_limit(&mut reviews, &review.id);
        review
    }

    /// Marks `review` running under the registry lock, so eviction cannot pick it in between.
    /// Returns false when another review now holds its id or the review was closed.
    pub fn mark_running(&self, review: &Arc<Review>) -> bool {
        let mut reviews = self.reviews.lock().unwrap_or_else(|e| e.into_inner());
        // Checked under the lock `close` holds: a rerun that raced the close must not reopen it.
        if *review.closed_signal().borrow() {
            return false;
        }
        match reviews.iter().find(|r| r.id == review.id) {
            Some(held) if Arc::ptr_eq(held, review) => {}
            Some(_) => return false,
            // Evicted after it was looked up; the analysis being started keeps it.
            None => reviews.push(review.clone()),
        }
        review.analysis_running.store(true, Ordering::SeqCst);
        self.touch(review);
        self.evict_over_limit(&mut reviews, &review.id);
        true
    }

    /// Drops idle reviews beyond the limit, e.g. once the analyses that kept them have finished.
    pub fn trim(&self) {
        let mut reviews = self.reviews.lock().unwrap_or_else(|e| e.into_inner());
        self.evict_over_limit(&mut reviews, "");
    }

    fn evict_over_limit(&self, reviews: &mut Vec<Arc<Review>>, keep_id: &str) {
        // Evicted idle reviews are dropped rather than `shut_down()` so an in-flight lookup can
        // still re-attach via `mark_running`; dropping the last `Arc<Review>` closes `sse_tx` and
        // ends passive subscribers, and `Review::drop` aborts any lingering analysis handle.
        while reviews.len() > self.limit {
            let victim = reviews
                .iter()
                .enumerate()
                .filter(|(_, r)| r.id != keep_id && !r.analysis_running.load(Ordering::SeqCst))
                .min_by_key(|(_, r)| r.last_used.load(Ordering::SeqCst))
                .map(|(idx, _)| idx);
            match victim {
                Some(idx) => {
                    reviews.remove(idx);
                }
                // Everything else is mid-analysis; stay over the limit rather than cancel work.
                None => break,
            }
        }
    }

    pub fn close(&self, id: &str) -> bool {
        let mut reviews = self.reviews.lock().unwrap_or_else(|e| e.into_inner());
        match reviews.iter().position(|r| r.id == id) {
            Some(pos) => {
                reviews.remove(pos).shut_down();
                true
            }
            None => false,
        }
    }

    pub fn list(&self) -> Vec<Arc<Review>> {
        self.reviews
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn len(&self) -> usize {
        self.reviews.lock().unwrap_or_else(|e| e.into_inner()).len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}
