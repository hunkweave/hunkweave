use std::fmt::Write as _;
use std::fs;
use std::path::Path;

use hunkweave_ai::analyzer::{
    AnalysisInput, AnalysisMetrics, AnalysisProgress, Analyzer, AstHybridAnalyzer, DigestAiAnalyzer,
};
use hunkweave_ai::provider::{AiError, AiProvider};
use hunkweave_core::types::{EdgeKind, ReviewPlan};
use hunkweave_core::verifier::VerificationReport;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;

/// Per-strategy metrics and plan snapshot emitted by `hunkweave bench`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BenchEntry {
    pub strategy: String,
    pub wall_ms: u64,
    pub ast_ms: u64,
    pub map_ms: u64,
    pub reduce_ms: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub total_tokens: u64,
    pub prompt_bytes: usize,
    pub repair_retries: usize,
    pub rescued_unassigned_hunks: usize,
    pub chapter_count: usize,
    pub static_edges: usize,
    pub semantic_edges: usize,
    pub static_vs_semantic_ratio: String,
    pub decision_count: usize,
    pub plan: ReviewPlan,
    pub verification: VerificationReport,
    pub metrics: AnalysisMetrics,
}

/// Complete comparison output of `hunkweave bench`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BenchReport {
    pub entries: Vec<BenchEntry>,
    pub markdown_table: String,
}

/// Runs both `DigestAiAnalyzer` and `AstHybridAnalyzer` against the same `AnalysisInput` and `AiProvider`,
/// builds a Markdown comparison table, and optionally writes `bench-report.json` + `bench-report.md`.
pub async fn run_benchmark(
    input: &AnalysisInput,
    provider: &dyn AiProvider,
    out_dir: Option<&Path>,
) -> Result<BenchReport, AiError> {
    let entries = vec![
        run_single(&DigestAiAnalyzer, input, provider).await?,
        run_single(&AstHybridAnalyzer, input, provider).await?,
    ];

    let markdown_table = format_markdown_table(&entries);
    let report = BenchReport {
        entries,
        markdown_table,
    };

    if let Some(dir) = out_dir {
        fs::create_dir_all(dir)?;
        let json_body = serde_json::to_string_pretty(&report)
            .map_err(|err| AiError::Other(format!("failed to serialize bench report: {err}")))?;
        fs::write(dir.join("bench-report.json"), json_body)?;
        fs::write(dir.join("bench-report.md"), &report.markdown_table)?;
    }

    Ok(report)
}

async fn run_single<A: Analyzer>(
    analyzer: &A,
    input: &AnalysisInput,
    provider: &dyn AiProvider,
) -> Result<BenchEntry, AiError> {
    let (tx, mut rx) = mpsc::channel::<AnalysisProgress>(64);
    let drain = tokio::spawn(async move { while rx.recv().await.is_some() {} });

    let result = analyzer.analyze(input, provider, tx).await;
    let _ = drain.await;
    let (plan, verification, metrics) = result?;

    let static_edges = plan
        .edges
        .iter()
        .filter(|e| e.kind == EdgeKind::Static)
        .count();
    let semantic_edges = plan
        .edges
        .iter()
        .filter(|e| e.kind == EdgeKind::Semantic)
        .count();
    let decision_count = plan.chapters.iter().map(|ch| ch.key_decisions.len()).sum();
    let total_tokens = metrics
        .total_input_tokens
        .saturating_add(metrics.total_output_tokens);

    Ok(BenchEntry {
        strategy: metrics.strategy.clone(),
        wall_ms: metrics.wall_ms,
        ast_ms: metrics.ast_ms,
        map_ms: metrics.map_ms,
        reduce_ms: metrics.reduce_ms,
        input_tokens: metrics.total_input_tokens,
        output_tokens: metrics.total_output_tokens,
        total_tokens,
        prompt_bytes: metrics.prompt_bytes,
        repair_retries: metrics.repair_retries,
        rescued_unassigned_hunks: verification.rescued_unassigned_hunks,
        chapter_count: plan.chapters.len(),
        static_edges,
        semantic_edges,
        static_vs_semantic_ratio: format!("{static_edges}:{semantic_edges}"),
        decision_count,
        plan,
        verification,
        metrics,
    })
}

fn format_markdown_table(entries: &[BenchEntry]) -> String {
    let mut out = String::from(
        "| Strategy | Wall (ms) | AST (ms) | Map (ms) | Reduce (ms) | Tokens (in/out/total) | Prompt Bytes | Repair Retries | Rescued Hunks | Chapters | Static:Semantic Edges | Decisions |\n\
         | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n",
    );

    for e in entries {
        let _ = writeln!(
            out,
            "| {} | {} | {} | {} | {} | {}/{}/{} | {} | {} | {} | {} | {} | {} |",
            e.strategy,
            e.wall_ms,
            e.ast_ms,
            e.map_ms,
            e.reduce_ms,
            e.input_tokens,
            e.output_tokens,
            e.total_tokens,
            e.prompt_bytes,
            e.repair_retries,
            e.rescued_unassigned_hunks,
            e.chapter_count,
            e.static_vs_semantic_ratio,
            e.decision_count
        );
    }

    out
}
