use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use async_trait::async_trait;
use hunkweave_ai::analyzer::{AnalysisProgress, StrategyKind, deterministic_none_plan};
use hunkweave_ai::provider::{AiError, AiJsonResponse, AiProvider, AiTextResponse, ProviderKind};
use hunkweave_core::config::Config;
use hunkweave_core::store::StateStore;
use hunkweave_core::types::HunkLedger;
use hunkweave_server::collect::ReviewData;
use hunkweave_server::review::{Review, ReviewRegistry};
use hunkweave_server::selection::ReviewSelection;
use serde_json::Value;

struct PanickingProvider;

#[async_trait]
impl AiProvider for PanickingProvider {
    fn name(&self) -> &str {
        "panicking"
    }

    fn kind(&self) -> ProviderKind {
        ProviderKind::CliPassthrough
    }

    async fn health_check(&self) -> Result<(), AiError> {
        panic!("provider must not be called")
    }

    async fn complete_json(
        &self,
        _system: &str,
        _user: &str,
        _json_schema: &Value,
    ) -> Result<AiJsonResponse, AiError> {
        panic!("provider must not be called")
    }

    async fn complete_text(&self, _system: &str, _user: &str) -> Result<AiTextResponse, AiError> {
        panic!("provider must not be called")
    }
}

fn empty_data() -> ReviewData {
    ReviewData {
        ledger: HunkLedger::default(),
        repos: Vec::new(),
        spec_texts: Vec::new(),
        commit_subjects: Vec::new(),
        wt_fingerprint: None,
    }
}

fn memory_store() -> Arc<StateStore> {
    Arc::new(StateStore::open(Path::new(":memory:")).expect("open store"))
}

fn review_with(
    id: &str,
    store: Arc<StateStore>,
    provider: Option<Arc<dyn AiProvider>>,
    strategy: StrategyKind,
) -> Review {
    Review::new(
        id,
        format!("title {id}"),
        ReviewSelection::default(),
        empty_data(),
        store,
        provider,
        strategy,
        Config::default(),
    )
}

fn review(id: &str) -> Review {
    review_with(id, memory_store(), None, StrategyKind::DigestAi)
}

fn ids(registry: &ReviewRegistry) -> Vec<String> {
    let mut ids: Vec<String> = registry.list().iter().map(|r| r.id.clone()).collect();
    ids.sort();
    ids
}

#[test]
fn evicts_least_recently_used_but_never_a_running_review() {
    let registry = ReviewRegistry::new(2);
    registry.insert(review("a"));
    registry.insert(review("b"));
    assert!(registry.get("a").is_some());
    registry.insert(review("c"));
    assert_eq!(ids(&registry), vec!["a", "c"]);

    registry
        .get("a")
        .expect("a present")
        .analysis_running
        .store(true, Ordering::SeqCst);
    assert!(registry.get("c").is_some());
    registry.insert(review("d"));
    assert_eq!(ids(&registry), vec!["a", "d"]);
}

#[test]
fn registry_exceeds_limit_when_every_review_is_running() {
    let registry = ReviewRegistry::new(1);
    let a = registry.insert(review("a"));
    a.analysis_running.store(true, Ordering::SeqCst);
    let b = review("b");
    b.analysis_running.store(true, Ordering::SeqCst);
    registry.insert(b);
    assert_eq!(ids(&registry), vec!["a", "b"]);
}

#[tokio::test]
async fn close_removes_the_review_and_aborts_its_analysis() {
    let registry = ReviewRegistry::new(5);
    let a = registry.insert(review("a"));
    let task = tokio::spawn(async {
        tokio::time::sleep(Duration::from_secs(60)).await;
    });
    *a.analysis_task.lock().expect("lock") = Some(task.abort_handle());
    let generation = a.analysis_generation.load(Ordering::SeqCst);

    assert!(registry.close("a"));
    let joined = tokio::time::timeout(Duration::from_secs(5), task)
        .await
        .expect("task ends promptly");
    assert!(joined.expect_err("task was cancelled").is_cancelled());
    assert!(a.analysis_generation.load(Ordering::SeqCst) > generation);
    assert!(registry.get("a").is_none());
    assert!(!registry.close("a"));
}

