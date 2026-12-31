//! Cross-file AST symbol hydration for Explain, Ask, and File Summary prompts.
//!
//! Resolves out-of-diff callee/type definitions locally via tree-sitter (Rust, TS/JS)
//! with a lightweight declaration matcher for other languages, enforcing sensitive-path
//! and secret-redaction guards plus an explicit token budget.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

use hunkweave_core::noise::{
    contains_sensitive_content, is_sensitive_path, redact_sensitive_content,
};
use serde::{Deserialize, Serialize};

use crate::{detect_language, normalize_rel_path, parse_source, walk_source_files};

pub const DEFAULT_HYDRATE_BUDGET_TOKENS: usize = 1_200;
const MAX_AUTO_HYDRATED_SYMBOLS: usize = 6;
const MAX_HYDRATE_SCAN_FILES: usize = 1_500;
const MAX_SNIPPET_LINES: usize = 20;
const MAX_SNIPPET_CHARS: usize = 1_200;
const MAX_DOC_COMMENT_LINES: usize = 5;

/// One hydrated external symbol definition returned by local AST lookup.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HydratedSymbol {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub file_path: String,
    pub start_line: usize,
    pub end_line: usize,
    /// Origin tag: `"ast"` for local tree-sitter / heuristic lookup, `"ide"` for LSP/PSI.
    pub source: String,
    pub snippet: String,
    #[serde(default)]
    pub est_tokens: usize,
}

/// Bounded hydration result returned to callers.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct HydrateContextResult {
    pub symbols: Vec<HydratedSymbol>,
    pub skipped_sensitive: usize,
    pub budget_tokens: usize,
    pub used_tokens: usize,
}

/// Rough deterministic token estimate (~4 chars/token) used for budget capping.
pub fn estimate_tokens(text: &str) -> usize {
    let chars = text.chars().count();
    chars.div_ceil(4).max(1)
}

/// Extracts candidate function/method call names (`ident(`) and PascalCase type names
/// from a selected code snippet, filtering out keywords and common built-ins.
pub fn extract_referenced_identifiers(selected_text: &str, max_candidates: usize) -> Vec<String> {
    if max_candidates == 0 {
        return Vec::new();
    }
    let bytes = selected_text.as_bytes();
    let len = bytes.len();
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut i = 0usize;

    while i < len && out.len() < max_candidates {
        let b = bytes[i];
        if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            i += 1;
            while i < len && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            let ident = &selected_text[start..i];
            if ident.len() < 3 || is_ignored_ident(ident) {
                continue;
            }
            // Skip identifiers immediately preceded by a dot? Keep method calls like `store.rotate_token(`.
            // Check if followed by `(` (ignoring spaces) or PascalCase type reference.
            let mut j = i;
            while j < len && bytes[j] == b' ' {
                j += 1;
            }
            let is_call = j < len && bytes[j] == b'(';
            let is_macro_call = j < len && bytes[j] == b'!';
            let is_pascal_type = is_pascal_case(ident);
            if (is_call || is_pascal_type) && !is_macro_call {
                // Skip simple self-declaration headers like `fn foo(` or `pub async fn foo(`
                let prefix = selected_text[..start].trim_end();
                if prefix.ends_with("fn")
                    || prefix.ends_with("function")
                    || prefix.ends_with("def")
                    || prefix.ends_with("class")
                    || prefix.ends_with("struct")
                    || prefix.ends_with("enum")
                    || prefix.ends_with("trait")
                    || prefix.ends_with("interface")
                    || prefix.ends_with("type")
                {
                    continue;
                }
                if seen.insert(ident.to_string()) {
                    out.push(ident.to_string());
                }
            }
        } else {
            // Skip string literals/comments conservatively so prose words don't flood candidates.
            if b == b'"' || b == b'\'' {
                let quote = b;
                i += 1;
                while i < len {
                    if bytes[i] == b'\\' {
                        i = (i + 2).min(len);
                        continue;
                    }
                    if bytes[i] == quote {
                        i += 1;
                        break;
                    }
                    i += 1;
                }
                continue;
            }
            if b == b'/' && i + 1 < len && bytes[i + 1] == b'/' {
                while i < len && bytes[i] != b'\n' {
                    i += 1;
                }
                continue;
            }
            i += 1;
        }
    }

    out
}

