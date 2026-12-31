//! Persistent incremental SQLite codebase indexer (NR-016 Phase 2).
//!
//! Content-addressed by `(repo_root, rel_path, blake3_hash)` so only new/changed
//! files are re-parsed and vanished files are pruned cleanly. Uses tree-sitter for
//! Rust/TS/JS and structural declaration/import extractors for Python, Go, Java,
//! Kotlin, and C/C++ with zero new crate dependencies.

use std::collections::HashSet;
use std::fs;
use std::path::Path;
use std::time::Instant;

use hunkweave_core::noise::{
    contains_sensitive_content, is_sensitive_path, redact_sensitive_content,
};
use hunkweave_core::store::{
    IndexedFileInput, IndexedSymbolDef, IndexedSymbolRef, StateStore, blake3_hex,
};
use hunkweave_core::types::CoreError;
use serde::{Deserialize, Serialize};

use crate::hydrate::extract_referenced_identifiers;
use crate::{detect_language, normalize_rel_path, parse_source, walk_source_files};

const MAX_INDEX_FILES: usize = 10_000;
const MAX_FTS_CONTENT_CHARS: usize = 16_000;
const MAX_REFS_PER_FILE: usize = 250;
const MAX_DEF_SNIPPET_CHARS: usize = 400;

/// Summary report returned after an incremental repository index sync.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct IndexSyncReport {
    pub total_files: usize,
    pub reparsed_files: usize,
    pub cached_files: usize,
    pub removed_files: usize,
    pub total_defs: usize,
    pub total_refs: usize,
    pub languages: Vec<String>,
    pub elapsed_ms: u64,
}