#[test]
fn insert_with_an_existing_id_replaces_it() {
    let registry = ReviewRegistry::new(5);
    let first = registry.insert(review_with(
        "a",
        memory_store(),
        None,
        StrategyKind::DigestAi,
    ));
    let second = registry.insert(review_with("a", memory_store(), None, StrategyKind::None));
    let list = registry.list();
    assert_eq!(list.len(), 1);
    assert!(Arc::ptr_eq(&list[0], &second));
    assert!(Arc::ptr_eq(&registry.get("a").expect("a present"), &second));
    // The replaced review's in-flight analysis can no longer publish.
    assert_eq!(first.analysis_generation.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn replace_data_bumps_revision_and_clears_plan_and_progress() {
    let review = review("a");
    let (plan, _, _) = deterministic_none_plan(&review.build_analysis_input());
    *review.current_plan.write().await = Some(plan);
    *review.last_progress.write().await = Some(AnalysisProgress::Synthesizing);
    review.progress_log.write().await.push("line".to_string());
    let generation = review.analysis_generation.load(Ordering::SeqCst);
    let before = review.revision.load(Ordering::SeqCst);

    let mut next = empty_data();
    next.commit_subjects = vec!["fix: new commit".to_string()];
    let revision = review.replace_data(next).await;

    assert!(revision > before);
    assert_eq!(review.revision.load(Ordering::SeqCst), revision);
    assert!(review.current_plan.read().await.is_none());
    assert!(review.last_progress.read().await.is_none());
    assert!(review.progress_log.read().await.is_empty());
    assert!(review.analysis_generation.load(Ordering::SeqCst) > generation);
    assert_eq!(review.data().commit_subjects, vec!["fix: new commit"]);
}

#[tokio::test]
async fn analysis_state_reports_idle_running_complete_failed() {
    let review = review("a");
    assert_eq!(review.analysis_state().await, "idle");

    let (plan, _, _) = deterministic_none_plan(&review.build_analysis_input());
    *review.current_plan.write().await = Some(plan);
    assert_eq!(review.analysis_state().await, "complete");

    *review.last_progress.write().await = Some(AnalysisProgress::Failed("boom".to_string()));
    assert_eq!(review.analysis_state().await, "failed");

    review.analysis_running.store(true, Ordering::SeqCst);
    assert_eq!(review.analysis_state().await, "running");
}

#[tokio::test]
async fn settle_plan_offline_uses_cache_or_offline_grouping_and_never_a_provider() {
    let offline = review_with("none", memory_store(), None, StrategyKind::None);
    offline.settle_plan_offline().await;
    assert!(offline.current_plan.read().await.is_some());
    assert_eq!(offline.analysis_state().await, "complete");

    let panicking: Arc<dyn AiProvider> = Arc::new(PanickingProvider);
    let uncached = review_with(
        "ai",
        memory_store(),
        Some(Arc::clone(&panicking)),
        StrategyKind::DigestAi,
    );
    uncached.settle_plan_offline().await;
    assert!(uncached.current_plan.read().await.is_none());
    assert_eq!(uncached.analysis_state().await, "idle");

    let store = memory_store();
    let cached = review_with(
        "cached",
        Arc::clone(&store),
        Some(panicking),
        StrategyKind::DigestAi,
    );
    let (mut plan, _, _) = deterministic_none_plan(&cached.build_analysis_input());
    plan.overview = "from the cache".to_string();
    store
        .put_cached_analysis(
            &cached.analysis_cache_key().await,
            "digest-ai",
            "panicking",
            "",
            &plan,
            None,
        )
        .expect("seed cache");
    cached.settle_plan_offline().await;
    assert_eq!(*cached.current_plan.read().await, Some(plan));
    assert_eq!(cached.analysis_state().await, "complete");
}

#[tokio::test]
async fn settle_plan_offline_does_not_publish_after_replace_data() {
    let review = Arc::new(review_with("a", memory_store(), None, StrategyKind::None));
    // Holding `strategy` parks settle after it has snapshotted the diff.
    let strategy_guard = review.strategy.write().await;
    let settling = tokio::spawn({
        let review = Arc::clone(&review);
        async move { review.settle_plan_offline().await }
    });
    tokio::task::yield_now().await;
    assert!(!settling.is_finished());

    review.replace_data(empty_data()).await;
    drop(strategy_guard);
    settling.await.expect("settle task");

    assert!(review.current_plan.read().await.is_none());
    assert!(review.last_progress.read().await.is_none());
    assert_eq!(review.analysis_state().await, "idle");
}
