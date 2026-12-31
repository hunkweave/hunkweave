//! Tree-sitter AST symbol and static import extractor for hunkweave.

pub mod doc_drift;
pub mod explore;
pub mod folding;
pub mod hydrate;
pub mod index;
mod rust_lang;
mod ts_lang;

pub use doc_drift::{DocDriftFinding, DocDriftReport, check_doc_drift};
pub use explore::{
    ArchitecturalTour, CommitHint, FileGitNote, RepoEntrypoint, TaskFileHit, TaskLocateResponse,
    TourChapter, TraceFlowResult, TraceFlowStep, build_architectural_tour,
    detect_repo_entrypoints, locate_task_files, trace_execution_flow,
};
pub use folding::{FoldRange, extract_fold_ranges};
pub use hydrate::{
    DEFAULT_HYDRATE_BUDGET_TOKENS, HydrateContextResult, HydratedSymbol,
    extract_referenced_identifiers, hydrate_symbols_ast, lookup_symbol_definition_ast,
};
pub use index::{IndexSyncReport, normalize_repo_key, sync_repo_index};

use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use hunkweave_core::git::{
    RepoInput, read_blobs_bounded, read_repo_file_bounded, resolve_scope_endpoints,
};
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

const AST_BLOB_MAX_BYTES: u64 = 2 * 1024 * 1024;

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

    // First pass: collect supported files and batch git blob specs per (repo_id, ref_spec).
    struct WorkItem<'a> {
        file: &'a FileEntry,
        lang: SupportedLanguage,
        repo_id: String,
        repo_root: PathBuf,
        refs: BlobRefs,
    }
    let mut work: Vec<WorkItem<'_>> = Vec::new();
    let mut batch_requests: HashMap<(String, String), (PathBuf, Vec<&str>)> = HashMap::new();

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

        if !matches!(file.status, FileStatus::Added | FileStatus::Untracked)
            && let Some(old_ref) = refs.old_ref.as_deref()
        {
            let old_path = file.old_path.as_deref().unwrap_or(&file.rel_path);
            batch_requests
                .entry((repo_id.clone(), old_ref.to_string()))
                .or_insert_with(|| (repo_root.clone(), Vec::new()))
                .1
                .push(old_path);
        }
        if file.status != FileStatus::Deleted
            && let Some(new_ref) = refs.new_ref.as_deref()
        {
            batch_requests
                .entry((repo_id.clone(), new_ref.to_string()))
                .or_insert_with(|| (repo_root.clone(), Vec::new()))
                .1
                .push(file.rel_path.as_str());
        }
        work.push(WorkItem {
            file,
            lang,
            repo_id,
            repo_root,
            refs,
        });
    }

    let mut blob_cache: HashMap<(String, String), HashMap<String, String>> = HashMap::new();
    for ((repo_id, rev), (repo_root, paths)) in batch_requests {
        let fetched = read_blobs_bounded(&repo_root, &rev, &paths, AST_BLOB_MAX_BYTES);
        blob_cache.insert((repo_id, rev), fetched);
    }

    for item in work {
        let file = item.file;
        let lang = item.lang;
        let repo_id = item.repo_id;
        let repo_root = item.repo_root;
        let refs = item.refs;

        let old_blob = if matches!(file.status, FileStatus::Added | FileStatus::Untracked) {
            None
        } else {
            let old_path = file.old_path.as_deref().unwrap_or(&file.rel_path);
            match refs.old_ref.as_deref() {
                Some(rev) => blob_cache
                    .get(&(repo_id.clone(), rev.to_string()))
                    .and_then(|m| m.get(old_path))
                    .map(String::as_str),
                None => None,
            }
            .map(str::to_string)
            .or_else(|| {
                if refs.old_ref.is_none() {
                    read_repo_file_bounded(&repo_root, old_path, AST_BLOB_MAX_BYTES).ok()
                } else {
                    None
                }
            })
        };
        let new_blob = if file.status == FileStatus::Deleted {
            None
        } else {
            match refs.new_ref.as_deref() {
                Some(rev) => blob_cache
                    .get(&(repo_id.clone(), rev.to_string()))
                    .and_then(|m| m.get(file.rel_path.as_str()))
                    .cloned(),
                None => {
                    read_repo_file_bounded(&repo_root, &file.rel_path, AST_BLOB_MAX_BYTES)
                        .ok()
                }
            }
        };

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

const MAX_WALK_DEPTH: usize = 24;
const MAX_WALK_FILES: usize = 50_000;

fn walk_repo_disk_files(root: &Path, start_dir: &Path, out: &mut HashSet<String>) {
    let mut stack = vec![(start_dir.to_path_buf(), 0usize)];
    while let Some((dir, depth)) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if matches!(
                name_str.as_ref(),
                ".git" | "target" | "node_modules" | "dist" | ".next" | ".turbo"
            ) {
                continue;
            }
            let path = entry.path();
            if ft.is_dir() {
                if depth < MAX_WALK_DEPTH {
                    stack.push((path, depth + 1));
                }
            } else if ft.is_file()
                && let Ok(rel) = path.strip_prefix(root)
            {
                out.insert(normalize_rel_path(&rel.to_string_lossy()));
                if out.len() >= MAX_WALK_FILES {
                    return;
                }
            }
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

/// One matching reference / call site for a symbol inside a repository.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CallSiteMatch {
    pub rel_path: String,
    pub line: usize,
    pub snippet: String,
    pub in_diff: bool,
}

/// Summary of blast-radius references for a symbol across a repository.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SymbolCallSites {
    pub symbol: String,
    pub total_callers: usize,
    pub outside_diff_count: usize,
    pub truncated: bool,
    pub callers: Vec<CallSiteMatch>,
}