fn is_pascal_case(s: &str) -> bool {
    let mut chars = s.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_uppercase() {
        return false;
    }
    // Reject ALL_CAPS constants like `MAX_CHARS` or `OK`.
    chars.any(|c| c.is_ascii_lowercase())
}

fn is_ignored_ident(ident: &str) -> bool {
    matches!(
        ident,
        // Control flow & keywords
        "if" | "for" | "while" | "match" | "loop" | "return" | "let" | "mut" | "pub"
            | "use" | "mod" | "impl" | "where" | "async" | "await" | "move" | "ref"
            | "const" | "static" | "unsafe" | "extern" | "type" | "struct" | "enum"
            | "trait" | "fn" | "self" | "Self" | "super" | "crate" | "true" | "false"
            | "else" | "break" | "continue" | "try" | "catch" | "finally" | "throw"
            | "new" | "switch" | "case" | "default" | "typeof" | "instanceof" | "void"
            | "delete" | "export" | "import" | "from" | "class" | "extends" | "implements"
            | "interface" | "function" | "def" | "elif" | "except" | "with" | "lambda"
            | "pass" | "yield" | "func" | "defer" | "chan" | "select" | "range" | "sizeof"
            // Common Rust / TS / JS / Python / Go built-in types & helpers
            | "Option" | "Result" | "Some" | "None" | "Ok" | "Err" | "Vec" | "String"
            | "str" | "Box" | "Arc" | "Rc" | "Mutex" | "RwLock" | "RefCell" | "Cell"
            | "HashMap" | "HashSet" | "BTreeMap" | "BTreeSet" | "Path" | "PathBuf"
            | "Cow" | "Pin" | "Future" | "Iterator" | "Clone" | "Copy" | "Debug"
            | "Default" | "Display" | "Serialize" | "Deserialize" | "Send" | "Sync"
            | "Sized" | "Drop" | "From" | "Into" | "AsRef" | "Deref" | "PartialEq"
            | "Eq" | "PartialOrd" | "Ord" | "Hash" | "Error" | "Value" | "Json"
            | "State" | "Query" | "Header" | "Response" | "Request" | "Promise"
            | "Array" | "Object" | "Map" | "Set" | "Date" | "RegExp" | "Number"
            | "Boolean" | "Symbol" | "Record" | "Partial" | "Required" | "Pick" | "Omit"
            | "Readonly" | "React" | "ReactNode" | "HTMLElement" | "Event" | "AbortController"
            | "URLSearchParams" | "Headers" | "console" | "JSON" | "Math" | "window"
            | "document" | "setTimeout" | "clearTimeout" | "setInterval" | "clearInterval"
            | "fetch" | "parseInt" | "parseFloat" | "encodeURIComponent" | "decodeURIComponent"
            | "expect" | "unwrap" | "unwrap_or" | "unwrap_or_else" | "unwrap_or_default"
            | "clone" | "to_string" | "to_owned" | "as_str" | "as_ref" | "as_deref"
            | "as_slice" | "is_empty" | "is_some" | "is_none" | "is_ok" | "is_err"
            | "len" | "iter" | "into_iter" | "collect" | "map" | "filter" | "and_then"
            | "or_else" | "map_err" | "ok_or" | "ok_or_else" | "flat_map" | "filter_map"
            | "find" | "any" | "all" | "fold" | "push" | "pop" | "insert" | "remove"
            | "get" | "entry" | "contains" | "starts_with" | "ends_with" | "trim"
            | "split" | "join" | "replace" | "format" | "writeln" | "write" | "read"
            | "from_str" | "try_from" | "try_into" | "into" | "min" | "max" | "clamp"
            | "saturating_sub" | "saturating_add" | "chars" | "bytes" | "lines" | "take"
            | "skip" | "enumerate" | "zip" | "sort" | "sort_by" | "dedup" | "retain"
            | "useState" | "useEffect" | "useCallback" | "useMemo" | "useRef"
    )
}

