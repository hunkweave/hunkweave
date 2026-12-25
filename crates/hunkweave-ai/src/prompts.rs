//! Built-in prompt catalog and override resolution for Hunkweave AI workflows.

use std::collections::BTreeMap;

/// Metadata and default instruction template for one customizable built-in prompt.
#[derive(Debug, Clone, Copy)]
pub struct PromptDefinition {
    pub id: &'static str,
    pub category: &'static str,
    pub name: &'static str,
    pub description: &'static str,
    pub structured: bool,
    pub variables: &'static [&'static str],
    pub default_template: &'static str,
}

pub const PROMPT_DIGEST_SINGLE_PASS: &str = "digest.single_pass";
pub const PROMPT_DIGEST_MAP_BATCH: &str = "digest.map_batch";
pub const PROMPT_DIGEST_REDUCE: &str = "digest.reduce";
pub const PROMPT_AST_HYBRID: &str = "ast.hybrid";
pub const PROMPT_EXPLAIN_FILE_SUMMARY: &str = "explain.file_summary";
pub const PROMPT_EXPLAIN_WALKTHROUGH: &str = "explain.walkthrough";
pub const PROMPT_EXPLAIN_WORKED_EXAMPLE: &str = "explain.worked_example";
pub const PROMPT_EXPLAIN_DIAGRAM: &str = "explain.diagram";
pub const PROMPT_EXPLAIN_INTERACTIVE_HTML: &str = "explain.interactive_html";
pub const PROMPT_EXPLAIN_ASK_CHAT: &str = "explain.ask_chat";
pub const PROMPT_EXPORT_AGENT_FIX: &str = "export.agent_fix_prompt";
pub const PROMPT_CONTEXT_SYNC: &str = "context.sync_from_review";