/// Extracts the bare identifier name from a hunk context hint (e.g. `pub fn rotate_token(...)` -> `rotate_token`).
pub fn extract_symbol_identifier(raw: &str) -> Option<String> {
    let before_paren = raw.split('(').next().unwrap_or(raw).trim();
    let before_generic = before_paren.split('<').next().unwrap_or(before_paren).trim();
    let after_scope = before_generic
        .rsplit("::")
        .next()
        .unwrap_or(before_generic)
        .trim();
    let candidate = after_scope
        .split_whitespace()
        .rev()
        .find(|tok| {
            let cleaned = tok.trim_matches(|c: char| !c.is_alphanumeric() && c != '_');
            cleaned.len() >= 3
                && !matches!(
                    cleaned,
                    "pub" | "crate" | "fn" | "async" | "const" | "let" | "var" | "struct" | "enum" | "trait" | "impl" | "for" | "class" | "function" | "export" | "default" | "def" | "type" | "interface" | "mod"
                )
        })?
        .trim_matches(|c: char| !c.is_alphanumeric() && c != '_');

    if candidate.len() < 3 {
        return None;
    }
    let mut chars = candidate.chars();
    let first = chars.next()?;
    if !(first.is_ascii_alphabetic() || first == '_') {
        return None;
    }
    if candidate.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        Some(candidate.to_string())
    } else {
        None
    }
}

fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn contains_whole_word(line: &str, ident: &str) -> bool {
    let bytes = line.as_bytes();
    let needle = ident.as_bytes();
    if needle.is_empty() || needle.len() > bytes.len() {
        return false;
    }
    let mut start = 0;
    while let Some(pos) = line[start..].find(ident) {
        let abs = start + pos;
        let end = abs + needle.len();
        let left_ok = abs == 0 || !is_ident_byte(bytes[abs - 1]);
        let right_ok = end == bytes.len() || !is_ident_byte(bytes[end]);
        if left_ok && right_ok {
            return true;
        }
        start = abs + 1;
    }
    false
}

fn should_skip_dir_name(name: &str) -> bool {
    matches!(
        name,
        ".git" | "target" | "node_modules" | "dist" | "build" | "out" | ".venv" | "__pycache__" | ".next" | ".gradle"
    )
}

fn is_searchable_source_file(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "rs" | "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "py" | "go" | "java" | "kt" | "c" | "cc" | "cpp" | "h" | "hpp" | "cs" | "rb" | "php" | "swift" | "sql"
    )
}

fn walk_source_files(_root: &Path, dir: &Path, out: &mut Vec<PathBuf>, max_files: usize) {
    if out.len() >= max_files {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if out.len() >= max_files {
            break;
        }
        let path = entry.path();
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        if file_type.is_dir() {
            let name = entry.file_name();
            if let Some(name_str) = name.to_str()
                && !should_skip_dir_name(name_str)
            {
                walk_source_files(_root, &path, out, max_files);
            }
        } else if file_type.is_file()
            && is_searchable_source_file(&path)
            && let Ok(meta) = entry.metadata()
            && meta.len() <= 512 * 1024
        {
            out.push(path);
        }
    }
}

