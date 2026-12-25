//! Caps provider calls across every review in the process.

use std::sync::Arc;

use async_trait::async_trait;
use hunkweave_ai::provider::{
    AiError, AiJsonResponse, AiProvider, AiTextResponse, ProgressCallback, ProviderKind,
    TextDeltaCallback,
};
use serde_json::Value;
use tokio::sync::Semaphore;

pub const MAX_PROVIDER_CALLS: usize = 4;

pub struct PooledProvider {
    inner: Arc<dyn AiProvider>,
    permits: Arc<Semaphore>,
}

impl PooledProvider {
    pub fn wrap(inner: Arc<dyn AiProvider>, permits: Arc<Semaphore>) -> Arc<dyn AiProvider> {
        Arc::new(Self { inner, permits })
    }

    async fn permit(&self) -> Result<tokio::sync::SemaphorePermit<'_>, AiError> {
        self.permits
            .acquire()
            .await
            .map_err(|_| AiError::Other("provider pool closed".to_string()))
    }
}

#[async_trait]
impl AiProvider for PooledProvider {
    fn name(&self) -> &str {
        self.inner.name()
    }

    fn kind(&self) -> ProviderKind {
        self.inner.kind()
    }

    async fn health_check(&self) -> Result<(), AiError> {
        self.inner.health_check().await
    }

    async fn complete_json(
        &self,
        system: &str,
        user: &str,
        json_schema: &Value,
    ) -> Result<AiJsonResponse, AiError> {
        let _permit = self.permit().await?;
        self.inner.complete_json(system, user, json_schema).await
    }

    async fn complete_json_with_progress(
        &self,
        system: &str,
        user: &str,
        json_schema: &Value,
        on_progress: Option<ProgressCallback>,
    ) -> Result<AiJsonResponse, AiError> {
        let _permit = self.permit().await?;
        self.inner
            .complete_json_with_progress(system, user, json_schema, on_progress)
            .await
    }

    async fn complete_json_fast(
        &self,
        system: &str,
        user: &str,
        json_schema: &Value,
        on_progress: Option<ProgressCallback>,
    ) -> Result<AiJsonResponse, AiError> {
        let _permit = self.permit().await?;
        self.inner
            .complete_json_fast(system, user, json_schema, on_progress)
            .await
    }

    async fn complete_text(&self, system: &str, user: &str) -> Result<AiTextResponse, AiError> {
        let _permit = self.permit().await?;
        self.inner.complete_text(system, user).await
    }

    async fn complete_text_stream(
        &self,
        system: &str,
        user: &str,
        on_progress: Option<ProgressCallback>,
        on_delta: Option<TextDeltaCallback>,
    ) -> Result<AiTextResponse, AiError> {
        let _permit = self.permit().await?;
        self.inner
            .complete_text_stream(system, user, on_progress, on_delta)
            .await
    }

    async fn complete_text_stream_session(
        &self,
        system: &str,
        user: &str,
        session_id: Option<&str>,
        on_progress: Option<ProgressCallback>,
        on_delta: Option<TextDeltaCallback>,
    ) -> Result<AiTextResponse, AiError> {
        let _permit = self.permit().await?;
        self.inner
            .complete_text_stream_session(system, user, session_id, on_progress, on_delta)
            .await
    }
}
