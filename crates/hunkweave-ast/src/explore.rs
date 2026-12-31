//! Explore Codebase Mode, Architectural Tours, Task Locator & Cross-File Trace Flow (NR-016 Phase 3).
//!
//! Builds non-breaking codebase exploration views on top of the Phase 2 persistent SQLite index,
//! zero-config manifest/entrypoint detection, and bounded git history lookups.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::process::Command;

use hunkweave_core::noise::is_sensitive_path;
use hunkweave_core::store::{RepoIndexStats, StateStore};
use hunkweave_core::types::CoreError;
use serde::{Deserialize, Serialize};

use crate::index::{normalize_repo_key, sync_repo_index};

const MAX_TOUR_FILES: usize = 14;
const MAX_FILES_PER_CHAPTER: usize = 4;

/// Zero-config entrypoint or manifest discovered in a repository.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RepoEntrypoint {
    pub rel_path: String,
    /// `"manifest"`, `"cli"`, `"server"`, `"ui"`, or `"library"`.
    pub kind: String,
    pub label: String,
}

/// One ordered stage/chapter in an Architectural Tour or Day-1 Onboarding track.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TourChapter {
    pub id: String,
    pub title: String,
    pub stage: usize,
    pub summary: String,
    pub files: Vec<String>,
    pub deps: Vec<String>,
}

/// Latest git commit subject touching a file ("Why does this exist?" archaeology).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileGitNote {
    pub rel_path: String,
    pub commit_subject: String,
}

/// Full preview/plan for an Explore Codebase session (zero git diff required).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArchitecturalTour {
    pub repo_name: String,
    pub preset: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub focus_prefix: Option<String>,
    pub entrypoints: Vec<RepoEntrypoint>,
    pub chapters: Vec<TourChapter>,
    pub selected_files: Vec<String>,
    pub git_notes: Vec<FileGitNote>,
    pub index_stats: RepoIndexStats,
}

/// Ranked file hit returned by the "Where Do I Change X?" task locator.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskFileHit {
    pub rel_path: String,
    pub reason: String,
    pub symbols: Vec<String>,
}

/// Compact past commit reference matching a task locator query.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommitHint {
    pub short_sha: String,
    pub subject: String,
}

/// Response payload for "Where Do I Change X?" task localization.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskLocateResponse {
    pub query: String,
    pub files: Vec<TaskFileHit>,
    pub test_files: Vec<String>,
    pub similar_commits: Vec<CommitHint>,
}

/// One cross-file hop produced by "Trace flow" execution walkthrough.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TraceFlowStep {
    pub id: String,
    pub file_path: String,
    pub start_line: usize,
    pub end_line: usize,
    pub title: String,
    pub badge: String,
    pub explanation: String,
    pub symbol: String,
}

/// Cross-file call-chain trace + Mermaid `sequenceDiagram`.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct TraceFlowResult {
    pub steps: Vec<TraceFlowStep>,
    pub mermaid_sequence: String,
}

