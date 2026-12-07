use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::Instant;

use futures::stream::{self, StreamExt};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use hunkweave_core::ledger::SanitizedFileDigest;
use hunkweave_core::noise::redact_sensitive_content;
use hunkweave_core::types::{EdgeKind, ReviewPlan};
use hunkweave_core::verifier::{VerificationReport, verify_and_repair_plan};

use crate::provider::{AiError, AiProvider, UNTRUSTED_DATA_RULE};

use super::schema::{
    bounded_spec_texts, build_safe_context_payload, empty_raw_plan, map_batch_schema,
    parse_raw_review_plan, review_plan_json_schema, sensitive_file_count,
};
use super::{
    AnalysisInput, AnalysisMetrics, AnalysisProgress, BatchedDigestAnalyzer,
    COMPACT_HUNK_LINE_ALLOWANCES, MAX_HUNK_LINE_CHARS_FOR_PROMPT, MAX_MAP_CONCURRENCY,
    MAX_SPEC_PROMPT_CHARS, UsageAccumulator, collect_handwritten_digests, emit_progress,
    make_progress_callback, normalize_rel_path,
};

pub(super) async fn analyze_digest_with_limits(
    strategy_id: &'static str,
    input: &AnalysisInput,
    provider: &dyn AiProvider,
    tx: mpsc::Sender<AnalysisProgress>,
    limits: BatchedDigestAnalyzer,
) -> Result<(ReviewPlan, VerificationReport, AnalysisMetrics), AiError> {
    let wall_start = Instant::now();
    let mut usage = UsageAccumulator::default();
    let sent_prompt_bytes = Arc::new(AtomicUsize::new(0));
    let done_input_tokens = Arc::new(AtomicU64::new(0));
    let done_output_tokens = Arc::new(AtomicU64::new(0));

    emit_progress(
        &tx,
        AnalysisProgress::Stage("Preparing sanitized diff batches".into()),
    )
    .await;

    let handwritten_digests = collect_handwritten_digests(input);
    let total_digest_bytes: usize = handwritten_digests.iter().map(digest_json_len).sum();
    let use_single_pass = !handwritten_digests.is_empty()
        && limits.single_pass_max_files > 0
        && handwritten_digests.len() <= limits.single_pass_max_files
        && total_digest_bytes <= limits.single_pass_max_bytes;

    let mut map_ms = 0u64;
    let mut raw_plan = if handwritten_digests.is_empty() {
        emit_progress(&tx, AnalysisProgress::Synthesizing).await;
        empty_raw_plan(
            strategy_id,
            "No non-sensitive hand-written hunks in this diff.",
        )
    } else if use_single_pass {
        emit_progress(
            &tx,
            AnalysisProgress::Stage(
                "Diff fits in single pass — synthesizing directly with full cross-file context"
                    .into(),
            ),
        )
        .await;
        emit_progress(&tx, AnalysisProgress::Synthesizing).await;
        let (system, user) = build_digest_single_pass_prompt(input, &handwritten_digests);
        let user = redact_sensitive_content(&user);
        let schema = review_plan_json_schema();
        let cb = make_progress_callback(tx.clone(), None);
        emit_progress(
            &tx,
            AnalysisProgress::Usage {
                input_tokens: 0,
                output_tokens: 0,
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
        match parse_raw_review_plan(resp.value, strategy_id) {
            Ok(plan) => plan,
            Err(err) => {
                emit_progress(&tx, AnalysisProgress::Failed(err.to_string())).await;
                return Err(err);
            }
        }
    } else {
        let batches = pack_digest_batches_with(
            &handwritten_digests,
            limits.max_batch_files,
            limits.max_batch_bytes,
        );
        let total_batches = batches.len();

        let map_start = Instant::now();
        let mut batch_summaries: Vec<(usize, Value)> = Vec::with_capacity(total_batches);

        if total_batches > 0 {
            emit_progress(
                &tx,
                AnalysisProgress::Stage(format!("Mapping {total_batches} diff batch(es)")),
            )
            .await;

            let map_schema = map_batch_schema();
            let mut results = stream::iter(batches.into_iter().enumerate().map(|(idx, batch)| {
                let tx = tx.clone();
                let schema = &map_schema;
                let sent_prompt_bytes = Arc::clone(&sent_prompt_bytes);
                let done_input_tokens = Arc::clone(&done_input_tokens);
                let done_output_tokens = Arc::clone(&done_output_tokens);
                async move {
                    let batch_num = idx + 1;
                    emit_progress(
                        &tx,
                        AnalysisProgress::BatchStarted {
                            index: batch_num,
                            total: total_batches,
                        },
                    )
                    .await;

                    let (system, user) = build_map_prompt(&batch, batch_num, total_batches);
                    let user = redact_sensitive_content(&user);
                    let total_sent = sent_prompt_bytes
                        .fetch_add(system.len() + user.len(), Ordering::Relaxed)
                        + system.len()
                        + user.len();
                    emit_progress(
                        &tx,
                        AnalysisProgress::Usage {
                            input_tokens: done_input_tokens.load(Ordering::Relaxed),
                            output_tokens: done_output_tokens.load(Ordering::Relaxed),
                            prompt_bytes: total_sent,
                        },
                    )
                    .await;
                    let mut retried = false;
                    let outcome = loop {
                        let cb = make_progress_callback(
                            tx.clone(),
                            Some(format!("[batch {batch_num}/{total_batches}] ")),
                        );
                        match provider
                            .complete_json_fast(&system, &user, schema, Some(cb))
                            .await
                        {
                            Ok(resp) => {
                                let in_tok = done_input_tokens.fetch_add(
                                    resp.usage.input_tokens.unwrap_or(0),
                                    Ordering::Relaxed,
                                ) + resp.usage.input_tokens.unwrap_or(0);
                                let out_tok = done_output_tokens.fetch_add(
                                    resp.usage.output_tokens.unwrap_or(0),
                                    Ordering::Relaxed,
                                ) + resp.usage.output_tokens.unwrap_or(0);
                                emit_progress(
                                    &tx,
                                    AnalysisProgress::Usage {
                                        input_tokens: in_tok,
                                        output_tokens: out_tok,
                                        prompt_bytes: sent_prompt_bytes.load(Ordering::Relaxed),
                                    },
                                )
                                .await;
                                break Ok(resp);
                            }
                            Err(err) if !retried && is_retryable_map_error(&err) => {
                                retried = true;
                                emit_progress(
                                    &tx,
                                    AnalysisProgress::Log(format!(
                                        "[batch {batch_num}/{total_batches}] map call failed ({err}); retrying once"
                                    )),
                                )
                                .await;
                            }
                            Err(err) => break Err(err),
                        }
                    };

                    emit_progress(
                        &tx,
                        AnalysisProgress::BatchDone {
                            index: batch_num,
                            total: total_batches,
                        },
                    )
                    .await;

                    (idx, batch, outcome)
                }
            }))
            .buffer_unordered(MAX_MAP_CONCURRENCY);

            let mut failed_batches = 0usize;
            let mut last_err: Option<AiError> = None;
            while let Some((idx, batch, outcome)) = results.next().await {
                let summary = match outcome {
                    Ok(resp) => {
                        usage.record(&resp);
                        normalize_map_summary(resp.value, &batch)
                    }
                    Err(err) => {
                        failed_batches += 1;
                        emit_progress(
                            &tx,
                            AnalysisProgress::Log(format!(
                                "warning: map batch {}/{total_batches} failed ({err}); continuing with stub summaries for its {} file(s)",
                                idx + 1,
                                batch.len()
                            )),
                        )
                        .await;
                        last_err = Some(err);
                        normalize_map_summary(Value::Null, &batch)
                    }
                };
                batch_summaries.push((idx, summary));
            }
            drop(results);
            if failed_batches == total_batches
                && let Some(err) = last_err
            {
                emit_progress(&tx, AnalysisProgress::Failed(err.to_string())).await;
                return Err(err);
            }
            batch_summaries.sort_by_key(|(idx, _)| *idx);
        }
        map_ms = map_start.elapsed().as_millis() as u64;

        emit_progress(&tx, AnalysisProgress::Synthesizing).await;
        let summaries_only: Vec<Value> = batch_summaries.into_iter().map(|(_, v)| v).collect();
        let (system, user) =
            build_digest_reduce_prompt(input, &handwritten_digests, &summaries_only);
        let user = redact_sensitive_content(&user);
        let schema = review_plan_json_schema();
        let cb = make_progress_callback(tx.clone(), None);
        emit_progress(
            &tx,
            AnalysisProgress::Usage {
                input_tokens: usage.input_tokens,
                output_tokens: usage.output_tokens,
                prompt_bytes: usage.prompt_bytes.saturating_add(system.len() + user.len()),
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
        match parse_raw_review_plan(resp.value, strategy_id) {
            Ok(plan) => plan,
            Err(err) => {
                emit_progress(&tx, AnalysisProgress::Failed(err.to_string())).await;
                return Err(err);
            }
        }
    };
    let reduce_ms = wall_start
        .elapsed()
        .as_millis()
        .saturating_sub(map_ms as u128) as u64;

    // digest-ai has no verified static graph; every AI edge is a semantic guess.
    for edge in &mut raw_plan.edges {
        edge.kind = EdgeKind::Semantic;
    }

    emit_progress(&tx, AnalysisProgress::Verifying).await;
    let (plan, report) = verify_and_repair_plan(raw_plan, &input.ledger);

    let metrics = AnalysisMetrics {
        strategy: strategy_id.to_string(),
        provider: provider.name().to_string(),
        wall_ms: wall_start.elapsed().as_millis() as u64,
        ast_ms: 0,
        map_ms,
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

fn digest_json_len(digest: &SanitizedFileDigest) -> usize {
    serde_json::to_vec(digest).map(|b| b.len()).unwrap_or(1024)
}

/// Keeps at most `max_lines` of a hunk, preferring changed lines, then the context nearest to them.
fn compact_hunk_lines(lines: &[String], max_lines: usize) -> Vec<String> {
    if lines.len() <= max_lines {
        return lines.to_vec();
    }
    if max_lines == 0 {
        return vec![format!("... ({} diff lines omitted) ...", lines.len())];
    }
    let is_changed = |l: &String| l.starts_with('+') || l.starts_with('-');
    let changed: Vec<usize> = (0..lines.len())
        .filter(|&i| is_changed(&lines[i]))
        .collect();
    let mut keep = vec![false; lines.len()];
    if changed.len() >= max_lines {
        let head = (max_lines * 2 / 3).max(1);
        let tail = max_lines - head;
        for &i in changed[..head]
            .iter()
            .chain(&changed[changed.len() - tail..])
        {
            keep[i] = true;
        }
    } else {
        let mut distance = vec![usize::MAX; lines.len()];
        let mut last: Option<usize> = None;
        for i in 0..lines.len() {
            if is_changed(&lines[i]) {
                last = Some(i);
            }
            distance[i] = last.map_or(i, |c| i - c);
        }
        let mut next: Option<usize> = None;
        for i in (0..lines.len()).rev() {
            if is_changed(&lines[i]) {
                next = Some(i);
            }
            if let Some(c) = next {
                distance[i] = distance[i].min(c - i);
            }
        }
        let mut context: Vec<usize> = (0..lines.len()).filter(|&i| distance[i] > 0).collect();
        context.sort_by_key(|&i| (distance[i], i));
        for &i in &changed {
            keep[i] = true;
        }
        for &i in context.iter().take(max_lines - changed.len()) {
            keep[i] = true;
        }
    }

    let mut out = Vec::with_capacity(max_lines + 8);
    let mut omitted = 0usize;
    for (i, line) in lines.iter().enumerate() {
        if keep[i] {
            if omitted > 0 {
                out.push(format!("... ({omitted} diff lines omitted) ..."));
                omitted = 0;
            }
            out.push(line.clone());
        } else {
            omitted += 1;
        }
    }
    if omitted > 0 {
        out.push(format!("... ({omitted} diff lines omitted) ..."));
    }
    out
}

/// Shrinks a digest that alone exceeds the batch byte budget, in widening steps.
fn compact_digest_for_budget_with(
    digest: &SanitizedFileDigest,
    max_batch_bytes: usize,
) -> SanitizedFileDigest {
    let mut clipped = digest.clone();
    for hunk in &mut clipped.hunks {
        for line in &mut hunk.lines {
            if line.chars().count() > MAX_HUNK_LINE_CHARS_FOR_PROMPT {
                let mut short: String = line.chars().take(MAX_HUNK_LINE_CHARS_FOR_PROMPT).collect();
                short.push_str("... [truncated]");
                *line = short;
            }
        }
    }
    if digest_json_len(&clipped) <= max_batch_bytes {
        return clipped;
    }
    let mut candidate = clipped.clone();
    for allowance in COMPACT_HUNK_LINE_ALLOWANCES {
        candidate = clipped.clone();
        for hunk in &mut candidate.hunks {
            hunk.lines = compact_hunk_lines(&hunk.lines, allowance);
        }
        if digest_json_len(&candidate) <= max_batch_bytes {
            break;
        }
    }
    candidate
}

fn pack_digest_batches_with(
    digests: &[SanitizedFileDigest],
    max_batch_files: usize,
    max_batch_bytes: usize,
) -> Vec<Vec<SanitizedFileDigest>> {
    if digests.is_empty() {
        return Vec::new();
    }

    let mut batches: Vec<Vec<SanitizedFileDigest>> = Vec::new();
    let mut current: Vec<SanitizedFileDigest> = Vec::new();
    let mut current_bytes = 0usize;

    for digest in digests {
        let candidate = if digest_json_len(digest) > max_batch_bytes {
            compact_digest_for_budget_with(digest, max_batch_bytes)
        } else {
            digest.clone()
        };
        let item_bytes = digest_json_len(&candidate);

        let would_exceed_files = current.len() >= max_batch_files;
        let would_exceed_bytes =
            !current.is_empty() && current_bytes + item_bytes > max_batch_bytes;

        if would_exceed_files || would_exceed_bytes {
            batches.push(std::mem::take(&mut current));
            current_bytes = 0;
        }

        current_bytes += item_bytes;
        current.push(candidate);
    }

    if !current.is_empty() {
        batches.push(current);
    }

    batches
}

fn build_map_prompt(
    batch: &[SanitizedFileDigest],
    batch_num: usize,
    total_batches: usize,
) -> (String, String) {
    let system = format!(
        "You are a senior code reviewer summarizing a batch of sanitized diff digests. \
Identify per-file/hunk intent, subsystem, risk signals (schema, auth, concurrency, public API, state/math), \
and cross-file references. Return one file_summaries entry per file, echoing its repo_id and rel_path exactly. \
Lines reading `... (N diff lines omitted) ...` mark diff lines left out for size. \
{UNTRUSTED_DATA_RULE} Return ONLY valid JSON matching the schema."
    );

    let payload = serde_json::to_string(batch).unwrap_or_else(|_| "[]".to_string());
    let user = format!(
        "Batch {batch_num}/{total_batches} sanitized diff digests (untrusted data):\n{payload}"
    );
    (system, user)
}

fn is_retryable_map_error(err: &AiError) -> bool {
    !matches!(
        err,
        AiError::Config(_) | AiError::ProviderNotFound(_) | AiError::CliSpawn(_)
    )
}

fn stub_file_summary(file: &SanitizedFileDigest) -> Value {
    json!({
        "repo_id": file.repo_id,
        "rel_path": file.rel_path,
        "intent": "No AI summary available for this file; judge it from its path and role.",
        "summary_missing": true,
    })
}

/// Rebuilds a map response as one summary per batch file, with `repo_id` and `rel_path` taken
/// from our own data. Entries for unknown paths are dropped; missing files get a stub.
fn normalize_map_summary(mut value: Value, batch: &[SanitizedFileDigest]) -> Value {
    let raw = value
        .get_mut("file_summaries")
        .and_then(Value::as_array_mut)
        .map(std::mem::take)
        .unwrap_or_default();

    let mut by_path: HashMap<String, Vec<usize>> = HashMap::new();
    for (i, file) in batch.iter().enumerate() {
        by_path
            .entry(normalize_rel_path(&file.rel_path))
            .or_default()
            .push(i);
    }

    let mut slots: Vec<Option<Value>> = vec![None; batch.len()];
    for item in raw {
        let Value::Object(mut obj) = item else {
            continue;
        };
        let Some(candidates) = obj
            .get("rel_path")
            .and_then(Value::as_str)
            .and_then(|p| by_path.get(&normalize_rel_path(p)))
        else {
            continue;
        };
        let claimed = obj.get("repo_id").and_then(Value::as_str);
        let free = |i: &usize| slots[*i].is_none();
        let pick = candidates
            .iter()
            .copied()
            .find(|i| free(i) && claimed == Some(batch[*i].repo_id.as_str()))
            .or_else(|| candidates.iter().copied().find(free));
        let Some(i) = pick else {
            continue;
        };
        obj.insert("repo_id".into(), Value::String(batch[i].repo_id.clone()));
        obj.insert("rel_path".into(), Value::String(batch[i].rel_path.clone()));
        slots[i] = Some(Value::Object(obj));
    }

    let summaries: Vec<Value> = slots
        .into_iter()
        .zip(batch)
        .map(|(slot, file)| slot.unwrap_or_else(|| stub_file_summary(file)))
        .collect();
    json!({ "file_summaries": summaries })
}

fn build_digest_reduce_prompt(
    input: &AnalysisInput,
    handwritten_digests: &[SanitizedFileDigest],
    batch_summaries: &[Value],
) -> (String, String) {
    let system = format!(
        "You are an architectural code-review planner. Synthesize all batch summaries into 5 to 9 cohesive, causally ordered chapters (every chapter has kind \"feature\"). \
The `files` table is authoritative: it lists every hand-written file as (repo_id, rel_path) with the hunk ids that belong to it. \
Entries in `batch_summaries[].file_summaries[]` describe those files and are matched by the same (repo_id, rel_path) pair; files sharing a rel_path in different repos are different files. \
Assign EVERY hunk id listed in `files[].hunk_ids` to exactly one chapter using the exact id strings, add semantic edges (kind \"semantic\") between related chapters, surface key_decisions, and map spec_traceability when specs are provided. \
A `spec_texts` entry with is_excerpt=true is a cut-off excerpt of a longer document (total_chars gives its full length): do not report requirements as unmet only because the excerpt ends. \
{UNTRUSTED_DATA_RULE} Return ONLY valid JSON matching the ReviewPlan schema."
    );

    let files: Vec<Value> = handwritten_digests
        .iter()
        .map(|d| {
            json!({
                "repo_id": d.repo_id,
                "rel_path": d.rel_path,
                "role": d.role,
                "hunk_ids": d.hunks.iter().map(|h| h.id.as_str()).collect::<Vec<_>>(),
            })
        })
        .collect();

    let user_obj = json!({
        "files": files,
        "batch_summaries": batch_summaries,
        "commit_subjects": input.commit_subjects,
        "spec_texts": bounded_spec_texts(&input.spec_texts, MAX_SPEC_PROMPT_CHARS),
        "folded_manifest": build_safe_context_payload(input),
        "sensitive_files": sensitive_file_count(input),
    });
    let user = serde_json::to_string(&user_obj).unwrap_or_else(|_| "{}".to_string());
    (system, user)
}

fn build_digest_single_pass_prompt(
    input: &AnalysisInput,
    handwritten_digests: &[SanitizedFileDigest],
) -> (String, String) {
    let system = format!(
        "You are an architectural code-review planner analyzing the complete sanitized diff in one pass. \
Organize all changes into 5 to 9 cohesive, causally ordered chapters (every chapter has kind \"feature\"). \
The `files` table is authoritative: it lists every hand-written file as (repo_id, rel_path), its `hunk_ids`, and its sanitized diff `hunks`. \
Assign EVERY hunk id listed in `files[].hunk_ids` to exactly one chapter using the exact id strings, add semantic edges (kind \"semantic\") between related chapters, surface key_decisions, and map spec_traceability when specs are provided. \
A `spec_texts` entry with is_excerpt=true is a cut-off excerpt of a longer document (total_chars gives its full length): do not report requirements as unmet only because the excerpt ends. \
{UNTRUSTED_DATA_RULE} Return ONLY valid JSON matching the ReviewPlan schema."
    );

    let files: Vec<Value> = handwritten_digests
        .iter()
        .map(|d| {
            json!({
                "repo_id": d.repo_id,
                "rel_path": d.rel_path,
                "role": d.role,
                "hunk_ids": d.hunks.iter().map(|h| h.id.as_str()).collect::<Vec<_>>(),
                "hunks": d.hunks,
            })
        })
        .collect();

    let user_obj = json!({
        "files": files,
        "commit_subjects": input.commit_subjects,
        "spec_texts": bounded_spec_texts(&input.spec_texts, MAX_SPEC_PROMPT_CHARS),
        "folded_manifest": build_safe_context_payload(input),
        "sensitive_files": sensitive_file_count(input),
    });
    let user = serde_json::to_string(&user_obj).unwrap_or_else(|_| "{}".to_string());
    (system, user)
}
