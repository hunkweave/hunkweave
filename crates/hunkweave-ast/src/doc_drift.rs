//! Deterministic, 0-LLM-token documentation drift checker (NR-016 Phase 2).
//!
//! Scans Markdown docs (`AGENTS.md`, `CLAUDE.md`, `docs/**`, and `.hunkweave.toml`
//! entries) for backticked repository file paths and symbol names, verifying them
//! against disk and the incremental SQLite symbol index before any LLM call.

use std::collections::HashSet;
use std::fs;
use std::path::Path;

use hunkweave_core::noise::is_sensitive_path;
use hunkweave_core::store::{RepoIndexStats, StateStore};
use hunkweave_core::types::CoreError;
use serde::{Deserialize, Serialize};

use crate::index::normalize_repo_key;

const MAX_DRIFT_FINDINGS: usize = 50;

/// One confirmed documentation drift finding detected deterministically (0 LLM tokens).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DocDriftFinding {
    pub doc_path: String,
    pub line: usize,
    /// `"missing_file"` or `"missing_symbol"`.
    pub kind: String,
    pub reference: String,
    pub detail: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggestion: Option<String>,
}

/// Result of deterministic doc drift verification against the live SQLite symbol index.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct DocDriftReport {
    pub checked_docs: usize,
    pub verified_refs: usize,
    pub findings: Vec<DocDriftFinding>,
    pub llm_tokens_used: usize,
    pub index_stats: RepoIndexStats,
}

/// Verifies backticked file paths and symbol references inside `doc_paths` against
/// `repo_root` and `store`'s SQLite index with **0 LLM tokens**.
pub fn check_doc_drift(
    store: &StateStore,
    repo_root: &Path,
    doc_paths: &[String],
) -> Result<DocDriftReport, CoreError> {
    let repo_key = normalize_repo_key(repo_root);
    let index_stats = store.repo_index_stats(&repo_key)?;
    let mut checked_docs = 0usize;
    let mut verified_refs = 0usize;
    let mut findings = Vec::new();
    let mut seen_findings = HashSet::new();

    for rel_doc in doc_paths {
        if is_sensitive_path(rel_doc, &[]) {
            continue;
        }
        let abs = repo_root.join(rel_doc);
        let Ok(raw) = fs::read_to_string(&abs) else {
            continue;
        };
        checked_docs += 1;
        let mut in_fence = false;

        for (idx, line) in raw.lines().enumerate() {
            let trimmed = line.trim_start();
            if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
                in_fence = !in_fence;
                continue;
            }
            if in_fence {
                continue;
            }
            let line_no = idx + 1;
            for span in extract_inline_backticks(line) {
                if findings.len() >= MAX_DRIFT_FINDINGS {
                    break;
                }
                let token = span.trim();
                if token.is_empty() || token.contains(' ') || token.starts_with("http") {
                    continue;
                }

                // 1) Repo-relative file path check (must contain `/` and a known source/doc ext).
                if let Some(clean_path) = as_checkable_repo_path(token) {
                    if repo_root.join(clean_path).exists()
                        || store.has_indexed_file(&repo_key, clean_path)?
                    {
                        verified_refs += 1;
                    } else if seen_findings.insert((rel_doc.clone(), clean_path.to_string())) {
                        findings.push(DocDriftFinding {
                            doc_path: rel_doc.clone(),
                            line: line_no,
                            kind: "missing_file".to_string(),
                            reference: clean_path.to_string(),
                            detail: format!(
                                "References `{clean_path}`, which does not exist in the repository."
                            ),
                            suggestion: None,
                        });
                    }
                    continue;
                }

                // 2) Code symbol check (only when index has definitions to check against).
                if index_stats.total_defs == 0 {
                    continue;
                }
                if let Some(symbol) = as_checkable_symbol(token) {
                    if store.has_indexed_symbol(&repo_key, symbol)? {
                        verified_refs += 1;
                    } else if seen_findings.insert((rel_doc.clone(), symbol.to_string())) {
                        findings.push(DocDriftFinding {
                            doc_path: rel_doc.clone(),
                            line: line_no,
                            kind: "missing_symbol".to_string(),
                            reference: symbol.to_string(),
                            detail: format!(
                                "References `{symbol}`, which is not defined in any indexed source file."
                            ),
                            suggestion: None,
                        });
                    }
                }
            }
        }
    }

    Ok(DocDriftReport {
        checked_docs,
        verified_refs,
        findings,
        llm_tokens_used: 0,
        index_stats,
    })
}

