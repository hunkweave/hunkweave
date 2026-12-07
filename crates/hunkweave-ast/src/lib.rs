//! Tree-sitter AST symbol and static import extractor for hunkweave.

mod rust_lang;
mod ts_lang;

use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use hunkweave_core::git::{RepoInput, read_full_blob, resolve_scope_endpoints};
use hunkweave_core::types::{FileEntry, FileStatus, HunkEntry, HunkLedger, NoiseClass};
use serde::{Deserialize, Serialize};
use tree_sitter::Node;

use crate::rust_lang::parse_rust_file;
use crate::ts_lang::{JsTsDialect, parse_ts_js_file};

/// Symbol context mapped to a single diff hunk.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct HunkSymbolInfo {
    pub hunk_id: String,
    #[serde(default)]
    pub enclosing_symbols: Vec<String>,
    #[serde(default)]
    pub symbol_changes: Vec<String>,
}

/// Verified intra-repository static dependency edge between two files.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct StaticFileEdge {
    pub repo_id: String,
    pub from_path: String,
    pub to_path: String,
    pub symbol_or_import: String,
}

/// Deterministic AST symbol and static dependency graph extracted from a `HunkLedger`.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct AstGraph {
    #[serde(default)]
    pub hunk_symbols: HashMap<String, HunkSymbolInfo>,
    #[serde(default)]
    pub static_edges: Vec<StaticFileEdge>,
    #[serde(default)]
    pub static_clusters: Vec<Vec<String>>,
    #[serde(default)]
    pub unsupported_files: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SupportedLanguage {
    Rust,
    TypeScript,
    Tsx,
    JavaScript,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ImportKind {
    RustUse,
    RustMod,
    TsJsModule,
}

#[derive(Debug, Clone)]
pub(crate) struct ExtractedSymbol {
    pub label: String,
    pub start_line: usize,
    pub end_line: usize,
}

#[derive(Debug, Clone)]
pub(crate) struct ExtractedImport {
    pub spec: String,
    pub kind: ImportKind,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct ParsedFile {
    pub symbols: Vec<ExtractedSymbol>,
    pub imports: Vec<ExtractedImport>,
}

#[derive(Debug, Clone)]
struct BlobRefs {
    old_ref: Option<String>,
    new_ref: Option<String>,
}

/// Extracts enclosing symbols, symbol change annotations, intra-repo static edges,
/// and connected-component clusters for all non-sensitive `HandWritten` files in `ledger`.
pub fn extract_ast_graph(ledger: &HunkLedger, repos: &[RepoInput]) -> AstGraph {
    let mut graph = AstGraph::default();
    let repo_inputs = index_repo_inputs(ledger, repos);

    let mut repo_files_cache: HashMap<String, HashSet<String>> = HashMap::new();
    let mut blob_refs_cache: HashMap<String, BlobRefs> = HashMap::new();
    let mut edge_dedup: HashSet<(String, String, String, String)> = HashSet::new();
    let mut unsupported_seen: HashSet<String> = HashSet::new();
    let mut supported_files_by_repo: HashMap<String, BTreeSet<String>> = HashMap::new();

    for file in &ledger.files {
        if file.noise != NoiseClass::HandWritten || file.is_sensitive || file.is_binary {
            continue;
        }

        let Some(lang) = detect_language(&file.rel_path) else {
            if unsupported_seen.insert(file.rel_path.clone()) {
                graph.unsupported_files.push(file.rel_path.clone());
            }
            continue;
        };

        let repo_id = file.repo_id.0.clone();
        supported_files_by_repo
            .entry(repo_id.clone())
            .or_default()
            .insert(normalize_rel_path(&file.rel_path));

        let Some(repo_root) = resolve_repo_root(&repo_id, &repo_inputs, ledger) else {
            continue;
        };

        let refs = blob_refs_cache
            .entry(repo_id.clone())
            .or_insert_with(|| {
                resolve_blob_refs(&repo_root, repo_inputs.get(repo_id.as_str()).copied())
            })
            .clone();

        let old_blob = read_old_blob(&repo_root, file, refs.old_ref.as_deref());
        let new_blob = read_new_blob(&repo_root, file, refs.new_ref.as_deref());

        let old_parsed = old_blob
            .as_deref()
            .map(|src| parse_source(src, lang))
            .unwrap_or_default();
        let new_parsed = new_blob
            .as_deref()
            .map(|src| parse_source(src, lang))
            .unwrap_or_default();

        for hunk in &file.hunks {
            let info = map_hunk_to_symbols(hunk, &old_parsed.symbols, &new_parsed.symbols);
            graph.hunk_symbols.insert(hunk.id.0.clone(), info);
        }

        if file.status != FileStatus::Deleted && !new_parsed.imports.is_empty() {
            let repo_files = repo_files_cache.entry(repo_id.clone()).or_insert_with(|| {
                collect_repo_file_set(&repo_root, &repo_id, ledger, refs.new_ref.as_deref())
            });

            let from_norm = normalize_rel_path(&file.rel_path);
            for import in &new_parsed.imports {
                if let Some(target_path) = resolve_import(&from_norm, import, repo_files)
                    && target_path != from_norm
                {
                    let key = (
                        repo_id.clone(),
                        from_norm.clone(),
                        target_path.clone(),
                        import.spec.clone(),
                    );
                    if edge_dedup.insert(key) {
                        graph.static_edges.push(StaticFileEdge {
                            repo_id: repo_id.clone(),
                            from_path: from_norm.clone(),
                            to_path: target_path,
                            symbol_or_import: import.spec.clone(),
                        });
                    }
                }
            }
        }
    }

    graph.static_edges.sort_by(|a, b| {
        (&a.repo_id, &a.from_path, &a.to_path, &a.symbol_or_import).cmp(&(
            &b.repo_id,
            &b.from_path,
            &b.to_path,
            &b.symbol_or_import,
        ))
    });
    graph.static_clusters = build_static_clusters(&supported_files_by_repo, &graph.static_edges);

    graph
}

fn detect_language(rel_path: &str) -> Option<SupportedLanguage> {
    let ext = Path::new(rel_path)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)?;
    match ext.as_str() {
        "rs" => Some(SupportedLanguage::Rust),
        "ts" | "mts" | "cts" => Some(SupportedLanguage::TypeScript),
        "tsx" => Some(SupportedLanguage::Tsx),
        "js" | "jsx" | "mjs" | "cjs" => Some(SupportedLanguage::JavaScript),
        _ => None,
    }
}

fn parse_source(source: &str, lang: SupportedLanguage) -> ParsedFile {
    match lang {
        SupportedLanguage::Rust => parse_rust_file(source),
        SupportedLanguage::TypeScript => parse_ts_js_file(source, JsTsDialect::TypeScript),
        SupportedLanguage::Tsx => parse_ts_js_file(source, JsTsDialect::Tsx),
        SupportedLanguage::JavaScript => parse_ts_js_file(source, JsTsDialect::JavaScript),
    }
}

fn index_repo_inputs<'a>(
    ledger: &HunkLedger,
    repos: &'a [RepoInput],
) -> HashMap<String, &'a RepoInput> {
    let mut map = HashMap::new();
    for repo in repos {
        map.insert(repo.repo_id.clone(), repo);
    }
    for info in &ledger.repos {
        if !map.contains_key(info.repo_id.as_str())
            && let Some(matched) = repos.iter().find(|r| r.root.to_string_lossy() == info.root)
        {
            map.insert(info.repo_id.0.clone(), matched);
        }
    }
    map
}

