//! Pluggable AI providers and dual-strategy analyzers for hunkweave.

pub mod agy_session;
pub mod analyzer;
pub mod cli_adapter;
pub mod explain;
pub mod models;
pub mod provider;

pub use agy_session::AgySessionPool;

pub use analyzer::{
    AnalysisInput, AnalysisMetrics, AnalysisProgress, Analyzer, AstHybridAnalyzer,
    BatchedDigestAnalyzer, DigestAiAnalyzer, StrategyKind, deterministic_none_plan,
};
pub use cli_adapter::{CliKind, is_valid_session_id};
pub use explain::{
    AskChatRequest, AskChatResponse, ChatMessage, ExplainRequest, FileSummaryRequest,
    FileSummaryResponse, generate_explanation, generate_explanation_streaming,
    generate_explanation_with_progress, generate_file_summary, stream_ask_chat,
    stream_file_summary,
};
pub use models::{ModelInfo, ProviderModels, discover_provider_models, is_valid_model_id};
pub use provider::{
    AiError, AiJsonResponse, AiProvider, AiTextResponse, AiUsage, ProgressCallback, ProviderChoice,
    ProviderKind, ProviderProbe, TextDeltaCallback, resolve_provider, resolve_provider_with,
    resolve_provider_with_session_pool,
};