/// Detects manifests and primary entrypoints across common stacks without user config.
pub fn detect_repo_entrypoints(repo_root: &Path) -> Vec<RepoEntrypoint> {
    let mut found = Vec::new();
    let mut seen = HashSet::new();
    let static_candidates: &[(&str, &str, &str)] = &[
        ("Cargo.toml", "manifest", "Rust workspace"),
        ("package.json", "manifest", "Node / JS manifest"),
        ("web/package.json", "ui", "Web frontend manifest"),
        ("pyproject.toml", "manifest", "Python manifest"),
        ("go.mod", "manifest", "Go module"),
        ("pom.xml", "manifest", "Maven manifest"),
        ("build.gradle.kts", "manifest", "Gradle Kotlin manifest"),
        ("build.gradle", "manifest", "Gradle manifest"),
        ("src/main.rs", "cli", "Rust binary entry"),
        ("src/lib.rs", "library", "Rust library entry"),
        ("src/index.ts", "library", "TypeScript entry"),
        ("src/App.tsx", "ui", "React root"),
        ("web/src/App.tsx", "ui", "Web cockpit root"),
        ("src/main.py", "cli", "Python entry"),
        ("main.go", "cli", "Go entry"),
    ];
    for (rel, kind, label) in static_candidates {
        if repo_root.join(rel).is_file() && seen.insert((*rel).to_string()) {
            found.push(RepoEntrypoint {
                rel_path: (*rel).to_string(),
                kind: (*kind).to_string(),
                label: (*label).to_string(),
            });
        }
    }

    // Check `crates/*/src/main.rs` and `src/routes/mod.rs`
    if let Ok(entries) = std::fs::read_dir(repo_root.join("crates")) {
        let mut crate_dirs: Vec<_> = entries.flatten().collect();
        crate_dirs.sort_by_key(|e| e.file_name());
        for entry in crate_dirs {
            let name = entry.file_name().to_string_lossy().to_string();
            for (sub, kind, label) in [
                ("src/main.rs", "cli", "CLI entry"),
                ("src/routes/mod.rs", "server", "HTTP routes"),
            ] {
                let rel = format!("crates/{name}/{sub}");
                if repo_root.join(&rel).is_file() && seen.insert(rel.clone()) {
                    found.push(RepoEntrypoint {
                        rel_path: rel,
                        kind: kind.to_string(),
                        label: format!("{name} {label}"),
                    });
                }
            }
        }
    }
    found.truncate(10);
    found
}

/// Builds a topologically ordered Architectural Tour or Day-1 Onboarding track using the SQLite index.
pub fn build_architectural_tour(
    store: &StateStore,
    repo_root: &Path,
    focus_prefix: Option<&str>,
    preset: &str,
    exclude_globs: &[String],
) -> Result<ArchitecturalTour, CoreError> {
    let sync = sync_repo_index(store, repo_root, exclude_globs)?;
    let repo_key = normalize_repo_key(repo_root);
    let repo_name = repo_root
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "repository".to_string());
    let norm_focus = focus_prefix
        .map(|s| s.trim().trim_matches('/').replace('\\', "/"))
        .filter(|s| !s.is_empty() && !s.contains(".."));

    let entrypoints = detect_repo_entrypoints(repo_root);
    let all_files = store.list_indexed_files(&repo_key)?;
    let scoped_files: Vec<(String, String)> = all_files
        .into_iter()
        .filter(|(rel, _)| !is_sensitive_path(rel, &[]))
        .filter(|(rel, _)| {
            norm_focus
                .as_deref()
                .map(|p| rel == p || rel.starts_with(&format!("{p}/")))
                .unwrap_or(true)
        })
        .collect();

    let mut stage_buckets: BTreeMap<usize, Vec<String>> = BTreeMap::new();
    for (rel, _) in &scoped_files {
        if is_test_path(rel) {
            continue;
        }
        let stage = classify_architectural_stage(rel);
        stage_buckets.entry(stage).or_default().push(rel.clone());
    }

    let stage_meta: &[(usize, &str, &str, &str)] = &[
        (
            1,
            "entry",
            "1. Entrypoints & Boot",
            "Front doors that parse CLI flags, boot servers, or register commands.",
        ),
        (
            2,
            "api",
            "2. API, Routes & UI",
            "HTTP/IPC handlers and user-facing views coordinating requests.",
        ),
        (
            3,
            "core",
            "3. Core Domain & Analysis",
            "Business logic, AST/diff processing, and orchestration pipelines.",
        ),
        (
            4,
            "store",
            "4. Storage & State",
            "Database schemas, persistence layers, and shared state contracts.",
        ),
    ];

    let mut chapters = Vec::new();
    let mut selected_files = Vec::new();
    let mut prev_id: Option<String> = None;

    for (stage, id, title, summary) in stage_meta {
        let Some(mut files) = stage_buckets.remove(stage) else {
            continue;
        };
        if files.is_empty() {
            continue;
        }
        files.sort_by_key(|p| {
            // Prefer shorter, canonical entry/mod files first.
            let is_primary = p.ends_with("/main.rs")
                || p.ends_with("/lib.rs")
                || p.ends_with("/mod.rs")
                || p.ends_with("App.tsx")
                || p.ends_with("index.ts");
            (!is_primary, p.len(), p.clone())
        });
        let picked: Vec<String> = files
            .into_iter()
            .take(MAX_FILES_PER_CHAPTER)
            .collect();
        for f in &picked {
            if selected_files.len() < MAX_TOUR_FILES && !selected_files.contains(f) {
                selected_files.push(f.clone());
            }
        }
        let deps = prev_id.clone().into_iter().collect();
        prev_id = Some((*id).to_string());
        chapters.push(TourChapter {
            id: (*id).to_string(),
            title: (*title).to_string(),
            stage: *stage,
            summary: (*summary).to_string(),
            files: picked,
            deps,
        });
    }

    let git_notes = read_latest_commit_subjects(repo_root, &selected_files);
    Ok(ArchitecturalTour {
        repo_name,
        preset: if preset.trim().is_empty() {
            "arch".to_string()
        } else {
            preset.trim().to_string()
        },
        focus_prefix: norm_focus,
        entrypoints,
        chapters,
        selected_files,
        git_notes,
        index_stats: hunkweave_core::store::RepoIndexStats {
            total_files: sync.total_files,
            total_defs: sync.total_defs,
            total_refs: sync.total_refs,
            languages: sync.languages,
        },
    })
}