/// Finds whole-word references to `symbol_name` across source files in `repo_root`,
/// marking whether each caller lives inside or outside `diff_files`.
pub fn find_symbol_call_sites(
    repo_root: &Path,
    def_rel_path: &str,
    symbol_name: &str,
    diff_files: &HashSet<String>,
    max_matches: usize,
) -> SymbolCallSites {
    find_symbol_call_sites_with_globs(
        repo_root,
        def_rel_path,
        symbol_name,
        diff_files,
        max_matches,
        &[],
    )
}

/// Same as `find_symbol_call_sites`, respecting user-configured `custom_sensitive_globs`.
pub fn find_symbol_call_sites_with_globs(
    repo_root: &Path,
    def_rel_path: &str,
    symbol_name: &str,
    diff_files: &HashSet<String>,
    max_matches: usize,
    custom_sensitive_globs: &[String],
) -> SymbolCallSites {
    let Some(ident) = extract_symbol_identifier(symbol_name) else {
        return SymbolCallSites {
            symbol: symbol_name.trim().to_string(),
            total_callers: 0,
            outside_diff_count: 0,
            truncated: false,
            callers: Vec::new(),
        };
    };

    let def_norm = normalize_rel_path(def_rel_path);
    let mut files = Vec::new();
    walk_source_files(repo_root, repo_root, &mut files, 3_000);
    files.sort();

    let mut callers = Vec::new();
    let mut total_callers = 0usize;
    let mut outside_diff_count = 0usize;

    for path in files {
        let Ok(rel_raw) = path.strip_prefix(repo_root) else {
            continue;
        };
        let rel_path = normalize_rel_path(&rel_raw.to_string_lossy());
        if hunkweave_core::noise::is_sensitive_path(&rel_path, custom_sensitive_globs) {
            continue;
        }
        let Ok(content) = fs::read_to_string(&path) else {
            continue;
        };
        let in_diff = diff_files.contains(&rel_path);

        for (idx, line) in content.lines().enumerate() {
            if !contains_whole_word(line, &ident) {
                continue;
            }
            let trimmed = line.trim();
            if rel_path == def_norm
                && (trimmed.starts_with(&format!("fn {ident}"))
                    || trimmed.starts_with(&format!("pub fn {ident}"))
                    || trimmed.starts_with(&format!("pub async fn {ident}"))
                    || trimmed.starts_with(&format!("async fn {ident}"))
                    || trimmed.starts_with(&format!("export function {ident}"))
                    || trimmed.starts_with(&format!("function {ident}"))
                    || trimmed.starts_with(&format!("export async function {ident}"))
                    || trimmed.starts_with(&format!("def {ident}"))
                    || trimmed.starts_with(&format!("struct {ident}"))
                    || trimmed.starts_with(&format!("pub struct {ident}"))
                    || trimmed.starts_with(&format!("enum {ident}"))
                    || trimmed.starts_with(&format!("pub enum {ident}")))
            {
                continue;
            }

            total_callers += 1;
            if !in_diff {
                outside_diff_count += 1;
            }
            if callers.len() < max_matches {
                let snippet: String = trimmed.chars().take(140).collect();
                callers.push(CallSiteMatch {
                    rel_path: rel_path.clone(),
                    line: idx + 1,
                    snippet,
                    in_diff,
                });
            }
        }
    }

    SymbolCallSites {
        symbol: ident,
        total_callers,
        outside_diff_count,
        truncated: total_callers > callers.len(),
        callers,
    }
}

#[cfg(test)]
mod call_sites_tests {
    use super::*;

    #[test]
    fn finds_call_sites_inside_and_outside_diff() {
        let dir = tempfile::tempdir().expect("tempdir");
        fs::create_dir_all(dir.path().join("src")).unwrap();
        fs::write(
            dir.path().join("src/auth.rs"),
            "pub fn rotate_token(id: &str) {}\npub fn helper() { rotate_token(\"a\"); }\n",
        )
        .unwrap();
        fs::write(
            dir.path().join("src/worker.rs"),
            "fn run() {\n    crate::auth::rotate_token(\"b\");\n}\n",
        )
        .unwrap();
        fs::write(
            dir.path().join("src/other.rs"),
            "fn unrelated() { rotate_token_extra(); }\n",
        )
        .unwrap();

        let mut diff_files = HashSet::new();
        diff_files.insert("src/auth.rs".to_string());

        let result = find_symbol_call_sites(
            dir.path(),
            "src/auth.rs",
            "pub fn rotate_token(id: &str)",
            &diff_files,
            25,
        );
        assert_eq!(result.symbol, "rotate_token");
        assert_eq!(result.total_callers, 2);
        assert_eq!(result.outside_diff_count, 1);
        assert!(result.callers.iter().any(|c| c.rel_path == "src/auth.rs" && c.in_diff));
        assert!(result.callers.iter().any(|c| c.rel_path == "src/worker.rs" && !c.in_diff));
    }

