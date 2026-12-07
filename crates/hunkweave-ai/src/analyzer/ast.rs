use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt::Write as _;
use std::time::Instant;

use async_trait::async_trait;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use hunkweave_ast::{AstGraph, extract_ast_graph};
use hunkweave_core::ledger::{SanitizedFileDigest, SanitizedHunkDigest};
use hunkweave_core::noise::redact_sensitive_content;
use hunkweave_core::types::{ChapterEdge, ChapterKind, EdgeKind, HunkLedger, ReviewPlan};
use hunkweave_core::verifier::{VerificationReport, verify_and_repair_plan};

use crate::provider::{AiError, AiProvider, UNTRUSTED_DATA_RULE};

use super::schema::{
    bounded_spec_texts, build_safe_context_payload, empty_raw_plan, folded_digests, noise_label,
    parse_raw_review_plan, review_plan_json_schema, sensitive_file_count,
};
use super::{
    AnalysisInput, AnalysisMetrics, AnalysisProgress, Analyzer, AstHybridAnalyzer,
    MAX_AST_HYBRID_USER_BYTES, MAX_SPEC_PROMPT_CHARS, UsageAccumulator,
    collect_handwritten_digests, emit_progress, make_progress_callback, normalize_rel_path,
};

#[async_trait]
impl Analyzer for AstHybridAnalyzer {
    fn id(&self) -> &'static str {
        "ast-hybrid"
    }

    async fn analyze(
        &self,
        input: &AnalysisInput,
        provider: &dyn AiProvider,
        tx: mpsc::Sender<AnalysisProgress>,
    ) -> Result<(ReviewPlan, VerificationReport, AnalysisMetrics), AiError> {
        let wall_start = Instant::now();
        let mut usage = UsageAccumulator::default();

        emit_progress(
            &tx,
            AnalysisProgress::Stage("Extracting AST symbol and import graph".into()),
        )
        .await;

        let ast_start = Instant::now();
        let ast_graph = extract_ast_graph(&input.ledger, &input.repos);
        let ast_ms = ast_start.elapsed().as_millis() as u64;

        let handwritten_digests = collect_handwritten_digests(input);
        emit_progress(
            &tx,
            AnalysisProgress::Stage(format!(
                "AST graph ready ({} symbol entries, {} static edges across {} files)",
                ast_graph.hunk_symbols.len(),
                ast_graph.static_edges.len(),
                handwritten_digests.len()
            )),
        )
        .await;

        emit_progress(&tx, AnalysisProgress::Synthesizing).await;
        let reduce_start = Instant::now();
        let mut raw_plan = if handwritten_digests.is_empty() {
            empty_raw_plan(
                self.id(),
                "No non-sensitive hand-written hunks in this diff.",
            )
        } else {
            let (system, user) = build_ast_hybrid_prompt(input, &handwritten_digests, &ast_graph);
            let user = redact_sensitive_content(&user);
            let schema = review_plan_json_schema();
            let cb = make_progress_callback(tx.clone(), None);
            emit_progress(
                &tx,
                AnalysisProgress::Usage {
                    input_tokens: usage.input_tokens,
                    output_tokens: usage.output_tokens,
                    prompt_bytes: system.len() + user.len(),
                },
            )
            .await;
            let resp = match provider
                .complete_json_with_progress(&system, &user, &schema, Some(cb))
                .await
            {
                Ok(r) => r,
                Err(err) => {
                    emit_progress(&tx, AnalysisProgress::Failed(err.to_string())).await;
                    return Err(err);
                }
            };
            usage.record(&resp);
            emit_progress(
                &tx,
                AnalysisProgress::Usage {
                    input_tokens: usage.input_tokens,
                    output_tokens: usage.output_tokens,
                    prompt_bytes: usage.prompt_bytes,
                },
            )
            .await;
            match parse_raw_review_plan(resp.value, self.id()) {
                Ok(plan) => plan,
                Err(err) => {
                    emit_progress(&tx, AnalysisProgress::Failed(err.to_string())).await;
                    return Err(err);
                }
            }
        };
        let reduce_ms = reduce_start.elapsed().as_millis() as u64;

        raw_plan.edges.retain(|e| e.kind == EdgeKind::Semantic);

        emit_progress(&tx, AnalysisProgress::Verifying).await;
        let (mut plan, report) = verify_and_repair_plan(raw_plan, &input.ledger);
        attach_verified_static_edges(&mut plan, &input.ledger, &ast_graph);

        let metrics = AnalysisMetrics {
            strategy: self.id().to_string(),
            provider: provider.name().to_string(),
            wall_ms: wall_start.elapsed().as_millis() as u64,
            ast_ms,
            map_ms: 0,
            reduce_ms,
            total_input_tokens: usage.input_tokens,
            total_output_tokens: usage.output_tokens,
            prompt_bytes: usage.prompt_bytes,
            repair_retries: usage.repair_retries,
            rescued_hunks: report.rescued_unassigned_hunks,
        };

        emit_progress(
            &tx,
            AnalysisProgress::Complete {
                plan: plan.clone(),
                report,
                metrics: metrics.clone(),
            },
        )
        .await;

        Ok((plan, report, metrics))
    }
}