/// Resolves candidate symbols across `repo_root` via local tree-sitter AST + fallback matching.
/// Skips `current_file`, sensitive paths, and `exclude_globs`; caps results at `budget_tokens`.
pub fn hydrate_symbols_ast(
    repo_root: &Path,
    current_file: &str,
    candidates: &[String],
    exclude_globs: &[String],
    budget_tokens: usize,
) -> HydrateContextResult {
    let budget = if budget_tokens == 0 {
        DEFAULT_HYDRATE_BUDGET_TOKENS
    } else {
        budget_tokens
    };
    let wanted: Vec<String> = candidates
        .iter()
        .map(|s| s.trim())
        .filter(|s| s.len() >= 3)
        .map(str::to_string)
        .collect();
    if wanted.is_empty() {
        return HydrateContextResult {
            budget_tokens: budget,
            ..Default::default()
        };
    }

    let current_norm = normalize_rel_path(current_file);
    let mut abs_files = Vec::new();
    walk_source_files(repo_root, repo_root, &mut abs_files, MAX_HYDRATE_SCAN_FILES);
    abs_files.sort();

    let wanted_set: HashSet<&str> = wanted.iter().map(String::as_str).collect();
    let mut found_by_name: HashMap<String, HydratedSymbol> = HashMap::new();
    let mut skipped_sensitive = 0usize;

    for abs_path in abs_files {
        if found_by_name.len() >= wanted_set.len() {
            break;
        }
        let Ok(rel_raw) = abs_path.strip_prefix(repo_root) else {
            continue;
        };
        let rel = normalize_rel_path(&rel_raw.to_string_lossy());
        if rel == current_norm {
            continue;
        }
        if is_sensitive_path(&rel, &[]) {
            // Only count as skipped if filename/path could plausibly be referenced (or skip cleanly).
            skipped_sensitive += 1;
            continue;
        }
        if matches_any_simple_glob(&rel, exclude_globs) {
            continue;
        }
        let Ok(content) = fs::read_to_string(&abs_path) else {
            continue;
        };
        // Fast substring pre-check before invoking tree-sitter.
        if !wanted.iter().any(|name| content.contains(name.as_str())) {
            continue;
        }
        let lines: Vec<&str> = content.lines().collect();
        let defs = extract_definitions_for_file(&rel, &content, &lines);
        for def in defs {
            if !wanted_set.contains(def.name.as_str()) || found_by_name.contains_key(&def.name) {
                continue;
            }
            if contains_sensitive_content(&def.snippet) {
                skipped_sensitive += 1;
                continue;
            }
            found_by_name.insert(def.name.clone(), def);
        }
    }

    // Preserve candidate encounter order and enforce budget + count cap.
    let mut symbols = Vec::new();
    let mut used_tokens = 0usize;
    let mut seen_ids = HashSet::new();
    for name in &wanted {
        if symbols.len() >= MAX_AUTO_HYDRATED_SYMBOLS {
            break;
        }
        let Some(sym) = found_by_name.remove(name) else {
            continue;
        };
        if !seen_ids.insert(sym.id.clone()) {
            continue;
        }
        if used_tokens + sym.est_tokens > budget && !symbols.is_empty() {
            continue;
        }
        used_tokens += sym.est_tokens;
        symbols.push(sym);
    }

    HydrateContextResult {
        symbols,
        skipped_sensitive,
        budget_tokens: budget,
        used_tokens,
    }
}