    #[test]
    fn builds_repo_map_modules_and_static_edges() {
        let dir = tempfile::tempdir().expect("tempdir");
        fs::create_dir_all(dir.path().join("src/auth")).unwrap();
        fs::create_dir_all(dir.path().join("src/api")).unwrap();
        fs::write(dir.path().join("src/auth/mod.rs"), "pub fn check() {}\n").unwrap();
        fs::write(dir.path().join("src/auth/README.md"), "# Auth\n").unwrap();
        fs::write(
            dir.path().join("src/api/handler.rs"),
            "use crate::auth::check;\npub fn handle() { check(); }\n",
        )
        .unwrap();

        let map = extract_repo_map(dir.path(), 100);
        assert_eq!(map.total_files, 2);
        assert!(map.modules.iter().any(|m| m.id == "src/auth" && !m.context_files.is_empty()));
        assert!(map.modules.iter().any(|m| m.id == "src/api"));
    }
}

/// Summary node for a module/directory in the Living Codebase Map.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RepoMapModule {
    pub id: String,
    pub label: String,
    pub file_count: usize,
    pub recent_commits: usize,
    pub heat: String,
    pub sample_files: Vec<String>,
    pub context_files: Vec<String>,
}

/// Aggregated static import edge between two modules in the Living Codebase Map.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RepoMapEdge {
    pub from_module: String,
    pub to_module: String,
    pub weight: usize,
}

/// Whole-repository module and dependency map for codebase comprehension.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RepoMap {
    pub repo_name: String,
    pub total_files: usize,
    pub truncated: bool,
    pub modules: Vec<RepoMapModule>,
    pub edges: Vec<RepoMapEdge>,
}

fn module_id_for_rel_path(rel_path: &str) -> String {
    let norm = normalize_rel_path(rel_path);
    let segs: Vec<&str> = norm.split('/').collect();
    if segs.len() <= 1 {
        return "(root)".to_string();
    }
    if segs.len() >= 3 && matches!(segs[0], "crates" | "packages" | "apps" | "services" | "src" | "web") {
        if segs[0] == "web" && segs.len() >= 4 {
            return format!("{}/{}/{}", segs[0], segs[1], segs[2]);
        }
        return format!("{}/{}", segs[0], segs[1]);
    }
    segs[0].to_string()
}

fn collect_repo_git_churn(repo_root: &Path) -> HashMap<String, usize> {
    let mut churn = HashMap::new();
    let Ok(out) = Command::new("git")
        .arg("-C")
        .arg(repo_root)
        .args(["log", "-n", "50", "--name-only", "--pretty=format:"])
        .output()
    else {
        return churn;
    };
    if !out.status.success() {
        return churn;
    }
    for line in String::from_utf8_lossy(&out.stdout).lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mod_id = module_id_for_rel_path(trimmed);
        *churn.entry(mod_id).or_insert(0) += 1;
    }
    churn
}

/// Extracts a high-level module map with static inter-module edges and recent git churn heat.
pub fn extract_repo_map(repo_root: &Path, max_files: usize) -> RepoMap {
    extract_repo_map_with_globs(repo_root, max_files, &[])
}

