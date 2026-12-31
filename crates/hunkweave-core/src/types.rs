use std::fmt;
use std::ops::Deref;

use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Core domain and I/O errors returned by `hunkweave-core`.
#[derive(Debug, Error)]
pub enum CoreError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("JSON serialization error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("TOML configuration error: {0}")]
    Toml(#[from] toml::de::Error),

    #[error("glob pattern error: {0}")]
    Glob(#[from] globset::Error),

    #[error("ignore pattern error: {0}")]
    Ignore(#[from] ignore::Error),

    #[error("invalid configuration: {0}")]
    InvalidConfig(String),

    #[error("git command failed: {0}")]
    Git(String),

    #[error("storage error: {0}")]
    Storage(String),

    #[error("not found: {0}")]
    NotFound(String),

    #[error("{0}")]
    Other(String),
}

macro_rules! string_newtype {
    ($(#[$meta:meta])* $name:ident) => {
        $(#[$meta])*
        #[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
        #[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
        #[serde(transparent)]
        pub struct $name(pub String);

        impl $name {
            /// Returns the underlying string slice.
            pub fn as_str(&self) -> &str {
                &self.0
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(&self.0)
            }
        }

        impl AsRef<str> for $name {
            fn as_ref(&self) -> &str {
                &self.0
            }
        }

        impl Deref for $name {
            type Target = str;

            fn deref(&self) -> &Self::Target {
                &self.0
            }
        }

        impl From<String> for $name {
            fn from(value: String) -> Self {
                Self(value)
            }
        }

        impl From<&str> for $name {
            fn from(value: &str) -> Self {
                Self(value.to_string())
            }
        }
    };
}

string_newtype!(
    /// Session-scoped structural address: `<repo_id>:<file_hash_8>:<hunk_index>`.
    HunkId
);
string_newtype!(
    /// Cross-edit sticky blake3 hash over `(repo_id, rel_path, canonical_changed_lines, occurrence_idx)`.
    ContentHash
);
string_newtype!(
    /// Sanitized repository identifier (unique across a multi-repo session).
    RepoId
);

/// Noise classification assigned to every file prior to AI analysis.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum NoiseClass {
    HandWritten,
    Generated,
    BulkData,
}

/// Deterministic role classification for a changed file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum FileRole {
    Migration,
    SchemaOrContract,
    Test,
    Config,
    Docs,
    Source,
}

/// Chapter category on the System Map and Guided Walkthrough.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum ChapterKind {
    #[default]
    Feature,
    Mechanical,
    Unassigned,
    Sensitive,
}

/// Reviewer risk level assigned to a chapter.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum RiskLevel {
    #[default]
    Low,
    Medium,
    High,
}

/// Dependency edge provenance between chapters.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum EdgeKind {
    Static,
    Semantic,
}

/// Git file status inside a diff target.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum FileStatus {
    Added,
    Modified,
    Deleted,
    Renamed,
    Untracked,
}

/// Requested presentation mode for Explain Selection.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum ExplainMode {
    #[default]
    Auto,
    Example,
    Diagram,
    InteractiveHtml,
    Ask,
}

/// Structural summary for folded `BulkData` or binary files.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct BulkSummary {
    pub added_lines: usize,
    pub removed_lines: usize,
    pub is_binary: bool,
    #[serde(default)]
    pub detected_statements_or_keys: Vec<String>,
    #[serde(default)]
    pub head_preview: Vec<String>,
    #[serde(default)]
    pub tail_preview: Vec<String>,
    pub summary_note: String,
}

/// Individual diff hunk tracked in the ledger.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct HunkEntry {
    pub id: HunkId,
    pub content_hash: ContentHash,
    pub repo_id: RepoId,
    pub file_path: String,
    pub old_start: usize,
    pub old_count: usize,
    pub new_start: usize,
    pub new_count: usize,
    pub header: String,
    pub context_hint: Option<String>,
    pub added_lines: usize,
    pub removed_lines: usize,
    #[serde(default)]
    pub is_bulk_placeholder: bool,
    #[serde(default)]
    pub lines: Vec<String>,
}

/// File-level diff entry in the deterministic ledger.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct FileEntry {
    pub repo_id: RepoId,
    pub rel_path: String,
    pub old_path: Option<String>,
    pub status: FileStatus,
    pub role: FileRole,
    pub noise: NoiseClass,
    pub is_sensitive: bool,
    pub is_binary: bool,
    pub added_lines: usize,
    pub removed_lines: usize,
    #[serde(default)]
    pub head_line_count: Option<usize>,
    pub bulk_summary: Option<BulkSummary>,
    #[serde(default)]
    pub hunks: Vec<HunkEntry>,
}