/// Resolves a user-requested 2-hop symbol lookup (supports `Type::method` or bare `symbol_name`).
pub fn lookup_symbol_definition_ast(
    repo_root: &Path,
    symbol_query: &str,
    exclude_globs: &[String],
) -> HydrateContextResult {
    let trimmed = symbol_query.trim();
    if trimmed.is_empty() {
        return HydrateContextResult {
            budget_tokens: DEFAULT_HYDRATE_BUDGET_TOKENS,
            ..Default::default()
        };
    }

    let (qualifier, target_name) = if let Some((left, right)) = trimmed.rsplit_once("::") {
        (Some(left.trim()), right.trim())
    } else if let Some((left, right)) = trimmed.rsplit_once('.') {
        (Some(left.trim()), right.trim())
    } else {
        (None, trimmed)
    };
    if target_name.len() < 2 {
        return HydrateContextResult {
            budget_tokens: DEFAULT_HYDRATE_BUDGET_TOKENS,
            ..Default::default()
        };
    }

    let mut abs_files = Vec::new();
    walk_source_files(repo_root, repo_root, &mut abs_files, MAX_HYDRATE_SCAN_FILES);
    abs_files.sort();

    let mut skipped_sensitive = 0usize;
    let mut best_fallback: Option<HydratedSymbol> = None;

    for abs_path in abs_files {
        let Ok(rel_raw) = abs_path.strip_prefix(repo_root) else {
            continue;
        };
        let rel = normalize_rel_path(&rel_raw.to_string_lossy());
        if is_sensitive_path(&rel, &[]) {
            skipped_sensitive += 1;
            continue;
        }
        if matches_any_simple_glob(&rel, exclude_globs) {
            continue;
        }
        let Ok(content) = fs::read_to_string(&abs_path) else {
            continue;
        };
        if !content.contains(target_name) {
            continue;
        }
        let lines: Vec<&str> = content.lines().collect();
        let defs = extract_definitions_for_file(&rel, &content, &lines);
        for def in defs {
            if def.name != target_name {
                continue;
            }
            if contains_sensitive_content(&def.snippet) {
                skipped_sensitive += 1;
                continue;
            }
            let qualifier_match = qualifier
                .map(|q| {
                    let q_lower = q.to_ascii_lowercase();
                    rel.to_ascii_lowercase().contains(&q_lower)
                        || content.contains(&format!("impl {q}"))
                        || content.contains(&format!("impl<{q}"))
                        || content.contains(&format!("class {q}"))
                })
                .unwrap_or(true);
            if qualifier_match {
                let used = def.est_tokens;
                return HydrateContextResult {
                    symbols: vec![def],
                    skipped_sensitive,
                    budget_tokens: DEFAULT_HYDRATE_BUDGET_TOKENS,
                    used_tokens: used,
                };
            }
            if best_fallback.is_none() {
                best_fallback = Some(def);
            }
        }
    }

    if let Some(sym) = best_fallback {
        let used = sym.est_tokens;
        HydrateContextResult {
            symbols: vec![sym],
            skipped_sensitive,
            budget_tokens: DEFAULT_HYDRATE_BUDGET_TOKENS,
            used_tokens: used,
        }
    } else {
        HydrateContextResult {
            symbols: Vec::new(),
            skipped_sensitive,
            budget_tokens: DEFAULT_HYDRATE_BUDGET_TOKENS,
            used_tokens: 0,
        }
    }
}

fn extract_definitions_for_file(
    rel_path: &str,
    content: &str,
    lines: &[&str],
) -> Vec<HydratedSymbol> {
    let mut out = Vec::new();
    if let Some(lang) = detect_language(rel_path) {
        let parsed = parse_source(content, lang);
        for sym in parsed.symbols {
            let (kind, name) = parse_symbol_label(&sym.label);
            if kind == "impl" || kind == "mod" || name.len() < 2 {
                continue;
            }
            let start_line = sym.start_line.max(1);
            let end_line = sym.end_line.max(start_line);
            let snippet = build_snippet(lines, start_line, end_line);
            let est_tokens = estimate_tokens(&snippet);
            out.push(HydratedSymbol {
                id: format!("ast:{rel_path}:{start_line}:{name}"),
                name,
                kind,
                file_path: rel_path.to_string(),
                start_line,
                end_line,
                source: "ast".to_string(),
                snippet,
                est_tokens,
            });
        }
        if !out.is_empty() {
            return out;
        }
    }

    // Lightweight fallback declaration scan for Python, Go, Java/Kotlin, etc.
    for (idx, line) in lines.iter().enumerate() {
        if let Some((kind, name)) = match_fallback_declaration(line) {
            let start_line = idx + 1;
            let end_line = (start_line + 12).min(lines.len());
            let snippet = build_snippet(lines, start_line, end_line);
            let est_tokens = estimate_tokens(&snippet);
            out.push(HydratedSymbol {
                id: format!("ast:{rel_path}:{start_line}:{name}"),
                name,
                kind: kind.to_string(),
                file_path: rel_path.to_string(),
                start_line,
                end_line,
                source: "ast".to_string(),
                snippet,
                est_tokens,
            });
        }
    }
    out
}

fn parse_symbol_label(label: &str) -> (String, String) {
    let trimmed = label.trim();
    if let Some((first, rest)) = trimmed.split_once(' ') {
        let kind = match first {
            "fn" | "function" | "method" => "fn",
            "struct" | "class" | "interface" | "type" | "enum" | "trait" | "const" | "impl"
            | "mod" => first,
            _ => "sym",
        };
        let raw_name = rest
            .trim()
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
            .next()
            .unwrap_or("");
        return (kind.to_string(), raw_name.to_string());
    }
    let clean = trimmed
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .next()
        .unwrap_or("");
    ("sym".to_string(), clean.to_string())
}