/// Same as `extract_repo_map`, respecting user-configured `custom_sensitive_globs`.
pub fn extract_repo_map_with_globs(
    repo_root: &Path,
    max_files: usize,
    custom_sensitive_globs: &[String],
) -> RepoMap {
    let repo_name = repo_root
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "repository".to_string());

    let mut abs_files = Vec::new();
    let limit = max_files.max(1);
    walk_source_files(repo_root, repo_root, &mut abs_files, limit + 1);
    let truncated = abs_files.len() > limit;
    abs_files.truncate(limit);
    abs_files.sort();

    let mut rel_files: Vec<String> = Vec::with_capacity(abs_files.len());
    let mut repo_file_set: HashSet<String> = HashSet::new();
    let mut module_files: HashMap<String, Vec<String>> = HashMap::new();

    for path in &abs_files {
        let Ok(rel_raw) = path.strip_prefix(repo_root) else {
            continue;
        };
        let rel = normalize_rel_path(&rel_raw.to_string_lossy());
        if hunkweave_core::noise::is_sensitive_path(&rel, custom_sensitive_globs) {
            continue;
        }
        let mod_id = module_id_for_rel_path(&rel);
        module_files.entry(mod_id).or_default().push(rel.clone());
        repo_file_set.insert(rel.clone());
        rel_files.push(rel);
    }

    let mut edge_weights: HashMap<(String, String), usize> = HashMap::new();
    for rel in &rel_files {
        let Some(lang) = detect_language(rel) else {
            continue;
        };
        let Ok(src) = fs::read_to_string(repo_root.join(rel)) else {
            continue;
        };
        let parsed = parse_source(&src, lang);
        let from_mod = module_id_for_rel_path(rel);
        for import in &parsed.imports {
            if let Some(target_rel) = resolve_import(rel, import, &repo_file_set) {
                let to_mod = module_id_for_rel_path(&target_rel);
                if from_mod != to_mod {
                    *edge_weights.entry((from_mod.clone(), to_mod)).or_insert(0) += 1;
                }
            }
        }
    }

    let churn = collect_repo_git_churn(repo_root);
    let mut modules: Vec<RepoMapModule> = module_files
        .into_iter()
        .map(|(id, mut files)| {
            files.sort();
            let recent_commits = churn.get(&id).copied().unwrap_or(0);
            let heat = if recent_commits >= 6 {
                "hot"
            } else if recent_commits >= 2 {
                "warm"
            } else {
                "cool"
            };
            let mut context_files = Vec::new();
            if id != "(root)" {
                let mod_dir = repo_root.join(&id);
                for ctx_name in ["README.md", "AGENTS.md", "CLAUDE.md"] {
                    if mod_dir.join(ctx_name).is_file() {
                        context_files.push(format!("{id}/{ctx_name}"));
                    }
                }
            } else {
                for ctx_name in ["README.md", "AGENTS.md", "CLAUDE.md"] {
                    if repo_root.join(ctx_name).is_file() {
                        context_files.push(ctx_name.to_string());
                    }
                }
            }
            let sample_files = files.iter().take(6).cloned().collect();
            RepoMapModule {
                label: id.clone(),
                id,
                file_count: files.len(),
                recent_commits,
                heat: heat.to_string(),
                sample_files,
                context_files,
            }
        })
        .collect();

    modules.sort_by(|a, b| {
        b.recent_commits
            .cmp(&a.recent_commits)
            .then_with(|| b.file_count.cmp(&a.file_count))
            .then_with(|| a.id.cmp(&b.id))
    });

    let mut edges: Vec<RepoMapEdge> = edge_weights
        .into_iter()
        .map(|((from_module, to_module), weight)| RepoMapEdge {
            from_module,
            to_module,
            weight,
        })
        .collect();
    edges.sort_by(|a, b| b.weight.cmp(&a.weight).then_with(|| a.from_module.cmp(&b.from_module)));

    RepoMap {
        repo_name,
        total_files: rel_files.len(),
        truncated,
        modules,
        edges,
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn walk_repo_disk_files_skips_symlink_loops() {
        let dir = tempfile::tempdir().expect("tempdir");
        let sub = dir.path().join("sub");
        fs::create_dir_all(&sub).expect("create sub");
        fs::write(dir.path().join("root.rs"), "fn main() {}").expect("write root.rs");
        fs::write(sub.join("child.rs"), "fn helper() {}").expect("write child.rs");
        std::os::unix::fs::symlink(dir.path(), sub.join("loop")).expect("create symlink loop");
        std::os::unix::fs::symlink(dir.path().join("root.rs"), sub.join("linked_file.rs"))
            .expect("create symlink file");

        let mut files = HashSet::new();
        walk_repo_disk_files(dir.path(), dir.path(), &mut files);
        assert!(files.contains("root.rs"));
        assert!(files.contains("sub/child.rs"));
        assert!(!files.contains("sub/linked_file.rs"));
        assert_eq!(files.len(), 2);
    }
}