fn resolve_repo_root(
    repo_id: &str,
    repo_inputs: &HashMap<String, &RepoInput>,
    ledger: &HunkLedger,
) -> Option<PathBuf> {
    if let Some(input) = repo_inputs.get(repo_id) {
        return Some(input.root.clone());
    }
    ledger
        .repos
        .iter()
        .find(|r| r.repo_id.0 == repo_id)
        .map(|r| PathBuf::from(&r.root))
}

fn resolve_blob_refs(root: &Path, input: Option<&RepoInput>) -> BlobRefs {
    let fallback = BlobRefs {
        old_ref: Some("HEAD".to_string()),
        new_ref: None,
    };
    let Some(repo) = input else {
        return fallback;
    };
    resolve_scope_endpoints(root, &repo.scope)
        .map(|endpoints| BlobRefs {
            old_ref: endpoints.base_ref,
            new_ref: endpoints.head_ref,
        })
        .unwrap_or(fallback)
}

fn read_old_blob(root: &Path, file: &FileEntry, old_ref: Option<&str>) -> Option<String> {
    if matches!(file.status, FileStatus::Added | FileStatus::Untracked) {
        return None;
    }
    let old_path = file.old_path.as_deref().unwrap_or(&file.rel_path);
    read_full_blob(root, old_ref, old_path).ok()
}