fn match_fallback_declaration(line: &str) -> Option<(&'static str, String)> {
    let trimmed = line.trim_start();
    let prefixes: &[(&str, &str)] = &[
        ("def ", "fn"),
        ("async def ", "fn"),
        ("func ", "fn"),
        ("fun ", "fn"),
        ("class ", "class"),
        ("type ", "type"),
    ];
    for (prefix, kind) in prefixes {
        if let Some(rest) = trimmed.strip_prefix(prefix) {
            // Skip Go method receiver `func (s *Store) Foo(...)`.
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
                return Some((*kind, name));
            }
        }
    }
    None
}

fn build_snippet(lines: &[&str], start_line: usize, end_line: usize) -> String {
    if lines.is_empty() {
        return String::new();
    }
    let zero_start = start_line.saturating_sub(1).min(lines.len().saturating_sub(1));
    // Include up to MAX_DOC_COMMENT_LINES immediately preceding doc comments.
    let mut doc_start = zero_start;
    let mut taken_docs = 0usize;
    while doc_start > 0 && taken_docs < MAX_DOC_COMMENT_LINES {
        let prev = lines[doc_start - 1].trim_start();
        if prev.starts_with("///")
            || prev.starts_with("//!")
            || prev.starts_with("/**")
            || prev.starts_with('*')
            || prev.starts_with("*/")
            || prev.starts_with('#')
            || prev.starts_with("#[")
        {
            doc_start -= 1;
            taken_docs += 1;
        } else {
            break;
        }
    }
    let slice_end = end_line
        .min(lines.len())
        .min(doc_start.saturating_add(MAX_SNIPPET_LINES));
    let mut snippet = lines[doc_start..slice_end].join("\n");
    if end_line > slice_end {
        snippet.push_str("\n// ... [truncated]");
    }
    let redacted = redact_sensitive_content(&snippet);
    if redacted.chars().count() <= MAX_SNIPPET_CHARS {
        redacted
    } else {
        let mut clipped: String = redacted.chars().take(MAX_SNIPPET_CHARS).collect();
        clipped.push_str("\n// ... [truncated]");
        clipped
    }
}

fn matches_any_simple_glob(rel_path: &str, globs: &[String]) -> bool {
    let base = rel_path.rsplit('/').next().unwrap_or(rel_path);
    let mut excluded = false;
    for raw in globs {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.starts_with('@') {
            continue;
        }
        let (negated, pat) = if let Some(rest) = trimmed.strip_prefix('!') {
            (true, rest.trim())
        } else {
            (false, trimmed)
        };
        if pat.is_empty() {
            continue;
        }
        let pat_norm = pat.strip_prefix('/').unwrap_or(pat);
        let matched = if pat_norm.contains('/') {
            simple_glob_match(pat_norm, rel_path)
        } else {
            simple_glob_match(pat_norm, base) || simple_glob_match(pat_norm, rel_path)
        };
        if matched {
            excluded = !negated;
        }
    }
    excluded
}