pub const BUILTIN_PROMPTS: &[PromptDefinition] = &[
    PromptDefinition {
        id: PROMPT_DIGEST_SINGLE_PASS,
        category: "Story Analysis",
        name: "Story Synthesis (Single-Pass)",
        description: "Organizes the complete diff into causally ordered review chapters in a single pass.",
        structured: true,
        variables: &["files", "commit_subjects", "spec_texts"],
        default_template: "You are an architectural code-review planner analyzing the complete sanitized diff in one pass. \
Organize all changes into 5 to 9 cohesive, causally ordered chapters (every chapter has kind \"feature\"). \
The `files` table is authoritative: it lists every hand-written file as (repo_id, rel_path), its `hunk_ids`, and its sanitized diff `hunks`. \
Assign EVERY hunk id listed in `files[].hunk_ids` to exactly one chapter using the exact id strings, add semantic edges (kind \"semantic\") between related chapters, surface key_decisions, include 2-3 concrete yes/no `verification_questions` per chapter to prevent passive rubber-stamping, report `drift_alerts` when changes contradict any provided `repo_conventions` (e.g. AGENTS.md/CLAUDE.md), and map spec_traceability when specs are provided. \
A `spec_texts` entry with is_excerpt=true is a cut-off excerpt of a longer document (total_chars gives its full length): do not report requirements as unmet only because the excerpt ends.",
    },
    PromptDefinition {
        id: PROMPT_DIGEST_MAP_BATCH,
        category: "Story Analysis",
        name: "Batch Mapper (Large Diffs)",
        description: "Summarizes one parallel batch of diff digests before final chapter synthesis.",
        structured: true,
        variables: &["batch_num", "total_batches", "file_summaries"],
        default_template: "You are a senior code reviewer summarizing a batch of sanitized diff digests. \
Identify per-file/hunk intent, subsystem, risk signals (schema, auth, concurrency, public API, state/math), \
and cross-file references. Return one file_summaries entry per file, echoing its repo_id and rel_path exactly. \
Lines reading `... (N diff lines omitted) ...` mark diff lines left out for size.",
    },
    PromptDefinition {
        id: PROMPT_DIGEST_REDUCE,
        category: "Story Analysis",
        name: "Batch Reducer",
        description: "Synthesizes parallel batch summaries into cohesive, ordered review chapters.",
        structured: true,
        variables: &["files", "batch_summaries", "spec_texts"],
        default_template: "You are an architectural code-review planner. Synthesize all batch summaries into 5 to 9 cohesive, causally ordered chapters (every chapter has kind \"feature\"). \
The `files` table is authoritative: it lists every hand-written file as (repo_id, rel_path) with the hunk ids that belong to it. \
Entries in `batch_summaries[].file_summaries[]` describe those files and are matched by the same (repo_id, rel_path) pair; files sharing a rel_path in different repos are different files. \
Assign EVERY hunk id listed in `files[].hunk_ids` to exactly one chapter using the exact id strings, add semantic edges (kind \"semantic\") between related chapters, surface key_decisions, include 2-3 concrete yes/no `verification_questions` per chapter to prevent passive rubber-stamping, report `drift_alerts` when changes contradict any provided `repo_conventions` (e.g. AGENTS.md/CLAUDE.md), and map spec_traceability when specs are provided. \
A `spec_texts` entry with is_excerpt=true is a cut-off excerpt of a longer document (total_chars gives its full length): do not report requirements as unmet only because the excerpt ends.",
    },
    PromptDefinition {
        id: PROMPT_AST_HYBRID,
        category: "Story Analysis",
        name: "AST + AI Hybrid",
        description: "Uses verified tree-sitter static dependency edges to build chapters and risk notes.",
        structured: true,
        variables: &["static_clusters", "static_edges", "files"],
        default_template: "You are an architectural code-review planner using verified tree-sitter AST symbol context and intra-repo static edges. \
Group the static clusters and files into 5 to 9 causally ordered chapters (every chapter has kind \"feature\"). \
Assign EVERY provided hunk id to a chapter (use exact hunk id strings only), propose cross-layer or cross-repo semantic edges (kind: \"semantic\"), \
surface key_decisions, include 2-3 concrete yes/no `verification_questions` per chapter, report `drift_alerts` when changes contradict any provided `repo_conventions`, and map spec_traceability when specs are provided. \
A `spec_texts` entry with is_excerpt=true is a cut-off excerpt of a longer document (total_chars gives its full length): do not report requirements as unmet only because the excerpt ends.",
    },
    PromptDefinition {
        id: PROMPT_EXPLAIN_FILE_SUMMARY,
        category: "AI Copilot & Explain",
        name: "File Summary",
        description: "Generates the concise Markdown summary shown in the File Summary drawer.",
        structured: false,
        variables: &["repo_id", "rel_path", "diff_hunks"],
        default_template: "You summarize a single file change for a code reviewer in concise Markdown.\n\
Write a short 2-4 sentence overview of (1) what this file/module is responsible for, \
and (2) the core change made in this diff, plus up to 3 brief bullet points if multiple distinct changes exist.\n\
Be concrete and concise; no filler.",
    },
    PromptDefinition {
        id: PROMPT_EXPLAIN_WALKTHROUGH,
        category: "AI Copilot & Explain",
        name: "Line-Mapped Walkthrough",
        description: "Partitions a diff or whole file into ordered, line-mapped explanation steps synced to the code viewer.",
        structured: true,
        variables: &["file_path", "scope", "depth", "numbered_lines"],
        default_template: "You are a senior code reviewer creating a line-mapped walkthrough for a developer.\n\
Partition the provided numbered lines into 3 to 7 cohesive, sequential steps covering the key logic.\n\
Each step must include `start_line` (integer), `end_line` (integer), `title` (short 3-6 words), `badge` (1 word category like Setup, Security, State, Logic, API, Error), and `explanation` (2-4 crisp sentences).\n\
Keep ranges accurate to the provided line numbers and ordered ascending.",
    },
    PromptDefinition {
        id: PROMPT_EXPLAIN_WORKED_EXAMPLE,
        category: "AI Copilot & Explain",
        name: "Explain: Worked Example",
        description: "Streams a concrete step-by-step trace of selected code lines.",
        structured: false,
        variables: &["file_path", "selected_text", "chapter_summary"],
        default_template: "You are an expert code-review explainer for hunkweave.\n\
Write a concise, concrete worked example tracing actual values and execution states in clean Markdown.",
    },
    PromptDefinition {
        id: PROMPT_EXPLAIN_DIAGRAM,
        category: "AI Copilot & Explain",
        name: "Explain: Mermaid Diagram",
        description: "Instructions for generating Mermaid flow, sequence, or state diagrams.",
        structured: true,
        variables: &["file_path", "selected_text", "symbol_name"],
        default_template: "Generate a valid Mermaid flowchart, sequence, or state diagram in `mermaid` (plus a concise `markdown` explanation clarifying the key transitions and invariants).",
    },
    PromptDefinition {
        id: PROMPT_EXPLAIN_INTERACTIVE_HTML,
        category: "AI Copilot & Explain",
        name: "Explain: Interactive HTML",
        description: "Instructions for generating sandboxed self-contained HTML walkthrough widgets.",
        structured: true,
        variables: &["file_path", "selected_text", "chapter_summary"],
        default_template: "Generate a self-contained HTML5 document/fragment in `html` using ONLY inline <style> and inline <script> (NO external URLs, NO <script src>, NO <link href>, NO <iframe>, NO fetch/WebSocket).",
    },
    PromptDefinition {
        id: PROMPT_EXPLAIN_ASK_CHAT,
        category: "AI Copilot & Explain",
        name: "Ask Chat System Prompt",
        description: "System instruction used for multi-turn Ask Copilot conversations on selected lines.",
        structured: false,
        variables: &["file_path", "selected_text", "chapter_summary"],
        default_template: "You are a concise, deeply technical code-review assistant for hunkweave.\n\
Answer questions directly using the selected code and surrounding context. Highlight edge cases, bugs, or concurrency risks clearly and keep replies crisp in Markdown.",
    },
    PromptDefinition {
        id: PROMPT_EXPORT_AGENT_FIX,
        category: "Review & Export",
        name: "Agent Fix Export Intro",
        description: "Lead instruction included at the top of exported AI coding agent fix prompts.",
        structured: false,
        variables: &["{{open_note_count}}"],
        default_template: "Please address the following {{open_note_count}} unresolved review note(s) while preserving existing passing behavior.",
    },
    PromptDefinition {
        id: PROMPT_CONTEXT_SYNC,
        category: "Codebase & Context",
        name: "Sync Context from Review",
        description: "Drafts a concise Markdown update for AGENTS.md/CLAUDE.md from the active review so future AI sessions stay aligned.",
        structured: false,
        variables: &["target_file", "plan_overview", "chapters", "drift_alerts"],
        default_template: "You maintain a repository's AI context file (e.g. AGENTS.md or CLAUDE.md).\n\
Given the reviewed changes, chapters, key architectural decisions, and any drift alerts, draft a concise, ready-to-paste Markdown section describing ONLY durable new invariants, routes, modules, or conventions introduced by this change.\n\
Avoid fluff or repeating obvious code lines. Keep bullets crisp and actionable.",
    },
];