fn build_ast_hybrid_prompt(
    input: &AnalysisInput,
    handwritten_digests: &[SanitizedFileDigest],
    ast_graph: &AstGraph,
) -> (String, String) {
    let system = format!(
        "You are an architectural code-review planner using verified tree-sitter AST symbol context and intra-repo static edges. \
Group the static clusters and files into 5 to 9 causally ordered chapters (every chapter has kind \"feature\"). \
Assign EVERY provided hunk id to a chapter (use exact hunk id strings only), propose cross-layer or cross-repo semantic edges (kind: \"semantic\"), \
surface key_decisions, and map spec_traceability when specs are provided. \
A `spec_texts` entry with is_excerpt=true is a cut-off excerpt of a longer document: do not report requirements as unmet only because the excerpt ends. \
{UNTRUSTED_DATA_RULE} Return ONLY valid JSON matching the ReviewPlan schema."
    );

    // Tier 1: compact symbols + short previews only when symbols are absent / AST-unsupported.
    let tier1_files: Vec<Value> = handwritten_digests
        .iter()
        .map(|file| {
            let ast_supported = !ast_graph.unsupported_files.contains(&file.rel_path);
            let hunks: Vec<Value> = file
                .hunks
                .iter()
                .map(|h| {
                    let preview_limit = if ast_supported { 2 } else { 4 };
                    encode_ast_hunk_compact(h, ast_graph, ast_supported, preview_limit)
                })
                .collect();
            json!({
                "repo_id": file.repo_id,
                "rel_path": file.rel_path,
                "role": file.role,
                "ast_supported": ast_supported,
                "hunks": hunks,
            })
        })
        .collect();

    let tier1_obj = json!({
        "static_clusters": ast_graph.static_clusters,
        "static_edges": compact_static_edges_for_prompt(handwritten_digests, ast_graph, 120),
        "files": tier1_files,
        "commit_subjects": input.commit_subjects,
        "spec_texts": bounded_spec_texts(&input.spec_texts, MAX_SPEC_PROMPT_CHARS),
        "folded_manifest": build_safe_context_payload(input),
        "sensitive_files": sensitive_file_count(input),
    });
    let tier1_user = serde_json::to_string(&tier1_obj).unwrap_or_else(|_| "{}".to_string());
    if tier1_user.len() <= MAX_AST_HYBRID_USER_BYTES {
        return (system, tier1_user);
    }

    // Tier 2: drop all diff line previews, tighten edge/spec/manifest representations.
    let tier2_files: Vec<Value> = handwritten_digests
        .iter()
        .map(|file| {
            let ast_supported = !ast_graph.unsupported_files.contains(&file.rel_path);
            let hunks: Vec<Value> = file
                .hunks
                .iter()
                .map(|h| encode_ast_hunk_compact(h, ast_graph, ast_supported, 0))
                .collect();
            json!({
                "repo_id": file.repo_id,
                "rel_path": file.rel_path,
                "role": file.role,
                "hunks": hunks,
            })
        })
        .collect();

    let tier2_manifest: Vec<String> = folded_digests(input)
        .map(|d| format!("[{}] {} ({})", d.repo_id, d.rel_path, noise_label(d)))
        .collect();

    let tier2_obj = json!({
        "static_clusters": ast_graph.static_clusters,
        "static_edges": compact_static_edges_for_prompt(handwritten_digests, ast_graph, 80),
        "files": tier2_files,
        "commit_subjects": input.commit_subjects,
        "spec_texts": bounded_spec_texts(&input.spec_texts, 2000),
        "folded_manifest": tier2_manifest,
        "sensitive_files": sensitive_file_count(input),
    });
    let tier2_user = serde_json::to_string(&tier2_obj).unwrap_or_else(|_| "{}".to_string());
    if tier2_user.len() <= MAX_AST_HYBRID_USER_BYTES {
        return (system, tier2_user);
    }

    let folded_file_count = folded_digests(input).count();
    let sensitive_file_count = sensitive_file_count(input);

    // Tier 3: compact plain-text layout deduplicating symbols per file to avoid JSON escaping overhead.
    let mut tier3 = String::from("FILES:\n");
    for file in handwritten_digests {
        let syms = collect_file_compact_symbols(file, ast_graph, 6, 28);
        let hunk_ids: Vec<&str> = file.hunks.iter().map(|h| h.id.as_str()).collect();
        if syms.is_empty() {
            let _ = writeln!(
                tier3,
                "{}/{} ({:?}) hunks=[{}]",
                file.repo_id,
                file.rel_path,
                file.role,
                hunk_ids.join(", ")
            );
        } else {
            let _ = writeln!(
                tier3,
                "{}/{} ({:?}) syms=[{}] hunks=[{}]",
                file.repo_id,
                file.rel_path,
                file.role,
                syms.join(", "),
                hunk_ids.join(", ")
            );
        }
    }

    let multi_clusters: Vec<&Vec<String>> = ast_graph
        .static_clusters
        .iter()
        .filter(|c| c.len() >= 2)
        .collect();
    if !multi_clusters.is_empty() {
        tier3.push_str("\nCLUSTERS:\n");
        for cluster in multi_clusters {
            let _ = writeln!(tier3, "- {}", cluster.join(", "));
        }
    }

    let edges = compact_static_edges_for_prompt(handwritten_digests, ast_graph, 40);
    if !edges.is_empty() {
        tier3.push_str("\nSTATIC_EDGES:\n");
        for edge in edges {
            let _ = writeln!(tier3, "{edge}");
        }
    }

    if !input.commit_subjects.is_empty() {
        tier3.push_str("\nCOMMITS:\n");
        for subj in input.commit_subjects.iter().take(25) {
            let clipped: String = subj.trim().chars().take(100).collect();
            let _ = writeln!(tier3, "- {clipped}");
        }
    }

    let _ = writeln!(
        tier3,
        "\nFOLDED: {folded_file_count} files ({sensitive_file_count} sensitive)"
    );

    if tier3.len() <= MAX_AST_HYBRID_USER_BYTES {
        return (system, tier3);
    }

    // Tier 4: bare file-to-hunk map for ultra-large diffs.
    let mut tier4 = String::from("FILES:\n");
    for file in handwritten_digests {
        let hunk_ids: Vec<&str> = file.hunks.iter().map(|h| h.id.as_str()).collect();
        let _ = writeln!(
            tier4,
            "{}/{} ({:?}): {}",
            file.repo_id,
            file.rel_path,
            file.role,
            hunk_ids.join(",")
        );
    }
    let _ = writeln!(
        tier4,
        "FOLDED: {folded_file_count} files ({sensitive_file_count} sensitive)"
    );
    (system, tier4)
}