/// Repository metadata stored in a `HunkLedger`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct RepoInfo {
    pub repo_id: RepoId,
    pub root: String,
    pub branch: Option<String>,
    pub range_label: String,
    pub stream_key: String,
    pub pr_url: Option<String>,
    pub is_readonly_cache: bool,
}

/// Deterministic ledger covering 100% of changed files and hunks across all target repos.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct HunkLedger {
    #[serde(default)]
    pub repos: Vec<RepoInfo>,
    #[serde(default)]
    pub files: Vec<FileEntry>,
}

impl HunkLedger {
    /// Computes a deterministic blake3 hex fingerprint over all repos, files, and hunks.
    pub fn ledger_fingerprint(&self) -> String {
        let mut hasher = blake3::Hasher::new();
        hash_usize(&mut hasher, self.repos.len());
        for repo in &self.repos {
            hash_str(&mut hasher, repo.repo_id.as_str());
            hash_str(&mut hasher, &repo.stream_key);
            hash_str(&mut hasher, &repo.range_label);
        }
        hash_usize(&mut hasher, self.files.len());
        for file in &self.files {
            hash_str(&mut hasher, file.repo_id.as_str());
            hash_str(&mut hasher, &file.rel_path);
            hash_opt_str(&mut hasher, file.old_path.as_deref());
            hasher.update(&[
                file.status as u8,
                file.role as u8,
                file.noise as u8,
                file.is_sensitive as u8,
                file.is_binary as u8,
            ]);
            hash_usize(&mut hasher, file.added_lines);
            hash_usize(&mut hasher, file.removed_lines);
            hash_usize(&mut hasher, file.hunks.len());
            for hunk in &file.hunks {
                hash_str(&mut hasher, hunk.id.as_str());
                hash_str(&mut hasher, hunk.content_hash.as_str());
            }
        }
        hasher.finalize().to_hex().to_string()
    }

    /// Returns the IDs of all non-sensitive `HandWritten` hunks that require story coverage.
    pub fn handwritten_hunk_ids(&self) -> Vec<String> {
        self.files
            .iter()
            .filter(|file| file.noise == NoiseClass::HandWritten && !file.is_sensitive)
            .flat_map(|file| file.hunks.iter().map(|hunk| hunk.id.0.clone()))
            .collect()
    }

    /// Returns the IDs of all `Generated` and `BulkData` hunks.
    pub fn mechanical_hunk_ids(&self) -> Vec<String> {
        self.files
            .iter()
            .filter(|file| matches!(file.noise, NoiseClass::Generated | NoiseClass::BulkData))
            .flat_map(|file| file.hunks.iter().map(|hunk| hunk.id.0.clone()))
            .collect()
    }

    /// Returns the IDs of all hunks belonging to sensitive files.
    pub fn sensitive_hunk_ids(&self) -> Vec<String> {
        self.files
            .iter()
            .filter(|file| file.is_sensitive)
            .flat_map(|file| file.hunks.iter().map(|hunk| hunk.id.0.clone()))
            .collect()
    }
}

fn hash_usize(hasher: &mut blake3::Hasher, value: usize) {
    hasher.update(&(value as u64).to_le_bytes());
}

fn hash_str(hasher: &mut blake3::Hasher, value: &str) {
    hash_usize(hasher, value.len());
    hasher.update(value.as_bytes());
}

fn hash_opt_str(hasher: &mut blake3::Hasher, value: Option<&str>) {
    match value {
        Some(s) => {
            hasher.update(&[1]);
            hash_str(hasher, s);
        }
        None => {
            hasher.update(&[0]);
        }
    }
}

/// Key architectural or implementation decision surfaced inside a chapter.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct DecisionCard {
    pub title: String,
    pub rationale: String,
    #[serde(default)]
    pub hunk_ids: Vec<String>,
}

/// Actionable yes/no verification check generated for a review chapter.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct VerificationQuestion {
    #[serde(default)]
    pub id: String,
    pub question: String,
    #[serde(default)]
    pub risk_area: String,
    #[serde(default)]
    pub hunk_ids: Vec<String>,
}

/// Convention or architecture drift warning detected against repo context files.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct DriftAlert {
    pub title: String,
    pub detail: String,
    #[serde(default)]
    pub rule_source: String,
    #[serde(default)]
    pub severity: String,
    #[serde(default)]
    pub hunk_ids: Vec<String>,
}

