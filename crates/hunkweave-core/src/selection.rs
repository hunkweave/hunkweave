//! What a review reviews: enough to rebuild it from its id.

use std::path::PathBuf;

use crate::git::{DiffScope, RepoInput};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct ReviewSelection {
    pub repos: Vec<RepoInput>,
    #[serde(default)]
    pub spec_paths: Vec<PathBuf>,
    #[serde(default)]
    pub intent: Option<String>,
    /// Synthetic spec texts that have no file (PR title and description).
    #[serde(default)]
    pub extra_specs: Vec<(String, String)>,
    /// Developer-curated editor context captured before the review starts.
    #[serde(default)]
    pub context_items: Vec<ReviewContextItem>,
    #[serde(default)]
    pub session_name: Option<String>,
    pub strategy: String,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub exclude_globs: Vec<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub ignore_whitespace: bool,
    /// Source review for a separately collected verification review.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verification_parent_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct ReviewContextItem {
    pub name: String,
    pub content: String,
}

/// Trims, drops empty patterns, and deduplicates `raw` preserving order.
pub fn normalize_exclude_globs(raw: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(raw.len());
    for entry in raw {
        let trimmed = entry.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !out.iter().any(|existing| existing == trimmed) {
            out.push(trimmed.to_string());
        }
    }
    out
}

fn scope_key(repo: &RepoInput) -> String {
    if let Some(url) = &repo.pr_url {
        return format!("pr:{url}");
    }
    let key = match &repo.scope {
        DiffScope::WorkingTree { staged_only: true } => "staged".to_string(),
        DiffScope::WorkingTree { staged_only: false } => "worktree".to_string(),
        DiffScope::Unstaged => "unstaged".to_string(),
        DiffScope::Range(r) => format!("range:{r}"),
        DiffScope::RangePlusWorkingTree(r) => format!("range+worktree:{r}"),
        DiffScope::CommitRefs { base_sha, head_sha } => format!("commits:{base_sha}..{head_sha}"),
    };
    // Only appended when set, so ids saved before the flag existed are unchanged.
    if repo.exclude_untracked {
        format!("{key}:no-untracked")
    } else {
        key
    }
}

fn scope_label(repo: &RepoInput) -> String {
    if let Some(url) = &repo.pr_url {
        let mut tail: Vec<&str> = url.trim_end_matches('/').rsplit('/').take(2).collect();
        tail.reverse();
        return tail.join("/");
    }
    let label = match &repo.scope {
        DiffScope::WorkingTree { staged_only: true } => "staged".to_string(),
        DiffScope::WorkingTree { staged_only: false } => "uncommitted".to_string(),
        DiffScope::Unstaged => "unstaged".to_string(),
        DiffScope::Range(r) => r.clone(),
        DiffScope::RangePlusWorkingTree(r) => format!("{r} + uncommitted"),
        DiffScope::CommitRefs { base_sha, head_sha } => {
            let short = |s: &str| s.chars().take(8).collect::<String>();
            format!("{}..{}", short(base_sha), short(head_sha))
        }
    };
    if repo.exclude_untracked {
        format!("{label} (tracked only)")
    } else {
        label
    }
}

fn hash_part(hasher: &mut blake3::Hasher, part: &str) {
    hasher.update(&(part.len() as u64).to_le_bytes());
    hasher.update(part.as_bytes());
}

impl ReviewSelection {
    /// The same selection always has the same id, whatever order it was built in.
    pub fn review_id(&self) -> String {
        // A PR is identified by its URL, wherever it is checked out.
        let mut repos: Vec<(String, String, String)> = self
            .repos
            .iter()
            .map(|r| {
                let root = if r.pr_url.is_some() {
                    String::new()
                } else {
                    r.root.to_string_lossy().to_string()
                };
                (r.repo_id.clone(), root, scope_key(r))
            })
            .collect();
        repos.sort();
        let mut specs: Vec<String> = self
            .spec_paths
            .iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect();
        specs.sort();
        let mut extra: Vec<&str> = self.extra_specs.iter().map(|(n, _)| n.as_str()).collect();
        extra.sort_unstable();

        let mut hasher = blake3::Hasher::new();
        hasher.update(&(repos.len() as u64).to_le_bytes());
        for (repo_id, root, scope) in &repos {
            hash_part(&mut hasher, repo_id);
            hash_part(&mut hasher, root);
            hash_part(&mut hasher, scope);
        }
        hasher.update(&(specs.len() as u64).to_le_bytes());
        for spec in &specs {
            hash_part(&mut hasher, spec);
        }
        hash_part(
            &mut hasher,
            self.intent.as_deref().map(str::trim).unwrap_or(""),
        );
        hasher.update(&(extra.len() as u64).to_le_bytes());
        for name in extra {
            hash_part(&mut hasher, name);
        }
        if !self.context_items.is_empty() {
            let mut context_items = self.context_items.iter().collect::<Vec<_>>();
            context_items.sort_by(|a, b| (&a.name, &a.content).cmp(&(&b.name, &b.content)));
            hasher.update(&(context_items.len() as u64).to_le_bytes());
            for item in context_items {
                hash_part(&mut hasher, &item.name);
                hash_part(&mut hasher, &item.content);
            }
        }
        hash_part(
            &mut hasher,
            self.session_name.as_deref().map(str::trim).unwrap_or(""),
        );
        if !self.exclude_globs.is_empty() {
            let mut excludes = normalize_exclude_globs(&self.exclude_globs);
            excludes.sort();
            hasher.update(&(excludes.len() as u64).to_le_bytes());
            for pattern in &excludes {
                hash_part(&mut hasher, pattern);
            }
        }
        if self.ignore_whitespace {
            hash_part(&mut hasher, "ignore_whitespace");
        }
        format!("rv-{}", &hasher.finalize().to_hex()[..16])
    }

    pub fn title(&self) -> String {
        let repo_title = self
            .repos
            .iter()
            .map(|r| format!("{} {}", r.repo_id, scope_label(r)))
            .collect::<Vec<_>>()
            .join(" + ");
        if !repo_title.is_empty() {
            return repo_title;
        }
        self.context_items
            .iter()
            .map(|item| item.name.as_str())
            .chain(
                self.spec_paths
                    .iter()
                    .filter_map(|path| path.file_name().and_then(|n| n.to_str())),
            )
            .take(3)
            .collect::<Vec<_>>()
            .join(" + ")
    }
}
