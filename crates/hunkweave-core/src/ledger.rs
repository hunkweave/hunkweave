use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::config::IgnoreMatcher;
use crate::git::{RawFileDiff, RawRepoDiff};
use crate::noise::{
    classify_file_role, classify_noise, contains_sensitive_content, is_sensitive_path,
    summarize_bulk_diff, validate_sensitive_globs,
};
use crate::types::{
    BulkSummary, ContentHash, CoreError, FileEntry, FileRole, FileStatus, HunkEntry, HunkId,
    HunkLedger, NoiseClass, RepoId, RepoInfo,
};

/// Sanitized hunk payload safe for AI analysis (omitted entirely for sensitive, generated, or bulk files).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SanitizedHunkDigest {
    pub id: String,
    pub content_hash: String,
    pub old_start: usize,
    pub old_count: usize,
    pub new_start: usize,
    pub new_count: usize,
    pub header: String,
    pub context_hint: Option<String>,
    pub added_lines: usize,
    pub removed_lines: usize,
    #[serde(default)]
    pub lines: Vec<String>,
}

/// Sanitized file digest passed to AI analyzers, enforcing Secret Guard and noise folding.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SanitizedFileDigest {
    pub repo_id: String,
    pub rel_path: String,
    pub role: FileRole,
    pub noise: NoiseClass,
    pub is_sensitive: bool,
    pub bulk_summary: Option<BulkSummary>,
    pub hunks: Vec<SanitizedHunkDigest>,
}

/// Builds a deterministic `HunkLedger` from raw repository diffs, applying `.hunkweaveignore` filtering,
/// deterministic file-role & noise classification, `BulkData` folding, sensitive-file tagging,
/// and stable `HunkId` / `ContentHash` assignment.
pub fn build_hunk_ledger(
    diffs: Vec<RawRepoDiff>,
    ignore: &HashMap<String, IgnoreMatcher>,
    bulk_threshold: usize,
    extra_sensitive_globs: &[String],
) -> Result<HunkLedger, CoreError> {
    validate_sensitive_globs(extra_sensitive_globs)?;

    let mut used_repo_ids = HashSet::new();
    let mut used_file_keys: HashSet<(String, String)> = HashSet::new();
    let mut repos = Vec::with_capacity(diffs.len());
    let mut files = Vec::new();

    for raw_repo in diffs {
        let final_repo_id =
            disambiguate_repo_id(&raw_repo.repo_id, &raw_repo.root, &mut used_repo_ids);
        let matcher = ignore
            .get(&final_repo_id)
            .or_else(|| ignore.get(&raw_repo.repo_id));

        repos.push(RepoInfo {
            repo_id: RepoId::from(final_repo_id.clone()),
            root: raw_repo.root.to_string_lossy().to_string(),
            branch: raw_repo.branch,
            range_label: raw_repo.range_label,
            stream_key: raw_repo.stream_key,
            pr_url: raw_repo.pr_url,
            is_readonly_cache: raw_repo.is_readonly_cache,
        });

        for raw_file in raw_repo.files {
            // `.hunkweaveignore` matches fold as `Generated` (never dropped, per DESIGN.md §4/§6).
            let ignored = matcher.is_some_and(|m| m.is_ignored(Path::new(&raw_file.rel_path)));

            let role = classify_file_role(&raw_file.rel_path);
            let is_sensitive = is_sensitive_path(&raw_file.rel_path, extra_sensitive_globs)
                || raw_file
                    .old_path
                    .as_deref()
                    .is_some_and(|old| is_sensitive_path(old, extra_sensitive_globs))
                || raw_file
                    .hunks
                    .iter()
                    .flat_map(|h| &h.lines)
                    .any(|l| contains_sensitive_content(l));
            let noise = classify_raw_file_noise(&raw_file, bulk_threshold, ignored);

            let file_hash_hex = blake3::hash(raw_file.rel_path.as_bytes()).to_hex();
            // A repeated path (or an 8-hex collision) gets a suffixed key so HunkIds stay unique.
            let file_key =
                unique_file_key(&final_repo_id, &file_hash_hex[..8], &mut used_file_keys);
            let file_hash_8 = file_key.as_str();

            let changed_lines = raw_file.added_lines.saturating_add(raw_file.removed_lines);
            let changed_bytes: usize = raw_file
                .hunks
                .iter()
                .flat_map(|h| &h.lines)
                .map(|l| l.len())
                .sum();
            let fold = raw_file.is_binary
                || noise == NoiseClass::BulkData
                || (noise == NoiseClass::Generated
                    && (changed_lines > bulk_threshold || changed_bytes > 200 * 1024));
            let (hunks, bulk_summary) = if fold {
                build_bulk_placeholder(&final_repo_id, file_hash_8, &raw_file)
            } else if raw_file.hunks.is_empty() {
                let meta = build_meta_placeholder(&final_repo_id, file_hash_8, &raw_file);
                (vec![meta], None)
            } else {
                let hunks = build_normal_hunks(&final_repo_id, file_hash_8, &raw_file);
                (hunks, None)
            };

            files.push(FileEntry {
                repo_id: RepoId::from(final_repo_id.clone()),
                rel_path: raw_file.rel_path,
                old_path: raw_file.old_path,
                status: raw_file.status,
                role,
                noise,
                is_sensitive,
                is_binary: raw_file.is_binary,
                added_lines: raw_file.added_lines,
                removed_lines: raw_file.removed_lines,
                head_line_count: raw_file.head_line_count,
                bulk_summary,
                hunks,
            });
        }
    }

    Ok(HunkLedger { repos, files })
}