/// Ranks files, matching tests, and similar past commits for a "Where Do I Change X?" query.
pub fn locate_task_files(
    store: &StateStore,
    repo_root: &Path,
    query: &str,
    exclude_globs: &[String],
) -> Result<TaskLocateResponse, CoreError> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(TaskLocateResponse {
            query: String::new(),
            files: Vec::new(),
            test_files: Vec::new(),
            similar_commits: Vec::new(),
        });
    }

    let _ = sync_repo_index(store, repo_root, exclude_globs)?;
    let repo_key = normalize_repo_key(repo_root);
    let keywords: Vec<String> = trimmed
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .map(|s| s.to_ascii_lowercase())
        .filter(|s| s.len() >= 3 && !is_stopword(s))
        .take(6)
        .collect();

    let mut score_by_file: HashMap<String, (usize, Vec<String>)> = HashMap::new();
    for kw in &keywords {
        if let Ok(hits) = store.search_indexed_code_fts(&repo_key, kw, 20) {
            for (rel_path, sym_blob) in hits {
                if is_sensitive_path(&rel_path, &[]) {
                    continue;
                }
                let entry = score_by_file
                    .entry(rel_path.clone())
                    .or_insert_with(|| (0, Vec::new()));
                entry.0 += if rel_path.to_ascii_lowercase().contains(kw) {
                    3
                } else {
                    1
                };
                for sym in sym_blob.split_whitespace().take(4) {
                    if sym.to_ascii_lowercase().contains(kw)
                        && !entry.1.contains(&sym.to_string())
                        && entry.1.len() < 4
                    {
                        entry.1.push(sym.to_string());
                    }
                }
            }
        }
    }

    let mut ranked: Vec<(String, usize, Vec<String>)> = score_by_file
        .into_iter()
        .map(|(path, (score, syms))| (path, score, syms))
        .collect();
    ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

    let mut files = Vec::new();
    let mut test_files = Vec::new();
    for (path, score, symbols) in ranked {
        if is_test_path(&path) {
            if test_files.len() < 4 {
                test_files.push(path);
            }
        } else if files.len() < 5 {
            let reason = if symbols.is_empty() {
                format!("Matches task keywords (score {score})")
            } else {
                format!("Defines {}", symbols.join(", "))
            };
            files.push(TaskFileHit {
                rel_path: path,
                reason,
                symbols,
            });
        }
    }

    let similar_commits = find_similar_commits(repo_root, &keywords);
    Ok(TaskLocateResponse {
        query: trimmed.to_string(),
        files,
        test_files,
        similar_commits,
    })
}

