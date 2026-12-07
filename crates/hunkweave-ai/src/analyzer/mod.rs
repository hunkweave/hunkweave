mod ast;
mod digest;
mod offline;
mod schema;

use std::fmt;
use std::str::FromStr;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;

use hunkweave_core::git::RepoInput;
use hunkweave_core::ledger::SanitizedFileDigest;
use hunkweave_core::types::{HunkLedger, NoiseClass, ReviewPlan};
use hunkweave_core::verifier::VerificationReport;

use crate::provider::{AiError, AiJsonResponse, AiProvider, ProgressCallback};

pub use offline::deterministic_none_plan;

const DEFAULT_MAX_BATCH_FILES: usize = 60;
const DEFAULT_MAX_BATCH_BYTES: usize = 180 * 1024;
const DEFAULT_SINGLE_PASS_MAX_FILES: usize = 25;
const DEFAULT_SINGLE_PASS_MAX_BYTES: usize = 120 * 1024;
pub(super) const MAX_MAP_CONCURRENCY: usize = 4;
pub(super) const COMPACT_HUNK_LINE_ALLOWANCES: [usize; 6] = [120, 60, 30, 12, 4, 0];
pub(super) const MAX_HUNK_LINE_CHARS_FOR_PROMPT: usize = 500;
pub(super) const MAX_SPEC_PROMPT_CHARS: usize = 24_000;
pub(super) const MAX_MODEL_ID_CHARS: usize = 80;
pub(super) const MAX_MODEL_TITLE_CHARS: usize = 160;
pub(super) const MAX_MODEL_LABEL_CHARS: usize = 200;
pub(super) const MAX_AST_HYBRID_USER_BYTES: usize = 38 * 1024;

/// Supported diff-story analysis strategies (`--strategy`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum StrategyKind {
    #[default]
    DigestAi,
    AstHybrid,
    None,
}

impl StrategyKind {
    /// Returns the canonical string identifier for this strategy.
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::DigestAi => "digest-ai",
            Self::AstHybrid => "ast-hybrid",
            Self::None => "none",
        }
    }
}

impl fmt::Display for StrategyKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for StrategyKind {
    type Err = AiError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "digest-ai" | "digest_ai" => Ok(Self::DigestAi),
            "ast-hybrid" | "ast_hybrid" => Ok(Self::AstHybrid),
            "none" => Ok(Self::None),
            other => Err(AiError::Config(format!("unknown strategy '{other}'"))),
        }
    }
}

/// Live progress events emitted over an `mpsc` channel for CLI and SSE streaming.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[allow(clippy::large_enum_variant)]
pub enum AnalysisProgress {
    Stage(String),
    BatchStarted {
        index: usize,
        total: usize,
    },
    BatchDone {
        index: usize,
        total: usize,
    },
    Synthesizing,
    Verifying,
    Usage {
        input_tokens: u64,
        output_tokens: u64,
        prompt_bytes: usize,
    },
    Log(String),
    Complete {
        plan: ReviewPlan,
        report: VerificationReport,
        metrics: AnalysisMetrics,
    },
    Failed(String),
}

/// Full sanitized input bundle consumed by every `Analyzer` strategy.
#[derive(Debug, Clone)]
pub struct AnalysisInput {
    pub ledger: HunkLedger,
    pub digests: Vec<SanitizedFileDigest>,
    pub commit_subjects: Vec<String>,
    pub spec_texts: Vec<(String, String)>,
    pub repos: Vec<RepoInput>,
}

/// Runtime, token, and verifier metrics captured for `hunkweave bench` and telemetry.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct AnalysisMetrics {
    pub strategy: String,
    pub provider: String,
    pub wall_ms: u64,
    pub ast_ms: u64,
    pub map_ms: u64,
    pub reduce_ms: u64,
    pub total_input_tokens: u64,
    pub total_output_tokens: u64,
    pub prompt_bytes: usize,
    pub repair_retries: usize,
    pub rescued_hunks: usize,
}

/// Swappable diff-analysis strategy producing a verified canonical `ReviewPlan`.
#[async_trait]
pub trait Analyzer: Send + Sync {
    fn id(&self) -> &'static str;
    async fn analyze(
        &self,
        input: &AnalysisInput,
        provider: &dyn AiProvider,
        tx: mpsc::Sender<AnalysisProgress>,
    ) -> Result<(ReviewPlan, VerificationReport, AnalysisMetrics), AiError>;
}

/// Strategy A: language-agnostic bounded Map-Reduce (with single-pass shortcut) over `SanitizedFileDigest`s.
#[derive(Debug, Clone, Copy, Default)]
pub struct DigestAiAnalyzer;

