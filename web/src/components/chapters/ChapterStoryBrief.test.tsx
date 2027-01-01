import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChapterStoryBrief, isTestFilePath } from "./ChapterStoryBrief";
import { FocusHeaderBar } from "./FocusReviewBar";
import type { Chapter, ExternalCallerGroup, FileEntry, HunkEntry } from "../../types/api";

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

describe("ChapterStoryBrief external callers grouping", () => {
  const hunksById = new Map([["h1", { hunk: sampleHunk, file: sampleFile }]]);
  const testFilePath =
    "editors/jetbrains/src/test/kotlin/dev/revbook/jetbrains/RevbookIdeIntelligenceServiceTest.kt";
  const prodFilePath =
    "editors/jetbrains/src/main/kotlin/dev/revbook/jetbrains/RevbookCockpitPanel.kt";

  function renderBrief(
    externalCallers: ExternalCallerGroup[],
    onCreateNote = vi.fn().mockResolvedValue(undefined),
    onOpenExternalCaller = vi.fn()
  ) {
    render(
      <ChapterStoryBrief
        chapter={sampleChapter}
        isFallback={false}
        overview=""
        specItems={[]}
        hunksById={hunksById}
        verifiedChecks={new Set()}
        checksOpen={false}
        onToggleChecksOpen={vi.fn()}
        onToggleVerifiedCheck={vi.fn()}
        onSelectHunk={vi.fn()}
        onCreateNote={onCreateNote}
        externalCallers={externalCallers}
        onOpenExternalCaller={onOpenExternalCaller}
      />
    );
    return { onCreateNote, onOpenExternalCaller };
  }

  it("classifies test file paths accurately", () => {
    expect(isTestFilePath(testFilePath)).toBe(true);
    expect(isTestFilePath("web/src/components/App.test.tsx")).toBe(true);
    expect(isTestFilePath("web/src/lib/diff.spec.ts")).toBe(true);
    expect(isTestFilePath("pkg/auth/service_test.go")).toBe(true);
    expect(isTestFilePath("tests/test_auth.py")).toBe(true);

    expect(isTestFilePath("src/services/AuthService.kt")).toBe(false);
    expect(isTestFilePath("web/src/App.tsx")).toBe(false);
    expect(isTestFilePath("crates/revbook-server/src/routes/codebase.rs")).toBe(false);
  });

  it("renders test-only callers in a neutral collapsed card with grouped file refs and actions", () => {
    const callers: ExternalCallerGroup[] = [
      {
        symbol: "RevbookIdeIntelligenceService",
        repo_id: "backend",
        defined_in: "editors/jetbrains/src/main/kotlin/dev/revbook/jetbrains/RevbookIdeIntelligenceService.kt",
        callers: [
          { repo_id: "backend", file_path: testFilePath, line: 19, snippet: "val service = RevbookIdeIntelligenceService(project)" },
          { repo_id: "backend", file_path: testFilePath, line: 35, snippet: "val hover = service.hover(req)" },
          { repo_id: "backend", file_path: testFilePath, line: 47, snippet: "val def = service.definition(req)" },
          { repo_id: "backend", file_path: testFilePath, line: 55, snippet: "assertEquals(expected, hover)" },
          { repo_id: "backend", file_path: testFilePath, line: 56, snippet: "assertTrue(def.hasDefinition)" },
          { repo_id: "backend", file_path: testFilePath, line: 57, snippet: "assertFalse(service.isDumb())" },
          { repo_id: "backend", file_path: testFilePath, line: 72, snippet: "assertNull(service.hover(missing))" },
        ],
      },
    ];

    const { onCreateNote, onOpenExternalCaller } = renderBrief(callers);

    const card = screen.getByTestId("blast-radius-card");
    expect(card).toHaveAttribute("data-tone", "neutral");
    expect(card).toHaveTextContent("1 test file · 7 refs");
    expect(card).toHaveTextContent("0 prod callers");

    const toggle = screen.getByRole("button", { name: /External references outside diff/i });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("val service = RevbookIdeIntelligenceService(project)")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(card).toHaveTextContent("RevbookIdeIntelligenceServiceTest.kt");
    expect(screen.getByText("val service = RevbookIdeIntelligenceService(project)")).toBeVisible();
    expect(screen.queryByText("assertNull(service.hover(missing))")).toBeNull();

    const expandMore = screen.getByRole("button", {
      name: "+ 1 more line in RevbookIdeIntelligenceServiceTest.kt",
    });
    fireEvent.click(expandMore);
    expect(screen.getByText("assertNull(service.hover(missing))")).toBeVisible();

    const openButtons = screen.getAllByRole("button", { name: "Open" });
    fireEvent.click(openButtons[0]);
    expect(onOpenExternalCaller).toHaveBeenCalledWith("backend", testFilePath, 19);

    const noteButtons = screen.getAllByRole("button", { name: "Note" });
    fireEvent.click(noteButtons[0]);
    expect(onCreateNote).toHaveBeenCalledWith(
      expect.objectContaining({
        chapter_id: "ch1",
        repo_id: "backend",
        severity: "suggestion",
      })
    );
  });

  it("renders amber warning for production callers and collapses secondary test files", () => {
    const callers: ExternalCallerGroup[] = [
      {
        symbol: "RevbookIdeIntelligenceService",
        repo_id: "backend",
        defined_in: "editors/jetbrains/src/main/kotlin/dev/revbook/jetbrains/RevbookIdeIntelligenceService.kt",
        callers: [
          { repo_id: "backend", file_path: prodFilePath, line: 112, snippet: "intelService.capabilities()" },
          { repo_id: "backend", file_path: testFilePath, line: 19, snippet: "val service = RevbookIdeIntelligenceService(project)" },
          { repo_id: "backend", file_path: testFilePath, line: 35, snippet: "val hover = service.hover(req)" },
        ],
      },
    ];

    const { onCreateNote } = renderBrief(callers);

    const card = screen.getByTestId("blast-radius-card");
    expect(card).toHaveAttribute("data-tone", "warning");
    expect(card).toHaveTextContent("1 prod file");
    expect(card).toHaveTextContent("RevbookCockpitPanel.kt");
    expect(screen.getByText("intelService.capabilities()")).toBeVisible();

    const testToggle = screen.getByRole("button", { name: "1 test file (2 refs)" });
    expect(testToggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("val service = RevbookIdeIntelligenceService(project)")).toBeNull();

    const noteButtons = screen.getAllByRole("button", { name: "Note" });
    fireEvent.click(noteButtons[0]);
    expect(onCreateNote).toHaveBeenCalledWith(
      expect.objectContaining({
        chapter_id: "ch1",
        repo_id: "backend",
        severity: "warning",
      })
    );

    fireEvent.click(testToggle);
    expect(testToggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("val service = RevbookIdeIntelligenceService(project)")).toBeVisible();
  });
});