fn read_new_blob(root: &Path, file: &FileEntry, new_ref: Option<&str>) -> Option<String> {
    if file.status == FileStatus::Deleted {
        return None;
    }
    read_full_blob(root, new_ref, &file.rel_path).ok()
}

fn map_hunk_to_symbols(
    hunk: &HunkEntry,
    old_symbols: &[ExtractedSymbol],
    new_symbols: &[ExtractedSymbol],
) -> HunkSymbolInfo {
    let (removed_lines, added_lines) = collect_changed_line_numbers(hunk);

    let old_all_labels: HashSet<&str> = old_symbols.iter().map(|s| s.label.as_str()).collect();
    let new_all_labels: HashSet<&str> = new_symbols.iter().map(|s| s.label.as_str()).collect();

    let mut enclosing_symbols = Vec::new();
    let mut seen_enclosing = HashSet::new();
    let mut symbol_changes = Vec::new();
    let mut seen_changes = HashSet::new();
    let mut recorded_labels = HashSet::new();

    for sym in new_symbols {
        if lines_intersect_span(&added_lines, sym.start_line, sym.end_line) {
            if seen_enclosing.insert(sym.label.clone()) {
                enclosing_symbols.push(sym.label.clone());
            }
            let verb = if old_all_labels.contains(sym.label.as_str()) {
                "modified"
            } else {
                "added"
            };
            let change = format!("{verb} {}", sym.label);
            if seen_changes.insert(change.clone()) {
                symbol_changes.push(change);
            }
            recorded_labels.insert(sym.label.clone());
        }
    }

    for sym in old_symbols {
        if lines_intersect_span(&removed_lines, sym.start_line, sym.end_line) {
            if seen_enclosing.insert(sym.label.clone()) {
                enclosing_symbols.push(sym.label.clone());
            }
            if !recorded_labels.contains(&sym.label) {
                let verb = if new_all_labels.contains(sym.label.as_str()) {
                    "modified"
                } else {
                    "removed"
                };
                let change = format!("{verb} {}", sym.label);
                if seen_changes.insert(change.clone()) {
                    symbol_changes.push(change);
                }
            }
        }
    }

    HunkSymbolInfo {
        hunk_id: hunk.id.0.clone(),
        enclosing_symbols,
        symbol_changes,
    }
}