fn extract_inline_backticks(line: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'`' {
            let start = i + 1;
            let mut j = start;
            while j < bytes.len() && bytes[j] != b'`' {
                j += 1;
            }
            if j < bytes.len() && j > start {
                out.push(&line[start..j]);
            }
            i = j + 1;
        } else {
            i += 1;
        }
    }
    out
}

fn as_checkable_repo_path(token: &str) -> Option<&str> {
    let stripped = token
        .trim_start_matches("./")
        .split('#')
        .next()
        .unwrap_or(token)
        .split(':')
        .next()
        .unwrap_or(token);
    if !stripped.contains('/') || stripped.starts_with('/') || stripped.contains('*') {
        return None;
    }
    // Skip API route paths like `/api/r/...` or `api/start` (no extension) or placeholders `<id>`.
    if stripped.contains('<') || stripped.contains('{') || stripped.contains("..") {
        return None;
    }
    let ext = Path::new(stripped)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)?;
    if matches!(
        ext.as_str(),
        "rs" | "ts" | "tsx" | "js" | "jsx" | "py" | "go" | "java" | "kt" | "c" | "cpp" | "h"
            | "hpp" | "md" | "toml" | "json" | "yaml" | "yml"
    ) {
        Some(stripped)
    } else {
        None
    }
}

fn as_checkable_symbol(token: &str) -> Option<&str> {
    // Strip trailing `()` and take the final segment after `::`.
    let no_call = token.strip_suffix("()").unwrap_or(token);
    let sym = no_call.rsplit("::").next().unwrap_or(no_call);
    if sym.len() < 5 || !sym.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return None;
    }
    let first = sym.chars().next()?;
    // Check either snake_case identifiers with `_` (excluding ALL_CAPS env vars) or CamelCase/PascalCase types with >= 2 uppercase letters.
    let is_snake_fn = first.is_ascii_lowercase()
        && sym.contains('_')
        && !sym.ends_with('_')
        && sym.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_');
    let upper_count = sym.chars().filter(|c| c.is_ascii_uppercase()).count();
    let has_lower = sym.chars().any(|c| c.is_ascii_lowercase());
    let is_pascal_type = first.is_ascii_uppercase() && upper_count >= 2 && has_lower;
    let is_explicit_call = token.ends_with("()") && first.is_ascii_alphabetic();

    if is_snake_fn || is_pascal_type || is_explicit_call {
        Some(sym)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index::sync_repo_index;

    #[test]
    fn detects_missing_file_and_symbol_with_zero_llm_tokens() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = StateStore::open(&dir.path().join("state.db")).expect("store");
        let repo = dir.path().join("repo");
        fs::create_dir_all(repo.join("src")).unwrap();
        fs::write(
            repo.join("src/auth.rs"),
            "pub struct TokenVault {}\npub fn rotate_token() {}\n",
        )
        .unwrap();
        fs::write(
            repo.join("AGENTS.md"),
            "See `src/auth.rs` for `TokenVault` and `rotate_token()`.\n\
             Legacy path `src/old_auth.rs` used `GhostPicker`.\n\
             ```rs\nlet _ = `IgnoredInFence`;\n```\n",
        )
        .unwrap();

        sync_repo_index(&store, &repo, &[]).expect("sync");
        let report =
            check_doc_drift(&store, &repo, &["AGENTS.md".to_string()]).expect("drift report");

        assert_eq!(report.checked_docs, 1);
        assert_eq!(report.verified_refs, 3);
        assert_eq!(report.llm_tokens_used, 0);
        assert_eq!(report.findings.len(), 2);
        assert_eq!(report.findings[0].kind, "missing_file");
        assert_eq!(report.findings[0].reference, "src/old_auth.rs");
        assert_eq!(report.findings[1].kind, "missing_symbol");
        assert_eq!(report.findings[1].reference, "GhostPicker");
    }
}