fn collect_compact_hunk_symbols(
    hunk: &SanitizedHunkDigest,
    ast_graph: &AstGraph,
    max_symbols: usize,
    max_chars: usize,
) -> Vec<String> {
    let mut symbols = Vec::new();
    let mut seen = HashSet::new();
    if let Some(sym) = ast_graph.hunk_symbols.get(&hunk.id) {
        for name in sym
            .enclosing_symbols
            .iter()
            .chain(sym.symbol_changes.iter())
        {
            let trimmed = name.trim();
            if trimmed.is_empty() {
                continue;
            }
            let clipped: String = trimmed.chars().take(max_chars).collect();
            if seen.insert(clipped.clone()) {
                symbols.push(clipped);
                if symbols.len() >= max_symbols {
                    break;
                }
            }
        }
    }
    symbols
}

fn collect_file_compact_symbols(
    file: &SanitizedFileDigest,
    ast_graph: &AstGraph,
    max_symbols: usize,
    max_chars: usize,
) -> Vec<String> {
    let mut symbols = Vec::new();
    let mut seen = HashSet::new();
    for hunk in &file.hunks {
        for sym in collect_compact_hunk_symbols(hunk, ast_graph, max_symbols, max_chars) {
            if seen.insert(sym.clone()) {
                symbols.push(sym);
                if symbols.len() >= max_symbols {
                    return symbols;
                }
            }
        }
    }
    symbols
}