/// Builds AI-safe file digests from a `HunkLedger`.
///
/// - Sensitive files (`is_sensitive == true`) have all hunk lines and `bulk_summary` previews omitted.
/// - `Generated` and `BulkData` files omit raw hunk lines, preserving `bulk_summary` when present.
/// - Non-sensitive `HandWritten` files retain their hunks for AI story generation.
pub fn build_ai_input_digests(ledger: &HunkLedger) -> Vec<SanitizedFileDigest> {
    ledger
        .files
        .iter()
        .map(|file| {
            if file.is_sensitive {
                return SanitizedFileDigest {
                    repo_id: file.repo_id.0.clone(),
                    rel_path: file.rel_path.clone(),
                    role: file.role,
                    noise: file.noise,
                    is_sensitive: true,
                    bulk_summary: None,
                    hunks: Vec::new(),
                };
            }

            if matches!(file.noise, NoiseClass::Generated | NoiseClass::BulkData) {
                return SanitizedFileDigest {
                    repo_id: file.repo_id.0.clone(),
                    rel_path: file.rel_path.clone(),
                    role: file.role,
                    noise: file.noise,
                    is_sensitive: false,
                    bulk_summary: file.bulk_summary.clone(),
                    hunks: Vec::new(),
                };
            }

            let hunks = file
                .hunks
                .iter()
                .map(|hunk| SanitizedHunkDigest {
                    id: hunk.id.0.clone(),
                    content_hash: hunk.content_hash.0.clone(),
                    old_start: hunk.old_start,
                    old_count: hunk.old_count,
                    new_start: hunk.new_start,
                    new_count: hunk.new_count,
                    header: hunk.header.clone(),
                    context_hint: hunk.context_hint.clone(),
                    added_lines: hunk.added_lines,
                    removed_lines: hunk.removed_lines,
                    lines: hunk.lines.clone(),
                })
                .collect();

            SanitizedFileDigest {
                repo_id: file.repo_id.0.clone(),
                rel_path: file.rel_path.clone(),
                role: file.role,
                noise: file.noise,
                is_sensitive: false,
                bulk_summary: file.bulk_summary.clone(),
                hunks,
            }
        })
        .collect()
}