fn collect_changed_line_numbers(hunk: &HunkEntry) -> (Vec<usize>, Vec<usize>) {
    if hunk.lines.is_empty() {
        let old = if hunk.old_count > 0 {
            (hunk.old_start..hunk.old_start + hunk.old_count).collect()
        } else {
            Vec::new()
        };
        let new = if hunk.new_count > 0 {
            (hunk.new_start..hunk.new_start + hunk.new_count).collect()
        } else {
            Vec::new()
        };
        return (old, new);
    }

    let mut old_line = hunk.old_start;
    let mut new_line = hunk.new_start;
    let mut removed = Vec::new();
    let mut added = Vec::new();

    for line in &hunk.lines {
        if line.starts_with('+') {
            added.push(new_line);
            new_line += 1;
        } else if line.starts_with('-') {
            removed.push(old_line);
            old_line += 1;
        } else if line.starts_with(' ') {
            old_line += 1;
            new_line += 1;
        }
    }

    (removed, added)
}

fn lines_intersect_span(lines: &[usize], start: usize, end: usize) -> bool {
    lines.iter().any(|&line| line >= start && line <= end)
}

fn collect_repo_file_set(
    root: &Path,
    repo_id: &str,
    ledger: &HunkLedger,
    new_ref: Option<&str>,
) -> HashSet<String> {
    let mut files = HashSet::new();

    if let Some(rev) = new_ref.filter(|r| *r != ":")
        && !rev.is_empty()
        && !rev.starts_with('-')
        && !rev.contains('\0')
        && !rev.chars().any(char::is_whitespace)
        && !rev.chars().any(char::is_control)
        && let Ok(output) = Command::new("git")
            .arg("-C")
            .arg(root)
            .args([
                "ls-tree",
                "-r",
                "--name-only",
                "-z",
                "--end-of-options",
                rev,
            ])
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
        && output.status.success()
    {
        for raw in output.stdout.split(|&b| b == 0) {
            if !raw.is_empty() {
                files.insert(normalize_rel_path(&String::from_utf8_lossy(raw)));
            }
        }
    }

    if new_ref.is_none() || new_ref == Some(":") {
        walk_repo_disk_files(root, root, &mut files);
    }

    for entry in &ledger.files {
        if entry.repo_id.0 == repo_id && entry.status != FileStatus::Deleted {
            files.insert(normalize_rel_path(&entry.rel_path));
        }
    }

    files
}

fn walk_repo_disk_files(root: &Path, dir: &Path, out: &mut HashSet<String>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if matches!(
            name_str.as_ref(),
            ".git" | "target" | "node_modules" | "dist" | ".next" | ".turbo"
        ) {
            continue;
        }
        if path.is_dir() {
            walk_repo_disk_files(root, &path, out);
        } else if path.is_file()
            && let Ok(rel) = path.strip_prefix(root)
        {
            out.insert(normalize_rel_path(&rel.to_string_lossy()));
        }
    }
}

fn resolve_import(
    from_path: &str,
    import: &ExtractedImport,
    repo_files: &HashSet<String>,
) -> Option<String> {
    match import.kind {
        ImportKind::RustMod => resolve_rust_mod(from_path, &import.spec, repo_files),
        ImportKind::RustUse => resolve_rust_use(from_path, &import.spec, repo_files),
        ImportKind::TsJsModule => resolve_ts_js_import(from_path, &import.spec, repo_files),
    }
}

fn resolve_rust_mod(
    from_path: &str,
    mod_name: &str,
    repo_files: &HashSet<String>,
) -> Option<String> {
    let (self_dir, _) = rust_module_dirs(from_path);
    let stem = join_rel_parts(&self_dir, mod_name);
    match_rust_module_file(&stem, repo_files)
}

