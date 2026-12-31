//! Repository convention and AI context discovery helpers.

use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::process::Command;

use serde::{Deserialize, Serialize};

use crate::noise::redact_sensitive_content;

/// Health status for one discovered repository context or documentation file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContextFileStatus {
    pub rel_path: String,
    pub kind: String,
    pub bytes: u64,
    pub last_updated_unix: Option<i64>,
    pub commits_since_update: usize,
    pub status: String,
}

/// Context coverage status for a top-level code module/directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModuleContextCoverage {
    pub module: String,
    pub has_context: bool,
    pub recent_commits: usize,
    pub status: String,
}

/// Aggregate context health report for a repository.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RepoContextHealth {
    pub repo_name: String,
    pub files: Vec<ContextFileStatus>,
    pub modules: Vec<ModuleContextCoverage>,
    pub fresh_count: usize,
    pub stale_count: usize,
    pub missing_module_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_file: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct HunkweaveToml {
    #[serde(default)]
    context: HunkweaveTomlContext,
}

#[derive(Debug, Default, Deserialize)]
struct HunkweaveTomlContext {
    #[serde(default)]
    files: Vec<String>,
    #[serde(default)]
    dirs: Vec<String>,
}

fn load_hunkweave_context_config(repo_root: &Path) -> (Option<String>, Vec<String>, Vec<String>) {
    let cfg_path = repo_root.join(".hunkweave.toml");
    let Ok(raw) = fs::read_to_string(&cfg_path) else {
        return (None, Vec::new(), Vec::new());
    };
    let Ok(parsed) = toml::from_str::<HunkweaveToml>(&raw) else {
        return (Some(".hunkweave.toml".to_string()), Vec::new(), Vec::new());
    };
    (
        Some(".hunkweave.toml".to_string()),
        parsed.context.files,
        parsed.context.dirs,
    )
}

const HEALTH_ROOT_FILES: &[(&str, &str)] = &[
    ("AGENTS.md", "ai_rules"),
    ("CLAUDE.md", "ai_rules"),
    (".cursorrules", "ai_rules"),
    (".github/copilot-instructions.md", "ai_rules"),
    ("README.md", "readme"),
    ("CONTRIBUTING.md", "docs"),
    (".hunkweaveignore", "ignore"),
];

fn git_cmd(repo_root: &Path) -> Command {
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(repo_root)
        .env("GIT_TERMINAL_PROMPT", "0");
    cmd
}

type FileHistoryMap = HashMap<String, (Option<i64>, usize)>;
type ModuleChurnMap = HashMap<String, usize>;

fn collect_git_history_stats(repo_root: &Path) -> (FileHistoryMap, ModuleChurnMap, bool) {
    let mut last_touch: HashMap<String, (Option<i64>, usize)> = HashMap::new();
    let mut churn: HashMap<String, usize> = HashMap::new();
    let Ok(out) = git_cmd(repo_root)
        .args(["log", "-n", "200", "--name-only", "--format=COMMIT %ct"])
        .output()
    else {
        return (last_touch, churn, false);
    };
    if !out.status.success() {
        return (last_touch, churn, false);
    }

    let mut commit_idx: Option<usize> = None;
    let mut current_ts: Option<i64> = None;
    for line in String::from_utf8_lossy(&out.stdout).lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("COMMIT ") {
            let next = commit_idx.map(|i| i + 1).unwrap_or(0);
            commit_idx = Some(next);
            current_ts = rest.trim().parse::<i64>().ok();
            continue;
        }
        let Some(idx) = commit_idx else {
            continue;
        };
        let norm = trimmed.replace('\\', "/");
        last_touch
            .entry(norm.clone())
            .or_insert((current_ts, idx));
        if idx < 50 {
            let segs: Vec<&str> = norm.split('/').collect();
            let key = if segs.len() >= 2
                && matches!(segs[0], "crates" | "packages" | "apps" | "services")
            {
                format!("{}/{}", segs[0], segs[1])
            } else if segs.len() >= 2 {
                segs[0].to_string()
            } else {
                "(root)".to_string()
            };
            *churn.entry(key).or_insert(0) += 1;
        }
    }
    (last_touch, churn, commit_idx.is_some())
}