/// Traces cross-file symbol calls starting from `start_file` using the SQLite index,
/// returning ordered walkthrough steps and a Mermaid `sequenceDiagram`.
pub fn trace_execution_flow(
    store: &StateStore,
    repo_root: &Path,
    start_file: &str,
    max_steps: usize,
) -> Result<TraceFlowResult, CoreError> {
    let cap = max_steps.clamp(2, 8);
    let repo_key = normalize_repo_key(repo_root);
    let start_norm = start_file.trim().replace('\\', "/");
    if is_sensitive_path(&start_norm, &[]) {
        return Ok(TraceFlowResult::default());
    }

    let mut visited = HashSet::new();
    let mut current_file = start_norm.clone();
    let mut steps = Vec::new();
    let mut edges: Vec<(String, String, String)> = Vec::new();

    steps.push(TraceFlowStep {
        id: "tf-1".to_string(),
        file_path: current_file.clone(),
        start_line: 1,
        end_line: 40,
        title: format!("Start: {}", file_basename(&current_file)),
        badge: "Entry".to_string(),
        explanation: format!(
            "Execution trace starts in `{current_file}` and follows referenced definitions across files."
        ),
        symbol: file_basename(&current_file).to_string(),
    });
    visited.insert(current_file.clone());

    for hop in 2..=cap {
        let refs = store.load_file_symbol_refs(&repo_key, &current_file, 60)?;
        let mut next_hop: Option<(String, usize, usize, String, String, usize)> = None;
        for r in refs {
            let defs = store.find_symbol_def_locations(&repo_key, &r.symbol, 4)?;
            for (def_file, s_line, e_line, kind) in defs {
                if visited.contains(&def_file) || is_sensitive_path(&def_file, &[]) {
                    continue;
                }
                next_hop = Some((def_file, s_line, e_line, kind, r.symbol, r.line));
                break;
            }
            if next_hop.is_some() {
                break;
            }
        }
        let Some((next_file, s_line, e_line, kind, sym, call_line)) = next_hop else {
            break;
        };
        edges.push((current_file.clone(), next_file.clone(), sym.clone()));
        steps.push(TraceFlowStep {
            id: format!("tf-{hop}"),
            file_path: next_file.clone(),
            start_line: s_line,
            end_line: e_line.max(s_line),
            title: format!("{sym} ({})", file_basename(&next_file)),
            badge: kind,
            explanation: format!(
                "Called from `{current_file}:{call_line}` → jumps to `{next_file}:{s_line}`."
            ),
            symbol: sym,
        });
        visited.insert(next_file.clone());
        current_file = next_file;
    }

    let mut mermaid = String::from("sequenceDiagram\n");
    if edges.is_empty() {
        let label = sanitize_mermaid_id(file_basename(&start_norm));
        mermaid.push_str(&format!(
            "    participant {label}\n    Note over {label}: No cross-file call hops found in index\n"
        ));
    } else {
        for (from, to, sym) in &edges {
            let a = sanitize_mermaid_id(file_basename(from));
            let b = sanitize_mermaid_id(file_basename(to));
            let label = sym.replace('"', "");
            mermaid.push_str(&format!("    {a}->>{b}: {label}()\n"));
        }
    }

    Ok(TraceFlowResult {
        steps,
        mermaid_sequence: mermaid,
    })
}

fn classify_architectural_stage(rel_path: &str) -> usize {
    let lower = rel_path.to_ascii_lowercase();
    if lower.ends_with("/main.rs")
        || lower == "main.rs"
        || lower.ends_with("/main.py")
        || lower.ends_with("main.go")
        || lower.contains("/cli/")
        || lower.contains("hunkweave-cli")
    {
        1
    } else if lower.contains("/routes/")
        || lower.contains("/api/")
        || lower.contains("/controllers/")
        || lower.contains("/handlers/")
        || lower.contains("/components/")
        || lower.ends_with(".tsx")
        || lower.ends_with(".jsx")
    {
        2
    } else if lower.contains("store")
        || lower.contains("/db/")
        || lower.contains("schema")
        || lower.contains("migration")
        || lower.contains("repository")
    {
        4
    } else {
        3
    }
}

fn is_test_path(rel_path: &str) -> bool {
    let lower = rel_path.to_ascii_lowercase();
    lower.contains("/tests/")
        || lower.starts_with("tests/")
        || lower.contains(".test.")
        || lower.contains(".spec.")
        || lower.ends_with("_test.rs")
        || lower.ends_with("_test.go")
        || lower.ends_with("test.kt")
}