fn resolve_rust_use(from_path: &str, spec: &str, repo_files: &HashSet<String>) -> Option<String> {
    let segments: Vec<&str> = spec.split("::").filter(|s| !s.is_empty()).collect();
    let (&first, rest) = segments.split_first()?;

    let (base_dir, search_segments) = match first {
        "crate" => (find_rust_crate_src_root(from_path), rest),
        "self" => (rust_module_dirs(from_path).0, rest),
        "super" => {
            let mut dir = rust_module_dirs(from_path).1;
            let mut idx = 0usize;
            while idx < rest.len() && rest[idx] == "super" {
                dir = parent_rel_dir(&dir);
                idx += 1;
            }
            (dir, &rest[idx..])
        }
        _ => return None,
    };

    for len in (1..=search_segments.len()).rev() {
        let mut stem = base_dir.clone();
        for seg in &search_segments[..len] {
            stem = join_rel_parts(&stem, seg);
        }
        if let Some(found) = match_rust_module_file(&stem, repo_files) {
            return Some(found);
        }
    }

    if first == "crate" {
        for entry_file in ["lib.rs", "main.rs"] {
            let candidate = join_rel_parts(&base_dir, entry_file);
            if repo_files.contains(&candidate) {
                return Some(candidate);
            }
        }
    }

    None
}

fn find_rust_crate_src_root(from_path: &str) -> String {
    let parts: Vec<&str> = from_path.split('/').filter(|s| !s.is_empty()).collect();
    if let Some(src_idx) = parts.iter().rposition(|&p| p == "src") {
        return parts[..=src_idx].join("/");
    }
    "src".to_string()
}

