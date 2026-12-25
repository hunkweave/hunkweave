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

fn git_last_commit_info(repo_root: &Path, rel_path: &str) -> (Option<i64>, usize) {
    let Ok(out) = Command::new("git")
        .arg("-C")
        .arg(repo_root)
        .args(["log", "-1", "--format=%H %ct", "--", rel_path])
        .output()
    else {
        return (None, 0);
    };
    if !out.status.success() {
        return (None, 0);
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut parts = text.trim().split_whitespace();
    let Some(sha) = parts.next() else {
        return (None, 0);
    };
    let ts = parts.next().and_then(|s| s.parse::<i64>().ok());
    let count = Command::new("git")
        .arg("-C")
        .arg(repo_root)
        .args(["rev-list", "--count", &format!("{sha}..HEAD")])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| String::from_utf8_lossy(&o.stdout).trim().parse::<usize>().ok())
        .unwrap_or(0);
    (ts, count)
}

fn recent_module_churn(repo_root: &Path) -> HashMap<String, usize> {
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
        let norm = trimmed.replace('\\', "/");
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
    churn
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

    let mut files = Vec::new();
    for (rel, kind) in HEALTH_ROOT_FILES {
        let path = repo_root.join(rel);
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let (last_updated_unix, commits_since_update) = git_last_commit_info(repo_root, rel);
        let status = if commits_since_update >= 10 {
            "stale"
        } else {
            "fresh"
        };
        files.push(ContextFileStatus {
            rel_path: (*rel).to_string(),
            kind: (*kind).to_string(),
            bytes: meta.len(),
            last_updated_unix,
            commits_since_update,
            status: status.to_string(),
        });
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
            let (last_updated_unix, commits_since_update) = git_last_commit_info(repo_root, &rel);
            let status = if commits_since_update >= 10 {
                "stale"
            } else {
                "fresh"
            };
            files.push(ContextFileStatus {
                rel_path: rel,
                kind: "docs".to_string(),
                bytes: meta.len(),
                last_updated_unix,
                commits_since_update,
                status: status.to_string(),
            });
        }
    }

    let churn = recent_module_churn(repo_root);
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
        fs::write(dir.path().join("CONTRIBUTING.md"), &"x".repeat(500)).unwrap();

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
}