/// Cohesive review chapter in the System Map and Guided Walkthrough.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct Chapter {
    pub id: String,
    pub order: usize,
    pub title: String,
    #[serde(default)]
    pub risk: RiskLevel,
    #[serde(default)]
    pub kind: ChapterKind,
    pub summary: String,
    #[serde(default)]
    pub key_decisions: Vec<DecisionCard>,
    #[serde(default)]
    pub verification_questions: Vec<VerificationQuestion>,
    #[serde(default)]
    pub drift_alerts: Vec<DriftAlert>,
    #[serde(default)]
    pub hunk_ids: Vec<String>,
    #[serde(default)]
    pub spec_refs: Vec<String>,
}

/// Directed dependency or narrative edge between two chapters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct ChapterEdge {
    pub from_chapter: String,
    pub to_chapter: String,
    pub kind: EdgeKind,
    pub label: String,
}

/// Traceability entry mapping a spec requirement to covering chapters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct SpecTraceItem {
    pub requirement: String,
    pub status: String,
    #[serde(default)]
    pub chapter_ids: Vec<String>,
}

/// Deterministic hunk and noise coverage statistics.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct CoverageStats {
    pub total_handwritten_hunks: usize,
    pub assigned_handwritten_hunks: usize,
    pub folded_noise_files: usize,
}

/// Canonical review plan JSON shared by all analyzer strategies and the frontend cockpit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct ReviewPlan {
    pub schema_version: u32,
    pub strategy: String,
    pub overview: String,
    #[serde(default)]
    pub chapters: Vec<Chapter>,
    #[serde(default)]
    pub edges: Vec<ChapterEdge>,
    #[serde(default)]
    pub spec_traceability: Vec<SpecTraceItem>,
    #[serde(default)]
    pub orphan_hunk_ids: Vec<String>,
    #[serde(default)]
    pub unassigned_hunk_ids: Vec<String>,
    pub coverage_stats: CoverageStats,
}

/// Payload for creating a new review note.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct ReviewNoteDraft {
    pub chapter_id: Option<String>,
    pub hunk_id: Option<String>,
    pub content_hash: Option<String>,
    pub repo_id: Option<String>,
    pub file_path: Option<String>,
    pub line_start: Option<usize>,
    pub line_end: Option<usize>,
    pub body: String,
    #[serde(default)]
    pub severity: Option<String>,
}

/// Persisted review note tied to a `session_id` (and optional `origin_note_id` lineage when forked).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct ReviewNote {
    pub id: String,
    pub session_id: String,
    pub repo_stream_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin_note_id: Option<String>,
    pub chapter_id: Option<String>,
    pub hunk_id: Option<String>,
    pub content_hash: Option<String>,
    pub repo_id: Option<String>,
    pub file_path: Option<String>,
    pub line_start: Option<usize>,
    pub line_end: Option<usize>,
    pub body: String,
    pub severity: Option<String>,
    pub resolved: bool,
    pub created_at: i64,
}

/// Response returned by `Explain Selection`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct ExplainPayload {
    pub format: ExplainMode,
    pub markdown: Option<String>,
    pub mermaid: Option<String>,
    pub sanitized_html: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub widget_url: Option<String>,
    pub cached: bool,
}

/// Options controlling an analysis or re-run request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct AnalyzeOptions {
    pub strategy: String,
    pub provider: Option<String>,
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default)]
    pub refresh: bool,
    #[serde(default)]
    pub exclude_globs: Option<Vec<String>>,
}

/// Initial session payload served by `GET /api/session`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct SessionState {
    pub session_id: String,
    pub ledger: HunkLedger,
    #[serde(default)]
    pub reviewed_hashes: Vec<String>,
    pub plan: Option<ReviewPlan>,
    #[serde(default)]
    pub notes: Vec<ReviewNote>,
    #[serde(default)]
    pub changed_notes: Vec<ReviewNote>,
    pub editor_uri_template: String,
}

/// Connection handshake printed as one JSON line by `hunkweave serve --headless --json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct HeadlessHandshake {
    pub api_version: u32,
    pub server_version: String,
    pub port: u16,
    pub base_url: String,
    /// Long-lived Bearer token for `Authorization: Bearer <token>`.
    pub token: String,
    pub pid: u32,
}

/// Response of `GET /api/v1/health`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct HealthResponse {
    pub api_version: u32,
    pub server_version: String,
    pub embed_ui: bool,
    pub open_reviews: usize,
    pub providers: Vec<String>,
}