fn classify_raw_file_noise(
    raw_file: &RawFileDiff,
    bulk_threshold: usize,
    ignored: bool,
) -> NoiseClass {
    if raw_file.is_binary {
        let base = classify_noise(
            &raw_file.rel_path,
            &[],
            0,
            0,
            raw_file.git_attr_generated,
            ignored,
            bulk_threshold,
        );
        return if base == NoiseClass::Generated {
            NoiseClass::Generated
        } else {
            NoiseClass::BulkData
        };
    }

    let total_changed = raw_file.added_lines.saturating_add(raw_file.removed_lines);
    let total_hunk_bytes: usize = raw_file
        .hunks
        .iter()
        .flat_map(|h| &h.lines)
        .map(|l| l.len())
        .sum();
    let any_huge_line = raw_file
        .head_lines
        .iter()
        .chain(raw_file.hunks.iter().flat_map(|h| &h.lines))
        .any(|l| l.len() > 2000);

    if total_changed <= bulk_threshold
        && total_hunk_bytes <= 200 * 1024
        && !any_huge_line
        && !raw_file.head_lines.is_empty()
    {
        return classify_noise(
            &raw_file.rel_path,
            &raw_file.head_lines,
            raw_file.added_lines,
            raw_file.removed_lines,
            raw_file.git_attr_generated,
            ignored,
            bulk_threshold,
        );
    }

    // Preserve top-20 file header lines first (when available), then append diff lines so
    // bulk/code heuristics inspect the full changed body even after a >32-line file preamble.
    let mut inspection_lines = raw_file.head_lines.clone();
    for hunk in &raw_file.hunks {
        for line in &hunk.lines {
            let stripped = line
                .strip_prefix('+')
                .or_else(|| line.strip_prefix('-'))
                .or_else(|| line.strip_prefix(' '))
                .unwrap_or(line);
            inspection_lines.push(stripped.to_string());
        }
    }

    classify_noise(
        &raw_file.rel_path,
        &inspection_lines,
        raw_file.added_lines,
        raw_file.removed_lines,
        raw_file.git_attr_generated,
        ignored,
        bulk_threshold,
    )
}

fn build_bulk_placeholder(
    repo_id: &str,
    file_hash_8: &str,
    raw_file: &RawFileDiff,
) -> (Vec<HunkEntry>, Option<BulkSummary>) {
    let all_diff_lines: Vec<String> = raw_file
        .hunks
        .iter()
        .flat_map(|h| h.lines.iter().cloned())
        .collect();

    let mut summary = summarize_bulk_diff(&raw_file.rel_path, &all_diff_lines, raw_file.is_binary);
    summary.added_lines = raw_file.added_lines;
    summary.removed_lines = raw_file.removed_lines;

    let canonical_digest = if raw_file.is_binary {
        let mut hasher = blake3::Hasher::new();
        hash_str(&mut hasher, "binary");
        hash_str(&mut hasher, &raw_file.rel_path);
        *hasher.finalize().as_bytes()
    } else {
        canonical_plus_minus_digest(&all_diff_lines)
    };
    let content_hash = compute_content_hash(repo_id, &raw_file.rel_path, &canonical_digest, 0);
    let id = HunkId::from(format!("{repo_id}:{file_hash_8}:bulk"));

    let placeholder = HunkEntry {
        id,
        content_hash,
        repo_id: RepoId::from(repo_id.to_string()),
        file_path: raw_file.rel_path.clone(),
        old_start: if raw_file.removed_lines > 0 { 1 } else { 0 },
        old_count: raw_file.removed_lines,
        new_start: if raw_file.added_lines > 0 { 1 } else { 0 },
        new_count: raw_file.added_lines,
        header: if raw_file.is_binary {
            "@@ binary @@".to_string()
        } else {
            "@@ bulk @@".to_string()
        },
        context_hint: None,
        added_lines: raw_file.added_lines,
        removed_lines: raw_file.removed_lines,
        is_bulk_placeholder: true,
        lines: Vec::new(),
    };

    (vec![placeholder], Some(summary))
}

/// Zero-hunk files (pure rename, mode change, empty file) still need one hunk to be covered.
fn build_meta_placeholder(repo_id: &str, file_hash_8: &str, raw_file: &RawFileDiff) -> HunkEntry {
    let description = match (raw_file.status, raw_file.old_path.as_deref()) {
        (FileStatus::Renamed, Some(old)) => format!("renamed from {old} (no content change)"),
        (FileStatus::Renamed, None) => "renamed (no content change)".to_string(),
        (FileStatus::Added | FileStatus::Untracked, _) => "empty file added".to_string(),
        (FileStatus::Deleted, _) => "empty file deleted".to_string(),
        (FileStatus::Modified, _) => "mode change (no content change)".to_string(),
    };

    let mut hasher = blake3::Hasher::new();
    hash_str(&mut hasher, "meta");
    hash_str(&mut hasher, &description);
    let content_hash =
        compute_content_hash(repo_id, &raw_file.rel_path, hasher.finalize().as_bytes(), 0);

    HunkEntry {
        id: HunkId::from(format!("{repo_id}:{file_hash_8}:meta")),
        content_hash,
        repo_id: RepoId::from(repo_id.to_string()),
        file_path: raw_file.rel_path.clone(),
        old_start: 0,
        old_count: 0,
        new_start: 0,
        new_count: 0,
        header: "@@ meta @@".to_string(),
        context_hint: None,
        added_lines: 0,
        removed_lines: 0,
        is_bulk_placeholder: false,
        // `\` is the diff marker for a non-content line, so line counters skip it.
        lines: vec![format!("\\ {description}")],
    }
}

