import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { FocusCompleteCard, FocusHeaderBar, FocusNavFooter } from "./FocusReviewBar";
import type { FocusFileItem } from "../../lib/diff";

function makeItem(idx: number): FocusFileItem {
  return {
    chapterId: "ch-1",
    chapterTitle: "Chapter 1",
    fileKey: `repo:src/f${idx}.ts`,
    file: {
      repo_id: "repo",
      rel_path: `src/f${idx}.ts`,
      status: "modified",
      old_path: null,
      role: "source",
      noise: "hand_written",
      is_binary: false,
      is_sensitive: false,
      added_lines: 1,
      removed_lines: 0,
      bulk_summary: null,
      hunks: [],
    },
    hunks: [],
    chapterOrder: 1,
    indexInChapter: idx,
    chapterFileCount: 3,
  };
}

describe("FocusReviewBar", () => {
  it("renders double-arrow icons on unreviewed navigation buttons", () => {
    const prev = makeItem(0);
    const curr = makeItem(1);
    const next = makeItem(2);
    render(
      <FocusNavFooter
        current={curr}
        isCurrentReviewed={false}
        prevAny={prev}
        nextAny={next}
        prevUnreviewed={prev}
        nextUnreviewed={next}
        onNavigate={vi.fn()}
        onApproveCurrent={vi.fn()}
      />
    );

    // Double chevrons use a single compound path with two M commands (matching single chevron stroke style).
    const prevUnrevSvg = screen.getByTestId("focus-prev-unreviewed").querySelector("path");
    const nextUnrevSvg = screen.getByTestId("focus-next-unreviewed").querySelector("path");
    expect(prevUnrevSvg?.getAttribute("d")).toBe("M11 6l-6 6 6 6M18 6l-6 6 6 6");
    expect(nextUnrevSvg?.getAttribute("d")).toBe("M6 6l6 6-6 6M13 6l6 6-6 6");
  });

  it("shows unresolved notes badge, reset progress, and inline delete confirmation on FocusCompleteCard", async () => {
    const onResetProgress = vi.fn().mockResolvedValue(undefined);
    const onCloseAndDelete = vi.fn().mockResolvedValue(undefined);
    const onExit = vi.fn();

    render(
      <FocusCompleteCard
        totalFiles={4}
        unresolvedNotesCount={2}
        onExit={onExit}
        onResetProgress={onResetProgress}
        onCloseAndDelete={onCloseAndDelete}
      />
    );

    expect(screen.getByText(/2 open notes — export before deleting/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Reset progress" }));
    await waitFor(() => expect(onResetProgress).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Close & delete" }));
    expect(screen.getByTestId("focus-complete-delete-confirm")).toBeInTheDocument();
    expect(onCloseAndDelete).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
    await waitFor(() => expect(onCloseAndDelete).toHaveBeenCalledTimes(1));
  });

  it("allows cancelling inline delete confirmation", () => {
    const onCloseAndDelete = vi.fn();
    render(
      <FocusCompleteCard
        totalFiles={1}
        onExit={vi.fn()}
        onCloseAndDelete={onCloseAndDelete}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Close & delete" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("focus-complete-delete-confirm")).not.toBeInTheDocument();
    expect(onCloseAndDelete).not.toHaveBeenCalled();
  });

  it("shows Diff | Preview toggle on markdown files and hides AI buttons on sensitive files in FocusHeaderBar", () => {
    const onToggleMarkdownPreview = vi.fn();
    const mdItem = makeItem(0);
    mdItem.file.rel_path = "README.md";
    const { rerender } = render(
      <FocusHeaderBar
        chapter={{
          id: "ch-1",
          order: 1,
          title: "Docs",
          kind: "feature",
          risk: "low",
          summary: "",
          verification_questions: [],
          key_decisions: [],
          drift_alerts: [],
          spec_refs: [],
          hunk_ids: [],
        }}
        chapterCount={1}
        current={mdItem}
        totalFiles={1}
        currentOverallIndex={0}
        remainingUnreviewedFiles={1}
        sidebarOpen={false}
        hasStoryBrief={false}
        storyBriefOpen={false}
        storyBriefContent={null}
        activeFile={mdItem.file}
        showMarkdownPreview={false}
        onToggleMarkdownPreview={onToggleMarkdownPreview}
        onToggleSidebar={vi.fn()}
        onToggleStoryBrief={vi.fn()}
        onSummarizeActiveFile={vi.fn()}
        onExplainActiveFile={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(onToggleMarkdownPreview).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Explain" })).toBeInTheDocument();

    const envFile = { ...mdItem.file, rel_path: ".env.local", is_sensitive: true };
    rerender(
      <FocusHeaderBar
        chapter={{
          id: "ch-1",
          order: 1,
          title: "Env",
          kind: "feature",
          risk: "low",
          summary: "",
          verification_questions: [],
          key_decisions: [],
          drift_alerts: [],
          spec_refs: [],
          hunk_ids: [],
        }}
        chapterCount={1}
        current={mdItem}
        totalFiles={1}
        currentOverallIndex={0}
        remainingUnreviewedFiles={1}
        sidebarOpen={false}
        hasStoryBrief={false}
        storyBriefOpen={false}
        storyBriefContent={null}
        activeFile={envFile}
        onToggleSidebar={vi.fn()}
        onToggleStoryBrief={vi.fn()}
        onSummarizeActiveFile={vi.fn()}
        onExplainActiveFile={vi.fn()}
      />
    );
    expect(screen.queryByRole("button", { name: "Explain" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Summarize/ })).toBeNull();
  });
});