fn tracked_context_files(repo_root: &Path, rel_paths: &[String]) -> std::collections::HashSet<String> {
    let mut tracked = std::collections::HashSet::new();
    if rel_paths.is_empty() {
        return tracked;
    }
    let mut cmd = git_cmd(repo_root);
    cmd.args(["ls-files", "-z", "--"]).args(rel_paths);
    if let Ok(out) = cmd.output()
        && out.status.success()
    {
        for rec in out.stdout.split(|&b| b == 0) {
            if !rec.is_empty()
                && let Ok(s) = std::str::from_utf8(rec)
            {
                tracked.insert(s.replace('\\', "/"));
            }
        }
    }
    tracked
}

fn collect_docs_md(root: &Path, dir: &Path, depth: usize, out: &mut Vec<String>) {
    if depth > 3 || out.len() >= 40 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if out.len() >= 40 {
            break;
        }
        let path = entry.path();
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        if ft.is_dir() {
            let name = entry.file_name();
            if name != ".git" && name != "node_modules" && name != "target" {
                collect_docs_md(root, &path, depth + 1, out);
            }
        } else if ft.is_file()
            && path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("md"))
            && let Ok(rel) = path.strip_prefix(root)
        {
            out.push(rel.to_string_lossy().replace('\\', "/"));
        }
    }
}