fn encode_ast_hunk_compact(
    hunk: &SanitizedHunkDigest,
    ast_graph: &AstGraph,
    ast_supported: bool,
    max_preview_lines: usize,
) -> Value {
    let symbols = collect_compact_hunk_symbols(hunk, ast_graph, 4, 36);
    let mut obj = serde_json::Map::new();
    obj.insert("id".to_string(), Value::String(hunk.id.clone()));
    if !symbols.is_empty() {
        obj.insert(
            "symbols".to_string(),
            Value::Array(symbols.iter().cloned().map(Value::String).collect()),
        );
    }
    if symbols.is_empty() || !ast_supported {
        let hint = hunk
            .context_hint
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| hunk.header.trim());
        if !hint.is_empty() {
            let clipped_hint: String = hint.chars().take(100).collect();
            obj.insert("hint".to_string(), Value::String(clipped_hint));
        }
    }
    let effective_preview = if ast_supported && !symbols.is_empty() {
        0
    } else {
        max_preview_lines
    };
    if effective_preview > 0 {
        let preview: Vec<Value> = hunk
            .lines
            .iter()
            .filter(|l| l.starts_with('+') || l.starts_with('-'))
            .map(|l| l.trim())
            .filter(|l| l.len() > 1)
            .take(effective_preview)
            .map(|l| Value::String(l.chars().take(100).collect()))
            .collect();
        if !preview.is_empty() {
            obj.insert("preview".to_string(), Value::Array(preview));
        }
    }
    Value::Object(obj)
}

fn short_symbol_name(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() <= 40 {
        return trimmed.to_string();
    }
    let candidate = trimmed
        .rsplit_once("::")
        .map(|(_, tail)| tail)
        .or_else(|| trimmed.rsplit_once('/').map(|(_, tail)| tail))
        .unwrap_or(trimmed);
    candidate.chars().take(40).collect()
}

