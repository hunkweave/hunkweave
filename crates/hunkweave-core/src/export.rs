use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;

use crate::types::{FileEntry, HunkEntry, HunkLedger, RepoInfo, ReviewNote, ReviewPlan};

struct LedgerIndex<'a> {
    repos_by_id: HashMap<&'a str, &'a RepoInfo>,
    hunks_by_hash: HashMap<&'a str, (&'a FileEntry, &'a HunkEntry)>,
    hunks_by_id: HashMap<&'a str, (&'a FileEntry, &'a HunkEntry)>,
}

impl<'a> LedgerIndex<'a> {
    fn from_ledger(ledger: &'a HunkLedger) -> Self {
        let repos_by_id = ledger
            .repos
            .iter()
            .map(|repo| (repo.repo_id.as_str(), repo))
            .collect();

        let mut hunks_by_hash = HashMap::new();
        let mut hunks_by_id = HashMap::new();

        for file in &ledger.files {
            for hunk in &file.hunks {
                hunks_by_hash.insert(hunk.content_hash.as_str(), (file, hunk));
                hunks_by_id.insert(hunk.id.as_str(), (file, hunk));
            }
        }

        Self {
            repos_by_id,
            hunks_by_hash,
            hunks_by_id,
        }
    }

    /// Content-hash match wins; `hunk_id` is only consulted when no content-hash match exists.
    fn note_in_hunk_set(&self, note: &ReviewNote, hunk_ids: &HashSet<&str>) -> bool {
        let by_hash = note
            .content_hash
            .as_deref()
            .and_then(|hash| self.hunks_by_hash.get(hash));
        match by_hash {
            Some((_, hunk)) => hunk_ids.contains(hunk.id.as_str()),
            None => note
                .hunk_id
                .as_deref()
                .is_some_and(|hid| hunk_ids.contains(hid)),
        }
    }

    /// A note with a stale `content_hash` resolves to nothing: its positional `hunk_id` may now
    /// name an unrelated hunk.
    fn resolve_note_target(&self, note: &ReviewNote) -> Option<(&'a FileEntry, &'a HunkEntry)> {
        match note.content_hash.as_deref() {
            Some(hash) => self.hunks_by_hash.get(hash).copied(),
            None => note
                .hunk_id
                .as_deref()
                .and_then(|id| self.hunks_by_id.get(id).copied()),
        }
    }
}

/// Compiles unresolved review notes with exact repository paths, file locations,
/// line ranges, hunk snippets, and spec context into a ready-to-paste Markdown prompt
/// for coding agents.
pub fn build_agent_fix_prompt(
    notes: &[ReviewNote],
    ledger: &HunkLedger,
    spec_names: &[String],
) -> String {
    build_agent_fix_prompt_with_intro(notes, ledger, spec_names, None)
}