/// Scans `repo_root` for AI/human context files, staleness vs recent git history,
/// and module-level context coverage.
pub fn scan_repo_context(repo_root: &Path) -> RepoContextHealth {
    let repo_name = repo_root
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "repository".to_string());

    let (last_touch, churn, has_commits) = collect_git_history_stats(repo_root);
    let mut candidates: Vec<(String, &'static str, u64)> = Vec::new();
    for (rel, kind) in HEALTH_ROOT_FILES {
        let path = repo_root.join(rel);
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        candidates.push(((*rel).to_string(), *kind, meta.len()));
    }

    let docs_dir = repo_root.join("docs");
    if docs_dir.is_dir() {
        let mut doc_paths = Vec::new();
        collect_docs_md(repo_root, &docs_dir, 0, &mut doc_paths);
        doc_paths.sort();
        for rel in doc_paths {
            let path = repo_root.join(&rel);
            let Ok(meta) = fs::metadata(&path) else {
                continue;
            };
            candidates.push((rel, "docs", meta.len()));
        }
    }

    // Optional `.hunkweave.toml` custom context files & directories.
    let (config_file, extra_files, extra_dirs) = load_hunkweave_context_config(repo_root);
    let mut seen_rel: std::collections::HashSet<String> =
        candidates.iter().map(|(r, _, _)| r.clone()).collect();
    for raw in extra_files {
        let rel = raw.trim().replace('\\', "/");
        if rel.is_empty()
            || rel.contains("..")
            || crate::noise::is_sensitive_path(&rel, &[])
            || !seen_rel.insert(rel.clone())
        {
            continue;
        }
        let Ok(meta) = fs::metadata(repo_root.join(&rel)) else {
            continue;
        };
        if meta.is_file() {
            candidates.push((rel, "docs", meta.len()));
        }
    }
    for raw_dir in extra_dirs {
        let rel_dir = raw_dir.trim().trim_end_matches('/').replace('\\', "/");
        if rel_dir.is_empty() || rel_dir.contains("..") {
            continue;
        }
        let dir_path = repo_root.join(&rel_dir);
        if !dir_path.is_dir() {
            continue;
        }
        let mut doc_paths = Vec::new();
        collect_docs_md(repo_root, &dir_path, 0, &mut doc_paths);
        doc_paths.sort();
        for rel in doc_paths {
            if crate::noise::is_sensitive_path(&rel, &[]) || !seen_rel.insert(rel.clone()) {
                continue;
            }
            let Ok(meta) = fs::metadata(repo_root.join(&rel)) else {
                continue;
            };
            candidates.push((rel, "docs", meta.len()));
        }
    }

    let missing_paths: Vec<String> = if has_commits {
        candidates
            .iter()
            .filter(|(rel, _, _)| !last_touch.contains_key(rel.as_str()))
            .map(|(rel, _, _)| rel.clone())
            .collect()
    } else {
        Vec::new()
    };
    let tracked_missing = tracked_context_files(repo_root, &missing_paths);

    let mut files = Vec::with_capacity(candidates.len());
    for (rel, kind, bytes) in candidates {
        let (last_updated_unix, commits_since_update) =
            if let Some(&(ts, count)) = last_touch.get(rel.as_str()) {
                (ts, count)
            } else if has_commits && tracked_missing.contains(rel.as_str()) {
                (None, 200)
            } else {
                (None, 0)
            };
        let status = if commits_since_update >= 10 {
            "stale"
        } else {
            "fresh"
        };
        files.push(ContextFileStatus {
            rel_path: rel,
            kind: kind.to_string(),
            bytes,
            last_updated_unix,
            commits_since_update,
            status: status.to_string(),
        });
    }
    let mut module_candidates: Vec<(String, std::path::PathBuf)> = Vec::new();
    for top in ["src", "web", "lib"] {
        let p = repo_root.join(top);
        if p.is_dir() {
            module_candidates.push((top.to_string(), p));
        }
    }
    for container in ["crates", "packages", "apps", "services"] {
        let c = repo_root.join(container);
        if let Ok(entries) = fs::read_dir(&c) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    let name = entry.file_name().to_string_lossy().to_string();
                    module_candidates.push((format!("{container}/{name}"), p));
                }
            }
        }
    }
    module_candidates.sort_by(|a, b| a.0.cmp(&b.0));

    let mut modules = Vec::new();
    for (mod_name, mod_path) in module_candidates {
        let has_context = ["README.md", "AGENTS.md", "CLAUDE.md"]
            .iter()
            .any(|f| mod_path.join(f).is_file());
        let recent_commits = churn.get(&mod_name).copied().unwrap_or(0);
        modules.push(ModuleContextCoverage {
            module: mod_name,
            has_context,
            recent_commits,
            status: if has_context { "covered" } else { "missing" }.to_string(),
        });
    }

    let fresh_count = files.iter().filter(|f| f.status == "fresh").count();
    let stale_count = files.iter().filter(|f| f.status == "stale").count();
    let missing_module_count = modules.iter().filter(|m| !m.has_context).count();

    RepoContextHealth {
        repo_name,
        files,
        modules,
        fresh_count,
        stale_count,
        missing_module_count,
        config_file,
    }
}

/// Priority-ordered root convention/context files read automatically for AI drift checks.
pub const CONVENTION_FILE_CANDIDATES: &[&str] = &[
    "AGENTS.md",
    "CLAUDE.md",
    ".cursorrules",
    ".github/copilot-instructions.md",
    "CONTRIBUTING.md",
];