/// Incrementally synchronizes `repo_root`'s source files into `store`'s SQLite index.
pub fn sync_repo_index(
    store: &StateStore,
    repo_root: &Path,
    exclude_globs: &[String],
) -> Result<IndexSyncReport, CoreError> {
    let started = Instant::now();
    let repo_key = normalize_repo_key(repo_root);
    let existing_hashes = store.load_indexed_file_hashes(&repo_key)?;

    let mut abs_files = Vec::new();
    walk_source_files(repo_root, repo_root, &mut abs_files, MAX_INDEX_FILES);
    abs_files.sort();

    let mut live_paths = HashSet::new();
    let mut reparsed_files = 0usize;
    let mut cached_files = 0usize;

    for abs_path in abs_files {
        let Ok(rel_raw) = abs_path.strip_prefix(repo_root) else {
            continue;
        };
        let rel = normalize_rel_path(&rel_raw.to_string_lossy());
        if is_sensitive_path(&rel, &[]) || matches_exclude_glob(&rel, exclude_globs) {
            continue;
        }
        let Ok(bytes) = fs::read(&abs_path) else {
            continue;
        };
        let hash = blake3_hex(&bytes);
        live_paths.insert(rel.clone());

        if existing_hashes.get(&rel).map(String::as_str) == Some(hash.as_str()) {
            cached_files += 1;
            continue;
        }

        let Ok(content) = String::from_utf8(bytes) else {
            continue;
        };
        // Never persist raw private keys or secret tokens into SQLite FTS.
        if contains_sensitive_content(&content) {
            let redacted = redact_sensitive_content(&content);
            let input = build_indexed_file(&rel, hash, content.len() as u64, &redacted);
            store.replace_indexed_file(&repo_key, &input)?;
        } else {
            let input = build_indexed_file(&rel, hash, content.len() as u64, &content);
            store.replace_indexed_file(&repo_key, &input)?;
        }
        reparsed_files += 1;
    }

    let removed_paths: Vec<String> = existing_hashes
        .keys()
        .filter(|path| !live_paths.contains(*path))
        .cloned()
        .collect();
    let removed_files = removed_paths.len();
    if !removed_paths.is_empty() {
        store.remove_indexed_files(&repo_key, &removed_paths)?;
    }

    let stats = store.repo_index_stats(&repo_key)?;
    Ok(IndexSyncReport {
        total_files: stats.total_files,
        reparsed_files,
        cached_files,
        removed_files,
        total_defs: stats.total_defs,
        total_refs: stats.total_refs,
        languages: stats.languages,
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

/// Canonical string key used to partition SQLite index tables by repository root.
pub fn normalize_repo_key(repo_root: &Path) -> String {
    let resolved = fs::canonicalize(repo_root).unwrap_or_else(|_| repo_root.to_path_buf());
    resolved.to_string_lossy().replace('\\', "/")
}

fn build_indexed_file(
    rel_path: &str,
    blake3_hash: String,
    size_bytes: u64,
    content: &str,
) -> IndexedFileInput {
    let lang = lang_label_for_path(rel_path).to_string();
    let lines: Vec<&str> = content.lines().collect();
    let mut defs = Vec::new();
    let mut imports = Vec::new();

    if let Some(ts_lang) = detect_language(rel_path) {
        let parsed = parse_source(content, ts_lang);
        for sym in parsed.symbols {
            let (kind, name) = parse_def_label(&sym.label);
            if kind == "impl" || kind == "mod" || name.len() < 2 {
                continue;
            }
            let start = sym.start_line.max(1);
            let end = sym.end_line.max(start);
            let snippet = lines
                .get(start - 1)
                .map(|l| clip_chars(l.trim(), MAX_DEF_SNIPPET_CHARS))
                .unwrap_or_default();
            defs.push(IndexedSymbolDef {
                name,
                kind,
                start_line: start,
                end_line: end,
                snippet,
            });
        }
        for imp in parsed.imports {
            imports.push(imp.spec);
        }
    } else {
        extract_structural_defs_and_imports(&lines, &lang, &mut defs, &mut imports);
    }

    let def_names_by_line: std::collections::HashMap<usize, HashSet<&str>> = {
        let mut m: std::collections::HashMap<usize, HashSet<&str>> = std::collections::HashMap::new();
        for d in &defs {
            m.entry(d.start_line).or_default().insert(d.name.as_str());
        }
        m
    };
    let mut refs = Vec::new();
    let mut seen_ref = HashSet::new();
    for (idx, line) in lines.iter().enumerate() {
        if refs.len() >= MAX_REFS_PER_FILE {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with("//")
            || trimmed.starts_with('#')
            || trimmed.starts_with("/*")
        {
            continue;
        }
        let line_no = idx + 1;
        let line_defs = def_names_by_line.get(&line_no);
        for ident in extract_referenced_identifiers(trimmed, 8) {
            if line_defs.is_some_and(|set| set.contains(ident.as_str())) {
                continue;
            }
            if seen_ref.insert((line_no, ident.clone())) {
                refs.push(IndexedSymbolRef {
                    rel_path: rel_path.to_string(),
                    line: line_no,
                    symbol: ident,
                    snippet: clip_chars(trimmed, 180),
                });
                if refs.len() >= MAX_REFS_PER_FILE {
                    break;
                }
            }
        }
    }

    let fts_content = clip_chars(content, MAX_FTS_CONTENT_CHARS);
    IndexedFileInput {
        rel_path: rel_path.to_string(),
        blake3_hash,
        lang,
        size_bytes,
        defs,
        refs,
        imports,
        fts_content,
    }
}

fn lang_label_for_path(rel_path: &str) -> &'static str {
    let ext = Path::new(rel_path)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    match ext.as_str() {
        "rs" => "rust",
        "ts" | "tsx" | "mts" | "cts" => "typescript",
        "js" | "jsx" | "mjs" | "cjs" => "javascript",
        "py" => "python",
        "go" => "go",
        "java" => "java",
        "kt" => "kotlin",
        "c" | "cc" | "cpp" | "h" | "hpp" => "c/c++",
        "cs" => "csharp",
        "rb" => "ruby",
        "php" => "php",
        "swift" => "swift",
        "sql" => "sql",
        _ => "other",
    }
}

fn parse_def_label(label: &str) -> (String, String) {
    let trimmed = label.trim();
    if let Some((first, rest)) = trimmed.split_once(' ') {
        let kind = match first {
            "fn" | "function" | "method" => "fn",
            "struct" | "class" | "interface" | "type" | "enum" | "trait" | "const" | "impl"
            | "mod" => first,
            _ => "sym",
        };
        let name = rest
            .trim()
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
            .next()
            .unwrap_or("");
        return (kind.to_string(), name.to_string());
    }
    let clean = trimmed
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .next()
        .unwrap_or("");
    ("sym".to_string(), clean.to_string())
}

fn extract_structural_defs_and_imports(
    lines: &[&str],
    lang: &str,
    defs: &mut Vec<IndexedSymbolDef>,
    imports: &mut Vec<String>,
) {
    for (idx, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        let line_no = idx + 1;

        // Imports
        if lang == "python" {
            if let Some(rest) = trimmed.strip_prefix("from ") {
                if let Some((module, _)) = rest.split_once(" import ") {
                    imports.push(module.trim().to_string());
                }
            } else if let Some(rest) = trimmed.strip_prefix("import ") {
                imports.push(rest.trim().to_string());
            }
        } else if lang == "c/c++" {
            if let Some(rest) = trimmed.strip_prefix("#include ") {
                imports.push(rest.trim().to_string());
            }
        } else if matches!(lang, "go" | "java" | "kotlin")
            && let Some(rest) = trimmed.strip_prefix("import ")
        {
            imports.push(rest.trim().trim_matches('"').to_string());
        }

        // Definitions
        let candidates: &[(&str, &str)] = match lang {
            "python" => &[("def ", "fn"), ("async def ", "fn"), ("class ", "class")],
            "go" => &[("func ", "fn"), ("type ", "type")],
            "kotlin" => &[
                ("fun ", "fn"),
                ("class ", "class"),
                ("data class ", "class"),
                ("interface ", "interface"),
                ("object ", "class"),
            ],
            "java" | "csharp" => &[
                ("class ", "class"),
                ("public class ", "class"),
                ("interface ", "interface"),
                ("public interface ", "interface"),
                ("enum ", "enum"),
                ("record ", "struct"),
            ],
            "c/c++" => &[
                ("struct ", "struct"),
                ("class ", "class"),
                ("enum ", "enum"),
                ("typedef ", "type"),
            ],
            _ => &[("def ", "fn"), ("class ", "class"), ("func ", "fn")],
        };

        for (prefix, kind) in candidates {
            if let Some(rest) = trimmed.strip_prefix(prefix) {
                let ident_src = if *prefix == "func " && rest.starts_with('(') {
                    rest.split_once(')')
                        .map(|(_, after)| after.trim_start())
                        .unwrap_or(rest)
                } else {
                    rest
                };
                let name: String = ident_src
                    .chars()
                    .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                    .collect();
                if name.len() >= 2 {
                    defs.push(IndexedSymbolDef {
                        name,
                        kind: (*kind).to_string(),
                        start_line: line_no,
                        end_line: line_no,
                        snippet: clip_chars(trimmed, MAX_DEF_SNIPPET_CHARS),
                    });
                    break;
                }
            }
        }
    }
}

fn clip_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    text.chars().take(max_chars).collect()
}

fn matches_exclude_glob(rel_path: &str, globs: &[String]) -> bool {
    let base = rel_path.rsplit('/').next().unwrap_or(rel_path);
    let mut excluded = false;
    for raw in globs {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.starts_with('@') {
            continue;
        }
        let (neg, pat) = if let Some(rest) = trimmed.strip_prefix('!') {
            (true, rest.trim())
        } else {
            (false, trimmed)
        };
        let norm = pat.strip_prefix('/').unwrap_or(pat);
        if norm.is_empty() {
            continue;
        }
        let hit = if norm.contains('/') {
            simple_match(norm, rel_path)
        } else {
            simple_match(norm, base) || simple_match(norm, rel_path)
        };
        if hit {
            excluded = !neg;
        }
    }
    excluded
}

fn simple_match(pattern: &str, text: &str) -> bool {
    let p = pattern.as_bytes();
    let t = text.as_bytes();
    fn rec(p: &[u8], t: &[u8], pi: usize, ti: usize) -> bool {
        if pi == p.len() {
            return ti == t.len();
        }
        if p[pi] == b'*' {
            if pi + 1 < p.len() && p[pi + 1] == b'*' {
                let next_pi = if pi + 2 < p.len() && p[pi + 2] == b'/' {
                    pi + 3
                } else {
                    pi + 2
                };
                return (ti..=t.len()).any(|k| rec(p, t, next_pi, k));
            }
            for k in ti..=t.len() {
                if k > ti && t[k - 1] == b'/' {
                    break;
                }
                if rec(p, t, pi + 1, k) {
                    return true;
                }
            }
            return false;
        }
        ti < t.len() && (p[pi] == b'?' || p[pi] == t[ti]) && rec(p, t, pi + 1, ti + 1)
    }
    rec(p, t, 0, 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn syncs_incrementally_across_rust_python_and_go_and_skips_sensitive() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = StateStore::open(&dir.path().join("state.db")).expect("store");
        let repo = dir.path().join("repo");
        fs::create_dir_all(repo.join("src")).unwrap();
        fs::write(
            repo.join("src/auth.rs"),
            "pub fn rotate_token() -> bool { true }\n",
        )
        .unwrap();
        fs::write(
            repo.join("src/worker.py"),
            "import os\ndef run_worker():\n    return rotate_token()\n",
        )
        .unwrap();
        fs::write(
            repo.join("src/api.go"),
            "package api\nfunc (s *Server) HandleSync() {}\n",
        )
        .unwrap();
        fs::write(repo.join("src/secrets.rs"), "pub fn secret_key() {}\n").unwrap();

        let first = sync_repo_index(&store, &repo, &[]).expect("first sync");
        assert_eq!(first.total_files, 3);
        assert_eq!(first.reparsed_files, 3);
        assert_eq!(first.cached_files, 0);
        assert!(first.languages.contains(&"rust".to_string()));
        assert!(first.languages.contains(&"python".to_string()));
        assert!(first.languages.contains(&"go".to_string()));

        let repo_key = normalize_repo_key(&repo);
        assert!(store.has_indexed_symbol(&repo_key, "rotate_token").unwrap());
        assert!(store.has_indexed_symbol(&repo_key, "run_worker").unwrap());
        assert!(store.has_indexed_symbol(&repo_key, "HandleSync").unwrap());
        assert!(!store.has_indexed_symbol(&repo_key, "secret_key").unwrap());

        // Second run with no changes reuses all cached hashes.
        let second = sync_repo_index(&store, &repo, &[]).expect("second sync");
        assert_eq!(second.reparsed_files, 0);
        assert_eq!(second.cached_files, 3);

        // Removing a file prunes it cleanly.
        fs::remove_file(repo.join("src/api.go")).unwrap();
        let third = sync_repo_index(&store, &repo, &[]).expect("third sync");
        assert_eq!(third.removed_files, 1);
        assert_eq!(third.total_files, 2);
        assert!(!store.has_indexed_symbol(&repo_key, "HandleSync").unwrap());
    }
}