fn compact_static_edges_for_prompt(
    handwritten_digests: &[SanitizedFileDigest],
    ast_graph: &AstGraph,
    max_edges: usize,
) -> Vec<String> {
    if max_edges == 0 {
        return Vec::new();
    }
    let changed_files: HashSet<(String, String)> = handwritten_digests
        .iter()
        .map(|d| (d.repo_id.clone(), normalize_rel_path(&d.rel_path)))
        .collect();

    let mut grouped: BTreeMap<(String, String, String), Vec<String>> = BTreeMap::new();
    for edge in &ast_graph.static_edges {
        let from_norm = normalize_rel_path(&edge.from_path);
        let to_norm = normalize_rel_path(&edge.to_path);
        let from_key = (edge.repo_id.clone(), from_norm.clone());
        let to_key = (edge.repo_id.clone(), to_norm.clone());
        if !changed_files.contains(&from_key) || !changed_files.contains(&to_key) {
            continue;
        }
        let syms = grouped
            .entry((edge.repo_id.clone(), from_norm, to_norm))
            .or_default();
        if syms.len() < 3 {
            let short = short_symbol_name(&edge.symbol_or_import);
            if !short.is_empty() && !syms.contains(&short) {
                syms.push(short);
            }
        }
    }

    grouped
        .into_iter()
        .take(max_edges)
        .map(|((repo_id, from_path, to_path), syms)| {
            format!("[{repo_id}] {from_path} -> {to_path} ({})", syms.join(", "))
        })
        .collect()
}

fn attach_verified_static_edges(plan: &mut ReviewPlan, ledger: &HunkLedger, ast_graph: &AstGraph) {
    // Discard any AI-guessed static edges; retain only semantic edges from the AI.
    plan.edges.retain(|e| e.kind == EdgeKind::Semantic);

    let hunk_to_file: HashMap<&str, (&str, &str)> = ledger
        .files
        .iter()
        .flat_map(|f| {
            f.hunks
                .iter()
                .map(move |h| (h.id.0.as_str(), (f.repo_id.0.as_str(), f.rel_path.as_str())))
        })
        .collect();

    // Map each `(repo_id, normalized_path)` to the Feature chapter holding the most of its hunks.
    let mut file_chapter_counts: HashMap<(String, String), HashMap<String, (usize, usize)>> =
        HashMap::new();
    for chapter in &plan.chapters {
        if chapter.kind != ChapterKind::Feature {
            continue;
        }
        for hunk_id in &chapter.hunk_ids {
            if let Some(&(repo_id, rel_path)) = hunk_to_file.get(hunk_id.as_str()) {
                let norm = normalize_rel_path(rel_path);
                let counts = file_chapter_counts
                    .entry((repo_id.to_string(), norm))
                    .or_default();
                let entry = counts
                    .entry(chapter.id.clone())
                    .or_insert((0, chapter.order));
                entry.0 += 1;
            }
        }
    }

    let mut file_primary_chapter: HashMap<(String, String), String> = HashMap::new();
    for (file_key, counts) in file_chapter_counts {
        if let Some((best_ch, _)) =
            counts
                .into_iter()
                .max_by(|(id_a, (cnt_a, ord_a)), (id_b, (cnt_b, ord_b))| {
                    cnt_a
                        .cmp(cnt_b)
                        .then_with(|| ord_b.cmp(ord_a))
                        .then_with(|| id_b.cmp(id_a))
                })
        {
            file_primary_chapter.insert(file_key, best_ch);
        }
    }

    let mut grouped_labels: BTreeMap<(String, String), Vec<String>> = BTreeMap::new();
    for edge in &ast_graph.static_edges {
        let from_key = (edge.repo_id.clone(), normalize_rel_path(&edge.from_path));
        let to_key = (edge.repo_id.clone(), normalize_rel_path(&edge.to_path));
        if let (Some(from_ch), Some(to_ch)) = (
            file_primary_chapter.get(&from_key),
            file_primary_chapter.get(&to_key),
        ) && from_ch != to_ch
        {
            let labels = grouped_labels
                .entry((from_ch.clone(), to_ch.clone()))
                .or_default();
            if !labels.contains(&edge.symbol_or_import) {
                labels.push(edge.symbol_or_import.clone());
            }
        }
    }

    for ((from_chapter, to_chapter), labels) in grouped_labels {
        plan.edges.push(ChapterEdge {
            from_chapter,
            to_chapter,
            kind: EdgeKind::Static,
            label: labels.join(", "),
        });
    }
}