impl DigestAiAnalyzer {
    /// Constructs a batched analyzer forcing explicit map-batch limits and disabling single-pass.
    pub const fn with_batch_limits(
        max_batch_files: usize,
        max_batch_bytes: usize,
    ) -> BatchedDigestAnalyzer {
        BatchedDigestAnalyzer {
            max_batch_files,
            max_batch_bytes,
            single_pass_max_files: 0,
            single_pass_max_bytes: 0,
        }
    }
}

/// Configurable `digest-ai` variant allowing explicit batch limits (used by tests & tuning).
#[derive(Debug, Clone, Copy)]
pub struct BatchedDigestAnalyzer {
    pub max_batch_files: usize,
    pub max_batch_bytes: usize,
    pub single_pass_max_files: usize,
    pub single_pass_max_bytes: usize,
}

impl Default for BatchedDigestAnalyzer {
    fn default() -> Self {
        Self {
            max_batch_files: DEFAULT_MAX_BATCH_FILES,
            max_batch_bytes: DEFAULT_MAX_BATCH_BYTES,
            single_pass_max_files: DEFAULT_SINGLE_PASS_MAX_FILES,
            single_pass_max_bytes: DEFAULT_SINGLE_PASS_MAX_BYTES,
        }
    }
}

#[async_trait]
impl Analyzer for DigestAiAnalyzer {
    fn id(&self) -> &'static str {
        "digest-ai"
    }

    async fn analyze(
        &self,
        input: &AnalysisInput,
        provider: &dyn AiProvider,
        tx: mpsc::Sender<AnalysisProgress>,
    ) -> Result<(ReviewPlan, VerificationReport, AnalysisMetrics), AiError> {
        digest::analyze_digest_with_limits(
            self.id(),
            input,
            provider,
            tx,
            BatchedDigestAnalyzer::default(),
        )
        .await
    }
}

#[async_trait]
impl Analyzer for BatchedDigestAnalyzer {
    fn id(&self) -> &'static str {
        "digest-ai"
    }

    async fn analyze(
        &self,
        input: &AnalysisInput,
        provider: &dyn AiProvider,
        tx: mpsc::Sender<AnalysisProgress>,
    ) -> Result<(ReviewPlan, VerificationReport, AnalysisMetrics), AiError> {
        digest::analyze_digest_with_limits(self.id(), input, provider, tx, *self).await
    }
}

/// Strategy B: `tree-sitter` static symbol/import graph + AI narration + semantic edges.
#[derive(Debug, Clone, Copy, Default)]
pub struct AstHybridAnalyzer;

#[derive(Default)]
pub(super) struct UsageAccumulator {
    pub(super) input_tokens: u64,
    pub(super) output_tokens: u64,
    pub(super) prompt_bytes: usize,
    pub(super) repair_retries: usize,
}

impl UsageAccumulator {
    pub(super) fn record(&mut self, resp: &AiJsonResponse) {
        self.input_tokens = self
            .input_tokens
            .saturating_add(resp.usage.input_tokens.unwrap_or(0));
        self.output_tokens = self
            .output_tokens
            .saturating_add(resp.usage.output_tokens.unwrap_or(0));
        self.prompt_bytes = self.prompt_bytes.saturating_add(resp.usage.prompt_bytes);
        self.repair_retries = self.repair_retries.saturating_add(resp.repair_attempts);
    }
}

pub(super) async fn emit_progress(tx: &mpsc::Sender<AnalysisProgress>, event: AnalysisProgress) {
    let _ = tx.send(event).await;
}

pub(super) fn make_progress_callback(
    tx: mpsc::Sender<AnalysisProgress>,
    prefix: Option<String>,
) -> ProgressCallback {
    std::sync::Arc::new(move |msg: String| {
        let formatted = match &prefix {
            Some(p) => format!("{p}{msg}"),
            None => msg,
        };
        let _ = tx.try_send(AnalysisProgress::Log(formatted));
    })
}

pub(super) fn collect_handwritten_digests(input: &AnalysisInput) -> Vec<SanitizedFileDigest> {
    input
        .digests
        .iter()
        .filter(|d| !d.is_sensitive && d.noise == NoiseClass::HandWritten && !d.hunks.is_empty())
        .cloned()
        .collect()
}

pub(super) fn normalize_rel_path(raw: &str) -> String {
    raw.replace('\\', "/")
        .trim_start_matches("./")
        .trim_matches('/')
        .to_string()
}