fn unique_file_key(repo_id: &str, hash_8: &str, used: &mut HashSet<(String, String)>) -> String {
    let mut key = hash_8.to_string();
    let mut suffix = 2usize;
    while !used.insert((repo_id.to_string(), key.clone())) {
        key = format!("{hash_8}-{suffix}");
        suffix += 1;
    }
    key
}

fn build_normal_hunks(repo_id: &str, file_hash_8: &str, raw_file: &RawFileDiff) -> Vec<HunkEntry> {
    let mut seen_occurrences: HashMap<[u8; 32], usize> = HashMap::new();
    let mut hunks = Vec::with_capacity(raw_file.hunks.len());

    for (hunk_idx, raw_hunk) in raw_file.hunks.iter().enumerate() {
        let canonical_digest = canonical_plus_minus_digest(&raw_hunk.lines);
        let occ_entry = seen_occurrences.entry(canonical_digest).or_insert(0);
        let occurrence_idx = *occ_entry;
        *occ_entry += 1;

        let content_hash = compute_content_hash(
            repo_id,
            &raw_file.rel_path,
            &canonical_digest,
            occurrence_idx,
        );
        let id = HunkId::from(format!("{repo_id}:{file_hash_8}:{hunk_idx}"));

        hunks.push(HunkEntry {
            id,
            content_hash,
            repo_id: RepoId::from(repo_id.to_string()),
            file_path: raw_file.rel_path.clone(),
            old_start: raw_hunk.old_start,
            old_count: raw_hunk.old_count,
            new_start: raw_hunk.new_start,
            new_count: raw_hunk.new_count,
            header: raw_hunk.header.clone(),
            context_hint: raw_hunk.context_hint.clone(),
            added_lines: raw_hunk.added_lines,
            removed_lines: raw_hunk.removed_lines,
            is_bulk_placeholder: false,
            lines: raw_hunk.lines.clone(),
        });
    }

    hunks
}

fn disambiguate_repo_id(raw_id: &str, root: &Path, used: &mut HashSet<String>) -> String {
    let base = sanitize_repo_slug(raw_id, root);
    if used.insert(base.clone()) {
        return base;
    }
    let mut suffix = 2usize;
    loop {
        let candidate = format!("{base}-{suffix}");
        if used.insert(candidate.clone()) {
            return candidate;
        }
        suffix += 1;
    }
}

fn sanitize_repo_slug(raw_id: &str, root: &Path) -> String {
    let candidate = if raw_id.trim().is_empty() {
        root.file_name().and_then(|n| n.to_str()).unwrap_or("repo")
    } else {
        raw_id.trim()
    };

    let mut slug = String::with_capacity(candidate.len());
    let mut last_dash = false;
    for ch in candidate.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            slug.push(ch);
            last_dash = false;
        } else if !last_dash && !slug.is_empty() {
            slug.push('-');
            last_dash = true;
        }
    }
    while slug.ends_with('-') {
        slug.pop();
    }
    if slug.is_empty() {
        "repo".to_string()
    } else {
        slug
    }
}

fn canonical_plus_minus_digest(lines: &[String]) -> [u8; 32] {
    let mut hasher = blake3::Hasher::new();
    for line in lines {
        if line.starts_with('+') || line.starts_with('-') {
            let trimmed = line.strip_suffix('\r').unwrap_or(line);
            hash_str(&mut hasher, trimmed);
        }
    }
    *hasher.finalize().as_bytes()
}

fn compute_content_hash(
    repo_id: &str,
    rel_path: &str,
    canonical_digest: &[u8; 32],
    occurrence_idx: usize,
) -> ContentHash {
    let mut hasher = blake3::Hasher::new();
    hash_str(&mut hasher, repo_id);
    hash_str(&mut hasher, rel_path);
    hasher.update(canonical_digest);
    hasher.update(&(occurrence_idx as u64).to_le_bytes());
    ContentHash::from(hasher.finalize().to_hex().to_string())
}

fn hash_str(hasher: &mut blake3::Hasher, value: &str) {
    hasher.update(&(value.len() as u64).to_le_bytes());
    hasher.update(value.as_bytes());
}
