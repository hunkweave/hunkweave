import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChapterStoryBrief } from "./ChapterStoryBrief";
import { FocusHeaderBar } from "./FocusReviewBar";
import type { Chapter, FileEntry, HunkEntry } from "../../types/api";

afterEach(() => {
  cleanup();
});

const sampleHunk: HunkEntry = {
  id: "h1",
  repo_id: "backend",
  file_path: "src/grader.rs",
  content_hash: "hash-1",
  header: "@@ -1,2 +1,3 @@",
  old_start: 1,
  old_count: 2,
  new_start: 1,
  new_count: 3,
  lines: [" fn a() {}", "+fn b() {}"],
  context_hint: null,
  added_lines: 1,
  removed_lines: 0,
  is_bulk_placeholder: false,
};

const sampleFile: FileEntry = {
  repo_id: "backend",
  rel_path: "src/grader.rs",
  old_path: null,
  status: "modified",
  role: "source",
  noise: "hand_written",
  is_sensitive: false,
  is_binary: false,
  added_lines: 1,
  removed_lines: 0,
  bulk_summary: null,
  hunks: [sampleHunk],
};

const sampleChapter: Chapter = {
  id: "ch1",
  order: 1,
  title: "Grading core",
  risk: "high",
  kind: "feature",
  summary: "Adds strict grading check.",
  key_decisions: [
    {
      title: "Return GradeResult",
      rationale: "Avoids lossy floats.",
      hunk_ids: ["h1"],
    },
  ],
  drift_alerts: [
    {
      title: "Missing doc comment",
      rule_source: "AGENTS.md",
      detail: "Public functions require doc comments.",
      hunk_ids: ["h1"],
    },
  ],
  verification_questions: [
    {
      id: "q1",
      question: "Does empty input return 0?",
      risk_area: "edge_case",
      hunk_ids: ["h1"],
    },
  ],
  hunk_ids: ["h1"],
  spec_refs: [],
};

describe("FocusHeaderBar + ChapterStoryBrief parity", () => {
  it("renders Story brief toggle and expands Key decisions, Drift Alerts, and Verify This with working checkboxes", () => {
    const onSelectHunk = vi.fn();
    const onCreateNote = vi.fn().mockResolvedValue(undefined);
    const hunksById = new Map([["h1", { hunk: sampleHunk, file: sampleFile }]]);

    function Harness() {
      const [briefOpen, setBriefOpen] = useState(false);
      const [checksOpen, setChecksOpen] = useState(true);
      const [verified, setVerified] = useState<Set<string>>(new Set());

      return (
        <FocusHeaderBar
          chapter={sampleChapter}
          chapterCount={2}
          current={null}
          totalFiles={1}
          currentOverallIndex={0}
          remainingUnreviewedFiles={1}
          sidebarOpen={false}
          hasStoryBrief
          storyBriefOpen={briefOpen}
          onToggleSidebar={vi.fn()}
          onToggleStoryBrief={() => setBriefOpen((v) => !v)}
          storyBriefContent={
            <ChapterStoryBrief
              chapter={sampleChapter}
              isFallback={false}
              overview=""
              specItems={[]}
              hunksById={hunksById}
              verifiedChecks={verified}
              checksOpen={checksOpen}
              onToggleChecksOpen={() => setChecksOpen((v) => !v)}
              onToggleVerifiedCheck={(id) =>
                setVerified((prev) => {
                  const next = new Set(prev);
                  if (next.has(id)) next.delete(id);
                  else next.add(id);
                  return next;
                })
              }
              onSelectHunk={onSelectHunk}
              onCreateNote={onCreateNote}
            />
          }
        />
      );
    }

    render(<Harness />);

    const toggle = screen.getByRole("button", { name: "Story brief" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("focus-story-brief-panel")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");

    const panel = screen.getByTestId("focus-story-brief-panel");
    expect(panel).toHaveTextContent("Adds strict grading check.");
    expect(panel).toHaveTextContent("Key decisions to check");
    expect(panel).toHaveTextContent("Return GradeResult");
    expect(panel).toHaveTextContent("Convention Drift Alerts (1)");
    expect(panel).toHaveTextContent("Missing doc comment");
    expect(panel).toHaveTextContent("Verify This");
    expect(panel).toHaveTextContent("0/1 verified");

    const checkbox = screen.getByRole("checkbox");
    fireEvent.click(checkbox);
    expect(panel).toHaveTextContent("1/1 verified");
  });
});