fn rust_module_dirs(from_path: &str) -> (String, String) {
    let file_name = Path::new(from_path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");
    let parent = parent_rel_dir(from_path);
    if matches!(file_name, "mod.rs" | "lib.rs" | "main.rs") {
        let super_dir = parent_rel_dir(&parent);
        (parent, super_dir)
    } else {
        let stem = Path::new(file_name)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(file_name);
        let self_dir = join_rel_parts(&parent, stem);
        (self_dir, parent)
    }
}

fn match_rust_module_file(stem: &str, repo_files: &HashSet<String>) -> Option<String> {
    let direct = format!("{stem}.rs");
    if repo_files.contains(&direct) {
        return Some(direct);
    }
    let mod_rs = format!("{stem}/mod.rs");
    if repo_files.contains(&mod_rs) {
        return Some(mod_rs);
    }
    None
}

fn resolve_ts_js_import(
    from_path: &str,
    spec: &str,
    repo_files: &HashSet<String>,
) -> Option<String> {
    let clean_spec = spec.split(['?', '#']).next().unwrap_or(spec).trim();
    let candidate_stem = if clean_spec.starts_with("./") || clean_spec.starts_with("../") {
        let base_dir = parent_rel_dir(from_path);
        normalize_joined_path(&base_dir, clean_spec)?
    } else if let Some(rest) = clean_spec
        .strip_prefix("@/")
        .or_else(|| clean_spec.strip_prefix("~/"))
    {
        let src_root = find_ts_src_root(from_path, repo_files);
        normalize_joined_path(&src_root, rest)?
    } else if clean_spec.starts_with("src/") {
        normalize_rel_path(clean_spec)
    } else {
        return None;
    };

    match_ts_js_file(&candidate_stem, repo_files)
}

fn find_ts_src_root(from_path: &str, repo_files: &HashSet<String>) -> String {
    let parts: Vec<&str> = from_path.split('/').filter(|s| !s.is_empty()).collect();
    if let Some(src_idx) = parts.iter().rposition(|&p| p == "src") {
        return parts[..=src_idx].join("/");
    }
    if repo_files.iter().any(|p| p.starts_with("src/")) {
        return "src".to_string();
    }
    String::new()
}

fn match_ts_js_file(stem: &str, repo_files: &HashSet<String>) -> Option<String> {
    if repo_files.contains(stem) {
        return Some(stem.to_string());
    }

    // Handle TypeScript ESM imports referencing `.js`/`.jsx` on disk as `.ts`/`.tsx`
    let base_without_js = stem
        .strip_suffix(".js")
        .or_else(|| stem.strip_suffix(".jsx"))
        .or_else(|| stem.strip_suffix(".mjs"))
        .or_else(|| stem.strip_suffix(".cjs"))
        .unwrap_or(stem);

    const EXTENSIONS: &[&str] = &[".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"];
    for ext in EXTENSIONS {
        let candidate = format!("{base_without_js}{ext}");
        if repo_files.contains(&candidate) {
            return Some(candidate);
        }
    }

    const INDEX_FILES: &[&str] = &["/index.ts", "/index.tsx", "/index.js", "/index.jsx"];
    for idx_suffix in INDEX_FILES {
        let candidate = format!("{stem}{idx_suffix}");
        if repo_files.contains(&candidate) {
            return Some(candidate);
        }
    }

    None
}

fn build_static_clusters(
    supported_files_by_repo: &HashMap<String, BTreeSet<String>>,
    edges: &[StaticFileEdge],
) -> Vec<Vec<String>> {
    let mut repo_ids: BTreeSet<&str> = supported_files_by_repo.keys().map(String::as_str).collect();
    for edge in edges {
        repo_ids.insert(edge.repo_id.as_str());
    }

    let mut clusters = Vec::new();
    for repo_id in repo_ids {
        let mut nodes: BTreeSet<String> = supported_files_by_repo
            .get(repo_id)
            .cloned()
            .unwrap_or_default();
        let mut adj: HashMap<String, BTreeSet<String>> = HashMap::new();

        for edge in edges.iter().filter(|e| e.repo_id == repo_id) {
            nodes.insert(edge.from_path.clone());
            nodes.insert(edge.to_path.clone());
            adj.entry(edge.from_path.clone())
                .or_default()
                .insert(edge.to_path.clone());
            adj.entry(edge.to_path.clone())
                .or_default()
                .insert(edge.from_path.clone());
        }

        let mut visited = HashSet::new();
        for start in &nodes {
            if !visited.insert(start.clone()) {
                continue;
            }
            let mut component = Vec::new();
            let mut queue = VecDeque::new();
            queue.push_back(start.clone());

            while let Some(curr) = queue.pop_front() {
                component.push(curr.clone());
                if let Some(neighbors) = adj.get(&curr) {
                    for next in neighbors {
                        if visited.insert(next.clone()) {
                            queue.push_back(next.clone());
                        }
                    }
                }
            }
            component.sort();
            clusters.push(component);
        }
    }

    clusters.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    clusters
}

fn parent_rel_dir(rel_path: &str) -> String {
    match rel_path.rsplit_once('/') {
        Some((parent, _)) => parent.to_string(),
        None => String::new(),
    }
}

fn join_rel_parts(dir: &str, name: &str) -> String {
    if dir.is_empty() {
        name.to_string()
    } else if name.is_empty() {
        dir.to_string()
    } else {
        format!("{dir}/{name}")
    }
}

fn normalize_rel_path(raw: &str) -> String {
    raw.replace('\\', "/")
        .trim_start_matches("./")
        .trim_matches('/')
        .to_string()
}

fn normalize_joined_path(base_dir: &str, rel: &str) -> Option<String> {
    let mut stack: Vec<String> = base_dir
        .split('/')
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    for seg in rel.replace('\\', "/").split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                stack.pop()?;
            }
            part => stack.push(part.to_string()),
        }
    }
    if stack.is_empty() {
        None
    } else {
        Some(stack.join("/"))
    }
}

pub(crate) fn node_line_span(node: Node<'_>) -> (usize, usize) {
    let start = node.start_position();
    let end = node.end_position();
    let start_line = start.row + 1;
    let end_line = if end.column == 0 && end.row > start.row {
        end.row
    } else {
        end.row + 1
    };
    (start_line, end_line.max(start_line))
}

pub(crate) fn field_text<'a>(node: Node<'_>, field: &str, src: &'a [u8]) -> Option<&'a str> {
    node.child_by_field_name(field)
        .and_then(|n| node_text(n, src))
}

pub(crate) fn node_text<'a>(node: Node<'_>, src: &'a [u8]) -> Option<&'a str> {
    node.utf8_text(src)
        .ok()
        .map(str::trim)
        .filter(|s| !s.is_empty())
}