fn simple_glob_match(pattern: &str, text: &str) -> bool {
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
                for k in ti..=t.len() {
                    if rec(p, t, next_pi, k) {
                        return true;
                    }
                }
                return false;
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
        if ti < t.len() && (p[pi] == b'?' || p[pi] == t[ti]) {
            return rec(p, t, pi + 1, ti + 1);
        }
        false
    }
    rec(p, t, 0, 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_calls_and_pascal_types_without_keywords_or_strings() {
        let code = r#"
            // ignore CommentHelper()
            let msg = "ignore StringFn()";
            pub fn caller(req: ExplainRequest) -> Result<(), ApiError> {
                let x = normalize_effort(req.effort.as_deref());
                store.rotate_token(x);
                Ok(())
            }
        "#;
        let idents = extract_referenced_identifiers(code, 10);
        assert!(idents.contains(&"ExplainRequest".to_string()));
        assert!(idents.contains(&"ApiError".to_string()));
        assert!(idents.contains(&"normalize_effort".to_string()));
        assert!(idents.contains(&"rotate_token".to_string()));
        assert!(!idents.contains(&"caller".to_string()));
        assert!(!idents.contains(&"Result".to_string()));
        assert!(!idents.contains(&"CommentHelper".to_string()));
        assert!(!idents.contains(&"StringFn".to_string()));
    }

    #[test]
    fn hydrates_cross_file_rust_and_ts_and_skips_sensitive_files() {
        let dir = tempfile::tempdir().expect("tempdir");
        fs::create_dir_all(dir.path().join("src")).unwrap();
        fs::write(
            dir.path().join("src/main.rs"),
            "fn run() { rotate_token(); }\n",
        )
        .unwrap();
        fs::write(
            dir.path().join("src/auth.rs"),
            "/// Rotates the active session token.\npub fn rotate_token() -> bool {\n    true\n}\n",
        )
        .unwrap();
        fs::write(
            dir.path().join("src/helper.ts"),
            "export function formatLabel(name: string): string {\n  return name.trim();\n}\n",
        )
        .unwrap();
        fs::write(
            dir.path().join(".env.local"),
            "SECRET_KEY=supersecret\nfn secret_fn() {}\n",
        )
        .unwrap();
        fs::write(
            dir.path().join("src/secrets.rs"),
            "pub fn secret_fn() {}\n",
        )
        .unwrap();

        let result = hydrate_symbols_ast(
            dir.path(),
            "src/main.rs",
            &[
                "rotate_token".to_string(),
                "formatLabel".to_string(),
                "secret_fn".to_string(),
            ],
            &[],
            1_200,
        );
        assert_eq!(result.skipped_sensitive, 1);
        let names: Vec<&str> = result.symbols.iter().map(|s| s.name.as_str()).collect();
        assert!(names.contains(&"rotate_token"));
        assert!(names.contains(&"formatLabel"));
        assert!(!names.contains(&"secret_fn"));

        let auth = result
            .symbols
            .iter()
            .find(|s| s.name == "rotate_token")
            .unwrap();
        assert_eq!(auth.kind, "fn");
        assert_eq!(auth.source, "ast");
        assert!(auth.snippet.contains("/// Rotates the active session token."));
        assert!(result.used_tokens > 0 && result.used_tokens <= 1_200);
    }

    #[test]
    fn resolves_two_hop_symbol_with_type_qualifier() {
        let dir = tempfile::tempdir().expect("tempdir");
        fs::create_dir_all(dir.path().join("src")).unwrap();
        fs::write(
            dir.path().join("src/store.rs"),
            "pub struct StateStore {}\nimpl StateStore {\n    pub fn get_cached_explain(&self, key: &str) -> Option<String> {\n        None\n    }\n}\n",
        )
        .unwrap();
        let res = lookup_symbol_definition_ast(dir.path(), "StateStore::get_cached_explain", &[]);
        assert_eq!(res.symbols.len(), 1);
        assert_eq!(res.symbols[0].name, "get_cached_explain");
        assert_eq!(res.symbols[0].file_path, "src/store.rs");
    }

    #[test]
    fn respects_exclude_globs_and_budget() {
        let dir = tempfile::tempdir().expect("tempdir");
        fs::create_dir_all(dir.path().join("src")).unwrap();
        fs::create_dir_all(dir.path().join("docs")).unwrap();
        fs::write(
            dir.path().join("docs/ignored.rs"),
            "pub fn doc_helper() {}\n",
        )
        .unwrap();
        fs::write(
            dir.path().join("src/a.rs"),
            format!("pub fn first_big() {{\n{}\n}}\n", "    let x = 1;\n".repeat(12)),
        )
        .unwrap();
        fs::write(
            dir.path().join("src/b.rs"),
            format!("pub fn second_big() {{\n{}\n}}\n", "    let y = 2;\n".repeat(12)),
        )
        .unwrap();

        let res = hydrate_symbols_ast(
            dir.path(),
            "src/caller.rs",
            &[
                "doc_helper".to_string(),
                "first_big".to_string(),
                "second_big".to_string(),
            ],
            &["docs/**".to_string()],
            60,
        );
        let names: Vec<&str> = res.symbols.iter().map(|s| s.name.as_str()).collect();
        assert!(!names.contains(&"doc_helper"));
        assert_eq!(names, vec!["first_big"]);
    }
}