fn is_stopword(w: &str) -> bool {
    matches!(
        w,
        "the" | "and" | "for" | "with" | "how" | "where" | "what" | "add" | "new" | "fix" | "change"
            | "from" | "this" | "that" | "into" | "does"
    )
}

fn file_basename(rel_path: &str) -> &str {
    rel_path.rsplit('/').next().unwrap_or(rel_path)
}

fn sanitize_mermaid_id(name: &str) -> String {
    let clean: String = name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect();
    if clean.is_empty() {
        "File".to_string()
    } else {
        clean
    }
}

fn read_latest_commit_subjects(repo_root: &Path, files: &[String]) -> Vec<FileGitNote> {
    let mut notes = Vec::new();
    for rel in files.iter().take(10) {
        let Ok(out) = Command::new("git")
            .arg("-C")
            .arg(repo_root)
            .env("GIT_TERMINAL_PROMPT", "0")
            .args(["log", "-n", "1", "--format=%s", "--", rel])
            .output()
        else {
            continue;
        };
        if !out.status.success() {
            continue;
        }
        let subject = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if !subject.is_empty() {
            notes.push(FileGitNote {
                rel_path: rel.clone(),
                commit_subject: subject,
            });
        }
    }
    notes
}

fn find_similar_commits(repo_root: &Path, keywords: &[String]) -> Vec<CommitHint> {
    let Some(first) = keywords.first() else {
        return Vec::new();
    };
    let Ok(out) = Command::new("git")
        .arg("-C")
        .arg(repo_root)
        .env("GIT_TERMINAL_PROMPT", "0")
        .args([
            "log",
            "-n",
            "3",
            "--regexp-ignore-case",
            "--grep",
            first,
            "--format=%h\t%s",
        ])
        .output()
    else {
        return Vec::new();
    };
    if !out.status.success() {
        return Vec::new();
    }
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|line| {
            let (sha, subject) = line.split_once('\t')?;
            Some(CommitHint {
                short_sha: sha.trim().to_string(),
                subject: subject.trim().to_string(),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn builds_tour_locates_tasks_and_traces_cross_file_flow() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = StateStore::open(&dir.path().join("state.db")).expect("store");
        let repo = dir.path().join("demo");
        fs::create_dir_all(repo.join("src/routes")).unwrap();
        fs::create_dir_all(repo.join("tests")).unwrap();
        fs::write(repo.join("Cargo.toml"), "[package]\nname = \"demo\"\n").unwrap();
        fs::write(
            repo.join("src/main.rs"),
            "fn main() { handle_verify(); }\n",
        )
        .unwrap();
        fs::write(
            repo.join("src/routes/verify.rs"),
            "pub fn handle_verify() { persist_review(); }\n",
        )
        .unwrap();
        fs::write(
            repo.join("src/store.rs"),
            "pub fn persist_review() {}\n",
        )
        .unwrap();
        fs::write(
            repo.join("tests/verify_test.rs"),
            "fn test_verify() { handle_verify(); }\n",
        )
        .unwrap();

        let eps = detect_repo_entrypoints(&repo);
        assert!(eps.iter().any(|e| e.rel_path == "Cargo.toml"));
        assert!(eps.iter().any(|e| e.rel_path == "src/main.rs"));

        let tour = build_architectural_tour(&store, &repo, None, "arch", &[]).expect("tour");
        assert!(!tour.chapters.is_empty());
        assert!(tour.selected_files.iter().any(|f| f == "src/main.rs"));
        assert!(tour.selected_files.iter().any(|f| f == "src/store.rs"));

        let located = locate_task_files(&store, &repo, "verify review", &[]).expect("locate");
        assert!(located.files.iter().any(|f| f.rel_path == "src/routes/verify.rs"));
        assert!(located.test_files.iter().any(|f| f == "tests/verify_test.rs"));

        let trace = trace_execution_flow(&store, &repo, "src/main.rs", 5).expect("trace");
        assert_eq!(trace.steps.len(), 3);
        assert_eq!(trace.steps[0].file_path, "src/main.rs");
        assert_eq!(trace.steps[1].file_path, "src/routes/verify.rs");
        assert_eq!(trace.steps[2].file_path, "src/store.rs");
        assert!(trace.mermaid_sequence.contains("sequenceDiagram"));
    }
}