/// Discovers non-empty repository convention files under `repo_root`, redacting secrets and
/// bounding total returned characters to `max_total_chars`.
pub fn discover_repo_conventions(repo_root: &Path, max_total_chars: usize) -> Vec<(String, String)> {
    if max_total_chars == 0 {
        return Vec::new();
    }

    let mut found = Vec::new();
    let mut remaining = max_total_chars;

    for rel in CONVENTION_FILE_CANDIDATES {
        if remaining == 0 {
            break;
        }
        let Ok(raw) = crate::git::read_repo_file_bounded(repo_root, rel, 256 * 1024) else {
            continue;
        };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let redacted = redact_sensitive_content(trimmed);
        let clipped: String = redacted.chars().take(remaining).collect();
        let taken = clipped.chars().count();
        if taken == 0 {
            continue;
        }
        remaining = remaining.saturating_sub(taken);
        found.push(((*rel).to_string(), clipped));
    }

    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discovers_conventions_in_priority_order_and_bounds_chars() {
        let dir = tempfile::tempdir().expect("tempdir");
        fs::write(dir.path().join("CLAUDE.md"), "Use Result everywhere.\n").unwrap();
        fs::write(dir.path().join("AGENTS.md"), "Never unwrap in server routes.\n").unwrap();
        fs::write(dir.path().join("CONTRIBUTING.md"), "x".repeat(500)).unwrap();

        let entries = discover_repo_conventions(dir.path(), 80);
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].0, "AGENTS.md");
        assert_eq!(entries[1].0, "CLAUDE.md");
        let total_chars: usize = entries.iter().map(|(_, body)| body.chars().count()).sum();
        assert!(total_chars <= 80);
    }

    #[test]
    fn ignores_empty_and_zero_budget() {
        let dir = tempfile::tempdir().expect("tempdir");
        fs::write(dir.path().join("AGENTS.md"), "   \n  ").unwrap();
        assert!(discover_repo_conventions(dir.path(), 1000).is_empty());

        fs::write(dir.path().join("CLAUDE.md"), "rules").unwrap();
        assert!(discover_repo_conventions(dir.path(), 0).is_empty());
    }

    #[test]
    fn scans_repo_context_files_and_module_coverage() {
        let dir = tempfile::tempdir().expect("tempdir");
        fs::write(dir.path().join("AGENTS.md"), "# Agent rules\n").unwrap();
        fs::create_dir_all(dir.path().join("docs")).unwrap();
        fs::write(dir.path().join("docs/arch.md"), "# Architecture\n").unwrap();
        fs::create_dir_all(dir.path().join("crates/core")).unwrap();
        fs::write(dir.path().join("crates/core/README.md"), "# Core\n").unwrap();
        fs::create_dir_all(dir.path().join("crates/web")).unwrap();

        let health = scan_repo_context(dir.path());
        assert_eq!(health.fresh_count, 2);
        assert_eq!(health.stale_count, 0);
        assert!(health.files.iter().any(|f| f.rel_path == "AGENTS.md" && f.kind == "ai_rules"));
        assert!(health.files.iter().any(|f| f.rel_path == "docs/arch.md" && f.kind == "docs"));
        assert!(health.modules.iter().any(|m| m.module == "crates/core" && m.has_context));
        assert!(health.modules.iter().any(|m| m.module == "crates/web" && !m.has_context));
        assert_eq!(health.missing_module_count, 1);
    }

    #[cfg(unix)]
    #[test]
    fn skips_symlinked_convention_files_pointing_outside_repo() {
        let outside = tempfile::tempdir().expect("outside tempdir");
        let secret = outside.path().join("secret.txt");
        fs::write(&secret, "TOP_SECRET_TOKEN=xyz").unwrap();

        let repo = tempfile::tempdir().expect("repo tempdir");
        std::os::unix::fs::symlink(&secret, repo.path().join("AGENTS.md")).unwrap();

        let entries = discover_repo_conventions(repo.path(), 4000);
        assert!(entries.is_empty(), "symlinked AGENTS.md must not be read");
    }

    #[test]
    fn honors_hunkweave_toml_context_config_and_skips_sensitive() {
        let dir = tempfile::tempdir().expect("tempdir");
        fs::create_dir_all(dir.path().join("architecture")).unwrap();
        fs::write(
            dir.path().join("architecture/overview.md"),
            "# Overview\n",
        )
        .unwrap();
        fs::write(dir.path().join("HANDBOOK.md"), "# Team handbook\n").unwrap();
        fs::write(
            dir.path().join(".hunkweave.toml"),
            "[context]\nfiles = [\"HANDBOOK.md\", \".env\"]\ndirs = [\"architecture\"]\n",
        )
        .unwrap();
        fs::write(dir.path().join(".env"), "SECRET=1").unwrap();

        let health = scan_repo_context(dir.path());
        assert_eq!(health.config_file.as_deref(), Some(".hunkweave.toml"));
        assert!(health.files.iter().any(|f| f.rel_path == "HANDBOOK.md"));
        assert!(health.files.iter().any(|f| f.rel_path == "architecture/overview.md"));
        assert!(!health.files.iter().any(|f| f.rel_path == ".env"));
    }
}