/// Same as `build_agent_fix_prompt`, allowing an optional custom instruction intro override.
pub fn build_agent_fix_prompt_with_intro(
    notes: &[ReviewNote],
    ledger: &HunkLedger,
    spec_names: &[String],
    custom_intro: Option<&str>,
) -> String {
    let index = LedgerIndex::from_ledger(ledger);
    let open_notes: Vec<&ReviewNote> = notes.iter().filter(|note| !note.resolved).collect();

    let mut out = String::new();
    out.push_str("# Hunkweave Agent Fix Prompt\n\n");
    if let Some(intro) = custom_intro.map(str::trim).filter(|s| !s.is_empty()) {
        let rendered = intro.replace("{{open_note_count}}", &open_notes.len().to_string());
        let _ = writeln!(out, "{rendered}");
    } else {
        let _ = writeln!(
            out,
            "Please address the following {} unresolved review note(s) while preserving existing passing behavior.",
            open_notes.len()
        );
    }

    if !spec_names.is_empty() {
        out.push_str("\n## Spec Context\n");
        for spec in spec_names {
            let _ = writeln!(out, "- `{spec}`");
        }
    }

    out.push_str("\n## Review Notes\n");
    if open_notes.is_empty() {
        out.push_str("No unresolved review notes.\n");
        return out;
    }

    for (idx, note) in open_notes.iter().enumerate() {
        let matched = index.resolve_note_target(note);
        let repo_id = note
            .repo_id
            .as_deref()
            .or_else(|| matched.map(|(file, _)| file.repo_id.as_str()));
        let repo_root = repo_id
            .and_then(|id| index.repos_by_id.get(id).map(|repo| repo.root.as_str()))
            .or(repo_id)
            .unwrap_or("(unknown repo)");
        let file_path = note
            .file_path
            .as_deref()
            .or_else(|| matched.map(|(file, _)| file.rel_path.as_str()))
            .unwrap_or("(general)");
        let line_range = format_line_range(note, matched.map(|(_, hunk)| hunk));
        let changed_since_last_run = note
            .content_hash
            .as_deref()
            .is_some_and(|hash| !index.hunks_by_hash.contains_key(hash));

        let _ = writeln!(out, "\n### {}. `{file_path}` ({line_range})", idx + 1);
        match repo_id {
            Some(id) => {
                let _ = writeln!(out, "- **Repository:** `{id}` (`{repo_root}`)");
            }
            None => {
                let _ = writeln!(out, "- **Repository:** `{repo_root}`");
            }
        }
        if let Some(severity) = note.severity.as_deref() {
            let _ = writeln!(out, "- **Severity:** `{severity}`");
        }
        if let Some(chapter_id) = note.chapter_id.as_deref() {
            let _ = writeln!(out, "- **Chapter:** `{chapter_id}`");
        }
        if changed_since_last_run {
            out.push_str("- **Status:** Changed since last run (verify whether already fixed)\n");
        }
        let _ = writeln!(out, "- **Requested Change:** {}", note.body.trim());

        if let Some((file, hunk)) = matched {
            out.push('\n');
            if file.is_sensitive {
                out.push_str("```text\n[REDACTED: sensitive file hunk omitted]\n```\n");
            } else {
                let fence = fence_for(std::iter::once(&hunk.header).chain(&hunk.lines));
                let _ = writeln!(out, "{fence}diff");
                let _ = writeln!(out, "{}", hunk.header);
                for line in &hunk.lines {
                    let _ = writeln!(out, "{line}");
                }
                let _ = writeln!(out, "{fence}");
            }
        }
    }

    out
}