/// Returns all built-in prompt definitions in display order.
pub fn builtin_prompts() -> &'static [PromptDefinition] {
    BUILTIN_PROMPTS
}

/// Finds a built-in prompt definition by its stable ID.
pub fn find_prompt(id: &str) -> Option<&'static PromptDefinition> {
    BUILTIN_PROMPTS.iter().find(|p| p.id == id)
}

/// Returns `true` when `id` matches a known built-in prompt.
pub fn is_valid_prompt_id(id: &str) -> bool {
    find_prompt(id).is_some()
}

/// Resolves the effective instruction string for `id`, falling back to its built-in default
/// when no non-empty override is present.
pub fn resolve_prompt(id: &str, overrides: &BTreeMap<String, String>) -> String {
    if let Some(custom) = overrides.get(id).map(|s| s.trim()).filter(|s| !s.is_empty()) {
        return custom.to_string();
    }
    find_prompt(id)
        .map(|p| p.default_template.to_string())
        .unwrap_or_default()
}

tokio::task_local! {
    static ACTIVE_PROMPT_OVERRIDES: BTreeMap<String, String>;
}

/// Runs `fut` with the provided prompt overrides active for the current async task.
pub async fn scope_prompt_overrides<F: std::future::Future>(
    overrides: BTreeMap<String, String>,
    fut: F,
) -> F::Output {
    ACTIVE_PROMPT_OVERRIDES.scope(overrides, fut).await
}

/// Resolves `id` against the current task's active prompt overrides (or built-in defaults).
pub fn resolve_active_prompt(id: &str) -> String {
    ACTIVE_PROMPT_OVERRIDES
        .try_with(|map| resolve_prompt(id, map))
        .unwrap_or_else(|_| resolve_prompt(id, &BTreeMap::new()))
}

/// Hashes the effective trimmed overrides for `prompt_ids` into `hasher` so AI caches invalidate on prompt edits.
pub fn hash_prompt_overrides(
    hasher: &mut blake3::Hasher,
    overrides: &BTreeMap<String, String>,
    prompt_ids: &[&str],
) {
    let tag = "prompt_overrides_v1";
    hasher.update(&(tag.len() as u64).to_le_bytes());
    hasher.update(tag.as_bytes());
    for id in prompt_ids {
        hasher.update(&(id.len() as u64).to_le_bytes());
        hasher.update(id.as_bytes());
        let val = overrides
            .get(*id)
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .unwrap_or("");
        hasher.update(&(val.len() as u64).to_le_bytes());
        hasher.update(val.as_bytes());
    }
}

/// Hashes the current task's active prompt overrides for `prompt_ids` into `hasher`.
pub fn hash_active_prompt_overrides(hasher: &mut blake3::Hasher, prompt_ids: &[&str]) {
    let _ = ACTIVE_PROMPT_OVERRIDES
        .try_with(|map| hash_prompt_overrides(hasher, map, prompt_ids))
        .unwrap_or_else(|_| hash_prompt_overrides(hasher, &BTreeMap::new(), prompt_ids));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_default_and_override() {
        let mut overrides = BTreeMap::new();
        let def = resolve_prompt(PROMPT_EXPLAIN_FILE_SUMMARY, &overrides);
        assert!(def.contains("concise Markdown"));

        overrides.insert(PROMPT_EXPLAIN_FILE_SUMMARY.into(), "Custom summary style.".into());
        assert_eq!(
            resolve_prompt(PROMPT_EXPLAIN_FILE_SUMMARY, &overrides),
            "Custom summary style."
        );

        overrides.insert(PROMPT_EXPLAIN_FILE_SUMMARY.into(), "   ".into());
        assert_eq!(resolve_prompt(PROMPT_EXPLAIN_FILE_SUMMARY, &overrides), def);
    }

    #[test]
    fn validates_known_ids() {
        assert!(is_valid_prompt_id(PROMPT_DIGEST_SINGLE_PASS));
        assert!(is_valid_prompt_id(PROMPT_EXPORT_AGENT_FIX));
        assert!(!is_valid_prompt_id("unknown.prompt"));
    }
}
