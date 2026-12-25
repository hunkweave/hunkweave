use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use futures::future::join_all;
use hunkweave_ai::provider::{
    AiError, AiJsonResponse, AiProvider, AiTextResponse, AiUsage, ProgressCallback, ProviderKind,
};
use hunkweave_server::pool::{MAX_PROVIDER_CALLS, PooledProvider};
use serde_json::{Value, json};
use tokio::sync::Semaphore;

#[derive(Default)]
struct Gauge {
    in_flight: AtomicUsize,
    peak: AtomicUsize,
}

impl Gauge {
    async fn occupy(&self) {
        let now = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
        self.peak.fetch_max(now, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(50)).await;
        self.in_flight.fetch_sub(1, Ordering::SeqCst);
    }

    fn peak(&self) -> usize {
        self.peak.load(Ordering::SeqCst)
    }
}

struct CountingProvider {
    name: &'static str,
    gauge: Arc<Gauge>,
    fast_calls: AtomicUsize,
}

#[async_trait]
impl AiProvider for CountingProvider {
    fn name(&self) -> &str {
        self.name
    }

    fn kind(&self) -> ProviderKind {
        ProviderKind::CliPassthrough
    }

    async fn health_check(&self) -> Result<(), AiError> {
        Ok(())
    }

    async fn complete_json(
        &self,
        _system: &str,
        _user: &str,
        _json_schema: &Value,
    ) -> Result<AiJsonResponse, AiError> {
        self.gauge.occupy().await;
        Ok(AiJsonResponse {
            value: json!({}),
            usage: AiUsage::default(),
            repair_attempts: 0,
        })
    }

    async fn complete_json_fast(
        &self,
        _system: &str,
        _user: &str,
        _json_schema: &Value,
        _on_progress: Option<ProgressCallback>,
    ) -> Result<AiJsonResponse, AiError> {
        self.fast_calls.fetch_add(1, Ordering::SeqCst);
        self.gauge.occupy().await;
        Ok(AiJsonResponse {
            value: json!({"fast": true}),
            usage: AiUsage::default(),
            repair_attempts: 0,
        })
    }

    async fn complete_text(&self, _system: &str, _user: &str) -> Result<AiTextResponse, AiError> {
        self.gauge.occupy().await;
        Ok(AiTextResponse {
            text: String::new(),
            usage: AiUsage::default(),
            session_id: None,
        })
    }
}

fn counting(name: &'static str, gauge: &Arc<Gauge>) -> Arc<dyn AiProvider> {
    Arc::new(CountingProvider {
        name,
        gauge: Arc::clone(gauge),
        fast_calls: AtomicUsize::new(0),
    })
}

#[tokio::test]
async fn two_wrapped_providers_never_exceed_the_shared_limit() {
    let gauge = Arc::new(Gauge::default());
    let permits = Arc::new(Semaphore::new(MAX_PROVIDER_CALLS));
    let a = PooledProvider::wrap(counting("a", &gauge), Arc::clone(&permits));
    let b = PooledProvider::wrap(counting("b", &gauge), Arc::clone(&permits));
    let schema = json!({});

    let calls = (0..12).map(|i| {
        let provider = if i % 2 == 0 { &a } else { &b };
        let schema = &schema;
        async move { provider.complete_json("s", "u", schema).await }
    });
    let results = join_all(calls).await;

    assert!(results.iter().all(Result::is_ok));
    assert_eq!(MAX_PROVIDER_CALLS, 4);
    assert_eq!(gauge.peak(), 4);
}

async fn peak_for_text_and_progress(limit: usize) -> usize {
    let gauge = Arc::new(Gauge::default());
    let permits = Arc::new(Semaphore::new(limit));
    let provider = PooledProvider::wrap(counting("p", &gauge), permits);
    let schema = json!({});
    let on_progress: ProgressCallback = Arc::new(|_line: String| {});

    let (text, progress) = tokio::join!(
        provider.complete_text("s", "u"),
        provider.complete_json_with_progress("s", "u", &schema, Some(on_progress)),
    );
    assert!(text.is_ok());
    assert!(progress.is_ok());
    gauge.peak()
}

#[tokio::test]
async fn text_and_progress_calls_take_a_permit_too() {
    assert_eq!(peak_for_text_and_progress(1).await, 1);
    // Control: with room for both, the same calls do overlap.
    assert_eq!(peak_for_text_and_progress(2).await, 2);
}

#[tokio::test]
async fn name_and_kind_pass_through() {
    let gauge = Arc::new(Gauge::default());
    let provider =
        PooledProvider::wrap(counting("inner-name", &gauge), Arc::new(Semaphore::new(1)));

    assert_eq!(provider.name(), "inner-name");
    assert_eq!(provider.kind(), ProviderKind::CliPassthrough);
}

#[tokio::test]
async fn complete_json_fast_delegates_and_acquires_permit() {
    let gauge = Arc::new(Gauge::default());
    let inner = Arc::new(CountingProvider {
        name: "fast-inner",
        gauge: Arc::clone(&gauge),
        fast_calls: AtomicUsize::new(0),
    });
    let provider = PooledProvider::wrap(inner.clone(), Arc::new(Semaphore::new(1)));
    let schema = json!({});

    let (a, b) = tokio::join!(
        provider.complete_json_fast("s", "u", &schema, None),
        provider.complete_text("s", "u"),
    );
    assert_eq!(a.expect("fast ok").value, json!({"fast": true}));
    assert!(b.is_ok());
    assert_eq!(inner.fast_calls.load(Ordering::SeqCst), 1);
    assert_eq!(gauge.peak(), 1);
}