/// Renders a structured Markdown review summary combining the `ReviewPlan`,
/// coverage metrics, spec traceability, and attached review notes.
pub fn build_review_markdown(
    plan: &ReviewPlan,
    notes: &[ReviewNote],
    ledger: &HunkLedger,
) -> String {
    let index = LedgerIndex::from_ledger(ledger);
    let mut out = String::new();

    out.push_str("# Hunkweave Review Summary\n\n");
    let _ = writeln!(out, "- **Strategy:** `{}`", plan.strategy);
    let _ = writeln!(
        out,
        "- **Handwritten Coverage:** {}/{} hunks ({} folded noise file(s))",
        plan.coverage_stats.assigned_handwritten_hunks,
        plan.coverage_stats.total_handwritten_hunks,
        plan.coverage_stats.folded_noise_files
    );

    if !ledger.repos.is_empty() {
        out.push_str("- **Repositories:** ");
        let labels = ledger
            .repos
            .iter()
            .map(|repo| format!("`{}` (`{}`)", repo.repo_id, repo.range_label))
            .collect::<Vec<_>>()
            .join(", ");
        out.push_str(&labels);
        out.push('\n');
    }

    let _ = writeln!(out, "\n## Overview\n\n{}\n", plan.overview.trim());

    if !plan.spec_traceability.is_empty() {
        out.push_str("## Spec Traceability\n\n");
        for item in &plan.spec_traceability {
            let chapters = if item.chapter_ids.is_empty() {
                "none".to_string()
            } else {
                item.chapter_ids.join(", ")
            };
            let _ = writeln!(
                out,
                "- **{}** — `{}` (chapters: {})",
                item.requirement, item.status, chapters
            );
        }
        out.push('\n');
    }

    let mut chapters = plan.chapters.iter().collect::<Vec<_>>();
    chapters.sort_by(|a, b| a.order.cmp(&b.order).then_with(|| a.id.cmp(&b.id)));

    if !chapters.is_empty() {
        out.push_str("## Chapters\n");
        for chapter in chapters {
            let _ = writeln!(
                out,
                "\n### {}. {} (`{}` · {:?} · {:?} risk)\n",
                chapter.order, chapter.title, chapter.id, chapter.kind, chapter.risk
            );
            let _ = writeln!(out, "{}\n", chapter.summary.trim());

            if !chapter.spec_refs.is_empty() {
                let _ = writeln!(out, "- **Spec Refs:** {}", chapter.spec_refs.join(", "));
            }

            if !chapter.key_decisions.is_empty() {
                out.push_str("- **Key Decisions:**\n");
                for decision in &chapter.key_decisions {
                    let _ = writeln!(out, "  - **{}:** {}", decision.title, decision.rationale);
                }
            }

            let chapter_hunk_set: HashSet<&str> =
                chapter.hunk_ids.iter().map(String::as_str).collect();
            let chapter_files = collect_chapter_files(&chapter_hunk_set, ledger);
            if !chapter_files.is_empty() {
                let _ = writeln!(out, "- **Files:** {}", chapter_files.join(", "));
            }

            let chapter_notes = notes
                .iter()
                .filter(|note| {
                    note.chapter_id.as_deref() == Some(chapter.id.as_str())
                        || index.note_in_hunk_set(note, &chapter_hunk_set)
                })
                .collect::<Vec<_>>();

            if !chapter_notes.is_empty() {
                out.push_str("- **Notes:**\n");
                for note in chapter_notes {
                    let marker = if note.resolved { "[x]" } else { "[ ]" };
                    let loc = format_note_location(note, index.resolve_note_target(note));
                    let _ = writeln!(out, "  - {marker} {loc}: {}", note.body.trim());
                }
            }
        }
    }

    if !notes.is_empty() {
        out.push_str("\n## All Review Notes\n\n");
        for note in notes {
            let marker = if note.resolved { "[x]" } else { "[ ]" };
            let loc = format_note_location(note, index.resolve_note_target(note));
            let _ = writeln!(out, "- {marker} {loc}: {}", note.body.trim());
        }
    }

    if !plan.unassigned_hunk_ids.is_empty() || !plan.orphan_hunk_ids.is_empty() {
        out.push_str("\n## Unassigned & Orphan Hunks\n\n");
        if !plan.unassigned_hunk_ids.is_empty() {
            let _ = writeln!(
                out,
                "- **Unassigned:** {}",
                plan.unassigned_hunk_ids.join(", ")
            );
        }
        if !plan.orphan_hunk_ids.is_empty() {
            let _ = writeln!(out, "- **Orphan:** {}", plan.orphan_hunk_ids.join(", "));
        }
    }

    out
}

/// Backtick fence one longer than the longest backtick run in the content (minimum three).
fn fence_for<'a>(lines: impl Iterator<Item = &'a String>) -> String {
    let mut longest = 0usize;
    for line in lines {
        let mut run = 0usize;
        for ch in line.chars() {
            run = if ch == '`' { run + 1 } else { 0 };
            longest = longest.max(run);
        }
    }
    "`".repeat((longest + 1).max(3))
}

fn collect_chapter_files(chapter_hunk_set: &HashSet<&str>, ledger: &HunkLedger) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut files = Vec::new();

    for file in &ledger.files {
        if file
            .hunks
            .iter()
            .any(|hunk| chapter_hunk_set.contains(hunk.id.as_str()))
            && seen.insert((file.repo_id.as_str(), file.rel_path.as_str()))
        {
            files.push(format!("`{}:{}`", file.repo_id, file.rel_path));
        }
    }

    files
}

fn format_note_location(note: &ReviewNote, matched: Option<(&FileEntry, &HunkEntry)>) -> String {
    let file_path = note
        .file_path
        .as_deref()
        .or_else(|| matched.map(|(file, _)| file.rel_path.as_str()))
        .unwrap_or("(general)");
    let range = format_line_range(note, matched.map(|(_, hunk)| hunk));
    format!("`{file_path}` ({range})")
}

fn format_line_range(note: &ReviewNote, hunk: Option<&HunkEntry>) -> String {
    match (note.line_start, note.line_end) {
        (Some(start), Some(end)) if start == end => format!("L{start}"),
        (Some(start), Some(end)) => format!("L{start}-L{end}"),
        (Some(start), None) => format!("L{start}"),
        (None, Some(end)) => format!("L{end}"),
        (None, None) => match hunk {
            Some(h) if h.new_count <= 1 => format!("L{}", h.new_start),
            Some(h) => format!("L{}-L{}", h.new_start, h.new_start + h.new_count - 1),
            None => "file-level".to_string(),
        },
    }
}
