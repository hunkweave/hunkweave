import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { HighlighterCore } from "shiki/core";
import * as shikiLib from "../../lib/shiki";
import { ChangeNavigatorBar } from "./ChangeNavigatorBar";
import { HunkViewer, type HunkViewerProps } from "./HunkViewer";
import { ChapterView } from "../chapters/ChapterView";
import { buildEditorUri, isSafeEditorUriTemplate } from "../../lib/diff";
import type { Chapter, FileEntry, HunkEntry, RepoInfo, ReviewNote } from "../../types/api";

function makeProps(overrides: Partial<HunkViewerProps> = {}): HunkViewerProps {
  const file: FileEntry = {
    repo_id: "backend",
    rel_path: "src/auth.rs",
    old_path: null,
    status: "modified",
    role: "source",
    noise: "hand_written",
    is_sensitive: false,
    is_binary: false,
    added_lines: 1,
    removed_lines: 1,
    bulk_summary: null,
    hunks: [],
  };

  const hunk: HunkEntry = {
    id: "h1",
    content_hash: "hash-1",
    repo_id: "backend",
    file_path: "src/auth.rs",
    old_start: 10,
    old_count: 1,
    new_start: 10,
    new_count: 1,
    header: "@@ -10,1 +10,1 @@",
    context_hint: "fn verify",
    added_lines: 1,
    removed_lines: 1,
    is_bulk_placeholder: false,
    lines: ["-old_verify_call();", "+new_verify_call();"],
  };

  return {
    hunk,
    file,
    reviewed: false,
    active: true,
    viewMode: "unified",
    notes: [],
    noteComposerOpen: false,
    onActivate: vi.fn(),
    onToggleNoteComposer: vi.fn(),
    onToggleReviewed: vi.fn(),
    onCreateNote: vi.fn(),
    onToggleNoteResolved: vi.fn(),
    onDeleteNote: vi.fn(),
    onExplainSelection: vi.fn(),
    onLoadFileContext: vi.fn(),
    onLoadFullDiff: vi.fn(),
    ...overrides,
  };
}

describe("HunkViewer split view Shiki highlighting and clipping", () => {
  it("renders Shiki syntax-highlighted tokens in wrapping side-by-side panes in Split mode", async () => {
    const fakeHighlighter = {
      getLoadedLanguages: () => ["rust"],
      codeToTokens: (code: string) => ({
        tokens: code.split("\n").map((line) => [{ content: line, color: "#79c0ff" }]),
      }),
    } as unknown as HighlighterCore;

    const spy = vi.spyOn(shikiLib, "getShikiHighlighter").mockResolvedValue(fakeHighlighter);

    const file: FileEntry = {
      repo_id: "backend",
      rel_path: "src/auth.rs",
      old_path: null,
      status: "modified",
      role: "source",
      noise: "hand_written",
      is_sensitive: false,
      is_binary: false,
      added_lines: 1,
      removed_lines: 1,
      bulk_summary: null,
      hunks: [],
    };

    const hunk: HunkEntry = {
      id: "h1",
      content_hash: "hash-1",
      repo_id: "backend",
      file_path: "src/auth.rs",
      old_start: 10,
      old_count: 1,
      new_start: 10,
      new_count: 1,
      header: "@@ -10,1 +10,1 @@",
      context_hint: "fn verify",
      added_lines: 1,
      removed_lines: 1,
      is_bulk_placeholder: false,
      lines: ["-old_verify_call();", "+new_verify_call();"],
    };

    render(
      <HunkViewer
        hunk={hunk}
        file={file}
        reviewed={false}
        active
        viewMode="split"
        notes={[]}
        noteComposerOpen={false}
        onActivate={vi.fn()}
        onToggleNoteComposer={vi.fn()}
        onToggleReviewed={vi.fn()}
        onCreateNote={vi.fn()}
        onToggleNoteResolved={vi.fn()}
        onDeleteNote={vi.fn()}
        onExplainSelection={vi.fn()}
        onLoadFileContext={vi.fn()}
        onLoadFullDiff={vi.fn()}
      />
    );

    await waitFor(() => {
      expect(spy).toHaveBeenCalled();
    });

    const leftToken = screen.getByText("old_verify_call();");
    const rightToken = screen.getByText("new_verify_call();");

    expect(leftToken).toHaveStyle({ color: "#79c0ff" });
    expect(rightToken).toHaveStyle({ color: "#79c0ff" });
    // Split panes wrap long lines instead of scrolling each cell on its own.
    expect(leftToken.closest("div")).toHaveClass("whitespace-pre-wrap");
    expect(rightToken.closest("div")).toHaveClass("whitespace-pre-wrap");
    expect(leftToken.closest("td")).not.toBe(rightToken.closest("td"));

    spy.mockRestore();
  });

  it("renders Folded Generated File Summary when generated file is folded into bulk placeholder", () => {
    const props = makeProps();
    props.file = {
      ...props.file!,
      rel_path: "src/api/openapi.json",
      noise: "generated",
      added_lines: 2400,
      removed_lines: 100,
      bulk_summary: {
        added_lines: 2400,
        removed_lines: 100,
        is_binary: false,
        detected_statements_or_keys: ["paths", "components"],
        head_preview: ['"openapi": "3.1.0"'],
        tail_preview: ["}"],
        summary_note: "Folded generated file (2400 added / 100 removed lines)",
      },
    };
    props.hunk = {
      ...props.hunk!,
      id: "backend:gen:bulk",
      is_bulk_placeholder: true,
      lines: [],
    };

    render(<HunkViewer {...props} />);

    expect(screen.getByText("Generated file, folded")).toBeInTheDocument();
    expect(
      screen.getByText("Folded generated file (2400 added / 100 removed lines)")
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Load full raw diff" })).toBeInTheDocument();
  });

  it("disables Open in Editor on file header for standalone readonly PR cache repos", () => {
    const base = makeProps();
    const file: FileEntry = { ...base.file, hunks: [base.hunk] };
    const chapter: Chapter = {
      id: "ch-1",
      order: 1,
      title: "Auth",
      risk: "low",
      kind: "feature",
      summary: "Check auth",
      key_decisions: [],
      hunk_ids: [base.hunk.id],
      spec_refs: [],
    };
    const readonlyRepo: RepoInfo = {
      repo_id: "backend",
      root: "/home/user/.cache/hunkweave/pr-cache/github.com/acme/api.git",
      branch: "pr-42",
      range_label: "abc..def",
      stream_key: "pr-stream",
      pr_url: "https://github.com/acme/api/pull/42",
      is_readonly_cache: true,
    };

    const renderChapter = (repo: RepoInfo) => (
      <ChapterView
        chapter={chapter}
        chapterCount={1}
        nextChapter={null}
        files={[{ key: "backend:src/auth.rs", file, hunks: [base.hunk] }]}
        overview=""
        specTraceability={[]}
        analysisRunning={false}
        hunksById={new Map([[base.hunk.id, { hunk: base.hunk, file }]])}
        reposById={new Map([[repo.repo_id, repo]])}
        multiRepo={false}
        activeHunkId={base.hunk.id}
        scrollNonce={0}
        reviewedHashes={new Set()}
        hideReviewed={false}
        viewMode="unified"
        notes={[]}
        noteComposerOpen={false}
        editorUriTemplate="vscode://file/{abs_path}:{line}"
        onSelectHunk={vi.fn()}
        onSelectChapter={vi.fn()}
        onToggleChapterReviewed={vi.fn()}
        onToggleFileReviewed={vi.fn()}
        onToggleHunkReviewed={vi.fn()}
        onToggleNoteComposer={base.onToggleNoteComposer}
        onCreateNote={base.onCreateNote}
        onToggleNoteResolved={base.onToggleNoteResolved}
        onDeleteNote={base.onDeleteNote}
        onExplainSelection={base.onExplainSelection}
        onLoadFileContext={base.onLoadFileContext}
        onLoadFullDiff={base.onLoadFullDiff}
      />
    );

    const { rerender } = render(renderChapter(readonlyRepo));

    expect(screen.queryByRole("link", { name: "Open in Editor" })).toBeNull();
    expect(screen.getByText("No local checkout")).toBeInTheDocument();

    rerender(renderChapter({ ...readonlyRepo, is_readonly_cache: false, root: "/workspace/api" }));
    expect(screen.getByRole("link", { name: "Open in Editor" })).toHaveAttribute(
      "href",
      "vscode://file//workspace/api/src/auth.rs:10"
    );
  });

  it("matches attached notes by content_hash first and only falls back to hunk_id when content_hash is absent", () => {
    const baseNote: ReviewNote = {
      id: "n1",
      session_id: "s1",
      repo_stream_key: "sk",
      chapter_id: null,
      hunk_id: "h1",
      content_hash: "hash-1",
      repo_id: "backend",
      file_path: "src/auth.rs",
      line_start: 10,
      line_end: 10,
      body: "Matched by content_hash",
      severity: "suggestion",
      resolved: false,
      created_at: 1,
    };

    const otherHashNote: ReviewNote = {
      ...baseNote,
      id: "n2",
      hunk_id: "h1",
      content_hash: "different-hash-on-stale-hunk",
      body: "Stale hunk note must not attach",
    };

    const legacyNoHashNote: ReviewNote = {
      ...baseNote,
      id: "n3",
      hunk_id: "h1",
      content_hash: null,
      body: "Legacy note without content_hash",
    };

    const { rerender } = render(
      <HunkViewer {...makeProps({ notes: [baseNote, otherHashNote, legacyNoHashNote] })} />
    );

    expect(screen.getByText("Matched by content_hash")).toBeInTheDocument();
    expect(screen.queryByText("Stale hunk note must not attach")).toBeNull();

    rerender(<HunkViewer {...makeProps({ notes: [otherHashNote, legacyNoHashNote] })} />);

    expect(screen.queryByText("Stale hunk note must not attach")).toBeNull();
    expect(screen.getByText("Legacy note without content_hash")).toBeInTheDocument();
  });

  it("expands file context around the hunk and explains a selection with its real line range", async () => {
    const onExplainSelection = vi.fn();
    const onLoadFileContext = vi.fn().mockResolvedValue({
      repo_id: "backend",
      path: "src/auth.rs",
      side: "head",
      start_line: 1,
      end_line: 9,
      lines: ["l1", "l2", "l3", "l4", "l5", "l6", "fn helper_before() {", "    check_token();", "}"],
      diff_lines: [],
    });

    let shikiReady = false;
    const shikiSpy = vi.spyOn(shikiLib, "getShikiHighlighter").mockImplementation(async () => {
      shikiReady = true;
      return null;
    });

    render(<HunkViewer {...makeProps({ onExplainSelection, onLoadFileContext })} />);

    fireEvent.click(screen.getByRole("button", { name: /Show 9 lines above/ }));
    expect(onLoadFileContext).toHaveBeenCalledWith("backend", "src/auth.rs", 1, 9);

    await screen.findByText("check_token();");
    // Re-query: the row re-renders once the syntax highlighter finishes loading.
    await waitFor(() => expect(shikiReady).toBe(true));
    const contextLineEl = screen.getByText("check_token();");
    expect(contextLineEl.closest("tr")).toHaveAttribute("data-line", "8");
    // The file start was reached, so there is nothing more to load above.
    expect(screen.queryByRole("button", { name: /Show \d+ lines? above/ })).toBeNull();

    const getSelectionSpy = vi.spyOn(window, "getSelection").mockReturnValue({
      toString: () => "check_token();",
      rangeCount: 1,
      getRangeAt: () => ({ startContainer: contextLineEl, endContainer: contextLineEl }),
    } as unknown as Selection);

    fireEvent.mouseUp(contextLineEl);

    fireEvent.click(await screen.findByRole("button", { name: "Explain selection" }));

    expect(onExplainSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        repoId: "backend",
        filePath: "src/auth.rs",
        selectedText: "check_token();",
        startLine: 8,
        endLine: 8,
      })
    );

    getSelectionSpy.mockRestore();
    shikiSpy.mockRestore();
  });

  it("focuses the composer when opened and saves a note with Ctrl+Enter", async () => {
    const onCreateNote = vi.fn().mockResolvedValue(undefined);
    const onToggleNoteComposer = vi.fn();
    render(<HunkViewer {...makeProps({ noteComposerOpen: true, onCreateNote, onToggleNoteComposer })} />);

    const textarea = screen.getByLabelText(/New review note/i);
    expect(textarea).toHaveFocus();

    fireEvent.change(textarea, { target: { value: "Guard the empty token case" } });
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });

    await waitFor(() =>
      expect(onCreateNote).toHaveBeenCalledWith(
        expect.objectContaining({
          content_hash: "hash-1",
          line_start: 10,
          line_end: 10,
          body: "Guard the empty token case",
        })
      )
    );
    await waitFor(() => expect(onToggleNoteComposer).toHaveBeenCalledWith(false));
  });

  it("flows hunks seamlessly without per-hunk checkboxes and shows subtle reviewed stripe and gap divider", () => {
    const onActivate = vi.fn();
    const { container, rerender } = render(
      <HunkViewer
        {...makeProps({ active: false, reviewed: false, isFirstInFile: true, onActivate })}
      />
    );

    expect(screen.queryByRole("checkbox", { name: "Mark hunk reviewed" })).toBeNull();
    expect(screen.queryByTestId("hunk-gap-divider")).toBeNull();
    const article = container.querySelector('[data-hunk-id="h1"]') as HTMLElement;
    expect(article).toHaveAttribute("data-reviewed", "false");

    rerender(
      <HunkViewer
        {...makeProps({ active: false, reviewed: true, isFirstInFile: false, onActivate })}
      />
    );
    expect(article).toHaveAttribute("data-reviewed", "true");
    expect(article.className).toContain("border-l-emerald-500");
    // When expand-up is visible, the gap separator doesn't stack and no raw scope code label is shown.
    expect(screen.queryByTestId("hunk-gap-divider")).toBeNull();
    expect(screen.queryByTestId("hunk-scope-badge")).toBeNull();

    // When no lines remain above, the clean 1px separator renders without trailing code dumps.
    rerender(
      <HunkViewer
        {...makeProps({
          active: false,
          reviewed: true,
          isFirstInFile: false,
          prevHunkEnd: 9,
          onActivate,
        })}
      />
    );
    expect(screen.getByTestId("hunk-gap-divider")).toBeInTheDocument();
    expect(screen.queryByTestId("hunk-scope-badge")).toBeNull();
  });

  it("shows only expand-all for small gaps (<=40 lines), directional +-20 for large gaps, and capped labels at EOF", async () => {
    const base = makeProps();
    const onLoadFileContext = vi.fn().mockResolvedValue({
      repo_id: "backend",
      path: "src/auth.rs",
      side: "head",
      start_line: 2,
      end_line: 21,
      is_binary: false,
      full_diff: false,
      total_lines: 1100,
      lines: Array.from({ length: 20 }, (_, i) => `line ${i + 2}`),
      diff_lines: [],
    });

    // 1. Small gap (32 lines: 2..33): ONLY 1 action ("Show 32 lines between"), no redundant +/- buttons
    const { rerender } = render(
      <HunkViewer
        {...base}
        isFirstInFile={false}
        prevHunkEnd={1}
        nextHunkStart={null}
        hunk={{
          ...base.hunk,
          id: "h-small-gap",
          old_start: 34,
          new_start: 34,
          context_hint: "export const HunkViewer = memo(function HunkViewer(",
        }}
        onLoadFileContext={onLoadFileContext}
      />
    );
    expect(screen.getByRole("button", { name: "Show 32 lines between" })).toBeInTheDocument();
    expect(screen.getByText("32 hidden lines")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show 20 below" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Show 20 above" })).toBeNull();
    expect(screen.queryByText(/export const HunkViewer/)).toBeNull();

    // 2. Large gap (55 lines: 2..56): ONLY 2 directional +/- buttons (never a 3rd "Show all" button)
    rerender(
      <HunkViewer
        {...base}
        file={{ ...base.file, head_line_count: 1100 }}
        isFirstInFile={false}
        prevHunkEnd={1}
        nextHunkStart={null}
        hunk={{
          ...base.hunk,
          id: "h-large-gap",
          old_start: 57,
          new_start: 57,
        }}
        onLoadFileContext={onLoadFileContext}
      />
    );
    expect(screen.getByRole("button", { name: "Show 20 below" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show 20 above" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Show all/ })).toBeNull();
    expect(screen.getByText("55 hidden lines")).toBeInTheDocument();

    // Large EOF tail (> 40 lines) caps label at "Expand 20 lines below" instead of printing huge line count
    expect(screen.getByRole("button", { name: "Show 20 lines below" })).toBeInTheDocument();
    expect(screen.getByText("Expand 20 lines below")).toBeInTheDocument();
    expect(screen.queryByText(/hidden lines below/)).toBeNull();

    // Expanding 20 below shrinks remaining gap to 35 (<= 40), seamlessly collapsing into single "Show 35 lines between"
    fireEvent.click(screen.getByRole("button", { name: "Show 20 below" }));
    expect(onLoadFileContext).toHaveBeenCalledWith("backend", "src/auth.rs", 2, 21);
    expect(await screen.findByText("line 2")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show 35 lines between" })).toBeInTheDocument();
  });

  it("hides below context expand button at EOF and deduplicates between-hunk controls", () => {
    const base = makeProps();
    // Case 1: file ends at line 10 (hunk ends at 10) -> no "below" expand button.
    const { rerender } = render(
      <HunkViewer
        {...base}
        file={{ ...base.file, head_line_count: 10 }}
      />
    );
    expect(screen.queryByRole("button", { name: /Show .* below/ })).toBeNull();

    // Case 2: gap between two hunks is owned once via "Show 3 lines between"; no duplicate "below" button!
    rerender(
      <HunkViewer
        {...base}
        file={{ ...base.file, head_line_count: 100 }}
        prevHunkEnd={6}
        nextHunkStart={16}
      />
    );
    expect(screen.getByRole("button", { name: /Show 3 lines between/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Show .* below/ })).toBeNull();

    // Case 3: final hunk (nextHunkStart=null) shows "Show 5 lines below" toward EOF.
    rerender(
      <HunkViewer
        {...base}
        file={{ ...base.file, head_line_count: 15 }}
        prevHunkEnd={6}
        nextHunkStart={null}
      />
    );
    expect(screen.getByRole("button", { name: /Show 5 lines below/ })).toBeInTheDocument();
  });

  it("highlights intraline word diffs on paired modified lines", () => {
    const base = makeProps();
    base.hunk = {
      ...base.hunk,
      lines: ["-const timeoutMs = 5000;", "+const timeoutMs = 15000;"],
    };
    const { container } = render(<HunkViewer {...base} />);
    const marks = Array.from(container.querySelectorAll("mark"));
    expect(marks.map((m) => m.textContent)).toEqual(["5000", "15000"]);
  });

  it("validates editor URI schemes and percent-encodes path segments safely", () => {
    expect(isSafeEditorUriTemplate("vscode://file/{abs_path}:{line}")).toBe(true);
    expect(isSafeEditorUriTemplate("cursor://file/{abs_path}:{line}")).toBe(true);
    expect(isSafeEditorUriTemplate("javascript:alert(1)")).toBe(false);
    expect(isSafeEditorUriTemplate("data:text/html,hi")).toBe(false);

    expect(
      buildEditorUri("javascript:alert(1)//{abs_path}", "/repo", "src/a?x=1#y.ts", 12)
    ).toBe("vscode://file//repo/src/a%3Fx%3D1%23y.ts:12");
  });

  it("positions selection action toolbar fixed inside the viewport even when a large selection starts off-screen", () => {
    render(<HunkViewer {...makeProps()} />);
    const table = document.querySelector("table")!;
    const cell = table.querySelector("td:last-child")!;

    const origGetSelection = window.getSelection;
    window.getSelection = (() =>
      ({
        rangeCount: 1,
        toString: () => "new_verify_call();",
        getRangeAt: () => ({
          startContainer: cell,
          endContainer: cell,
          getBoundingClientRect: () => ({ top: -400, bottom: 260, right: 320, left: 100, width: 220, height: 660 }),
        }),
      }) as unknown as Selection) as typeof window.getSelection;

    try {
      fireEvent.mouseUp(table);
      const toolbar = screen.getByRole("toolbar", { name: "Selection actions" });
      expect(toolbar.style.position).toBe("fixed");
      expect(parseFloat(toolbar.style.top)).toBeGreaterThanOrEqual(52);
    } finally {
      window.getSelection = origGetSelection;
    }
  });

  it("renders interactive scroll-synced Ribbon diff view without redundant header strip and with click-to-align", () => {
    const { container } = render(<HunkViewer {...makeProps({ viewMode: "ribbon" })} />);
    const ribbon = screen.getByTestId("ribbon-diff");
    expect(ribbon).toBeInTheDocument();

    const connectorBtn = container.querySelector(
      '[data-testid="ribbon-diff"] svg path[role="button"]'
    ) as SVGPathElement;
    expect(connectorBtn).not.toBeNull();
    expect(connectorBtn.getAttribute("d")).toContain("C ");
    expect(screen.queryByTestId("ribbon-status")).toBeNull();
    expect(connectorBtn.querySelector("title")?.textContent).toContain("Modified · −1 / +1");

    const scroller = screen.getByTestId("ribbon-scroller");
    const leftPane = screen.getByTestId("ribbon-left-pane");
    const rightPane = screen.getByTestId("ribbon-right-pane");
    expect(scroller.className).toContain("overflow-y-auto");
    expect(leftPane.className).not.toContain("overflow-y-auto");
    expect(rightPane.className).not.toContain("overflow-y-auto");

    fireEvent.click(connectorBtn);
    expect(connectorBtn).toHaveAttribute("aria-pressed", "true");

    scroller.scrollTop = 20;
    fireEvent.scroll(scroller);
    expect(scroller.scrollTop).toBe(20);
  });

  it("renders pure additions in Ribbon diff with a left insertion hairline and no blank filler rows", () => {
    const base = makeProps();
    base.hunk = {
      ...base.hunk,
      old_start: 1,
      old_count: 2,
      new_start: 1,
      new_count: 4,
      lines: [" line1();", "+addedA();", "+addedB();", " line2();"],
    };
    render(<HunkViewer {...base} viewMode="ribbon" />);

    const leftPane = screen.getByTestId("ribbon-left-pane");
    const rightPane = screen.getByTestId("ribbon-right-pane");
    expect(leftPane).toHaveTextContent("line1();");
    expect(leftPane).toHaveTextContent("line2();");
    expect(leftPane.querySelectorAll('[data-insertion-line="true"]')).toHaveLength(1);
    expect(rightPane).toHaveTextContent("addedA();");
    expect(rightPane).toHaveTextContent("addedB();");
  });

  it("navigates changes, approves & advances, and triggers note/explain from ChangeNavigatorBar", () => {
    const base = makeProps();
    const h2: HunkEntry = {
      ...base.hunk,
      id: "h2",
      content_hash: "hash-2",
      new_start: 28,
      old_start: 28,
    };
    const items = [
      { hunk: base.hunk, file: base.file },
      { hunk: h2, file: base.file },
    ];
    const onSelectHunk = vi.fn();
    const onToggleHunkReviewed = vi.fn();
    const onOpenNote = vi.fn();
    const onExplainHunk = vi.fn();

    const { rerender } = render(
      <ChangeNavigatorBar
        hunks={items}
        activeHunkId="h1"
        reviewedHashes={new Set()}
        onSelectHunk={onSelectHunk}
        onToggleHunkReviewed={onToggleHunkReviewed}
        onOpenNote={onOpenNote}
        onExplainHunk={onExplainHunk}
      />
    );

    const nav = screen.getByTestId("change-navigator");
    expect(nav).toHaveTextContent("1/2");
    expect(within(nav).getByText("1/2")).toHaveAttribute(
      "title",
      expect.stringContaining("src/auth.rs")
    );

    fireEvent.click(within(nav).getByRole("button", { name: "Next change" }));
    expect(onSelectHunk).toHaveBeenCalledWith("h2", true);

    fireEvent.click(within(nav).getByRole("button", { name: "Previous change" }));
    expect(onSelectHunk).toHaveBeenCalledWith("h2", true);

    fireEvent.click(within(nav).getByRole("button", { name: "Approve change" }));
    expect(onToggleHunkReviewed).toHaveBeenCalledWith("hash-1", true);
    expect(onSelectHunk).toHaveBeenLastCalledWith("h2", true);

    fireEvent.click(within(nav).getByRole("button", { name: "Add note to change" }));
    expect(onOpenNote).toHaveBeenCalledWith("h1");

    fireEvent.click(within(nav).getByRole("button", { name: "Explain change" }));
    expect(onExplainHunk).toHaveBeenCalledWith(base.hunk, base.file);

    rerender(
      <ChangeNavigatorBar
        hunks={items}
        activeHunkId="h1"
        reviewedHashes={new Set(["hash-1"])}
        hidden
        onSelectHunk={onSelectHunk}
        onToggleHunkReviewed={onToggleHunkReviewed}
        onOpenNote={onOpenNote}
        onExplainHunk={onExplainHunk}
      />
    );
    expect(screen.queryByTestId("change-navigator")).toBeNull();
  });

  it("renders Clean reading view showing final code first and reveals replaced lines on click", () => {
    render(<HunkViewer {...makeProps({ viewMode: "clean" })} />);
    const clean = screen.getByTestId("clean-diff");
    expect(clean).toHaveTextContent("new_verify_call();");
    expect(clean).not.toHaveTextContent("old_verify_call();");

    fireEvent.click(screen.getByRole("button", { name: "1 old" }));
    expect(clean).toHaveTextContent("old_verify_call();");
  });

  it("renders 3-way JetBrains-style view fetching HEAD committed context", async () => {
    const onLoadFileContext = vi.fn().mockResolvedValue({
      repo_id: "backend",
      path: "src/auth.rs",
      side: "head_commit",
      start_line: 10,
      end_line: 10,
      is_binary: false,
      full_diff: false,
      total_lines: 20,
      lines: ["committed_verify_call();"],
      diff_lines: [],
    });

    render(<HunkViewer {...makeProps({ viewMode: "three_way", onLoadFileContext })} />);
    const threeWay = screen.getByTestId("three-way-diff");
    const colTitles = Array.from(threeWay.children).map((col) => col.textContent);
    expect(colTitles[0]).toContain("Base (Before)");
    expect(colTitles[1]).toContain("Result (Final)");
    expect(colTitles[2]).toContain("HEAD (Committed)");

    await waitFor(() => {
      expect(onLoadFileContext).toHaveBeenCalledWith("backend", "src/auth.rs", 10, 10, "head_commit");
    });
    expect(await screen.findByText("committed_verify_call();")).toBeInTheDocument();
    expect(screen.getByText("Working edits on top")).toBeInTheDocument();
  });

  it("highlights only genuinely differing lines in HEAD (Committed) even when lines are shifted", async () => {
    const base = makeProps();
    base.hunk = {
      ...base.hunk,
      old_start: 1,
      old_count: 3,
      new_start: 1,
      new_count: 4,
      lines: [
        "+inserted_at_top();",
        " unchanged_one();",
        " unchanged_two();",
        "-old_tail();",
        "+new_tail();",
      ],
    };
    const onLoadFileContext = vi.fn().mockResolvedValue({
      repo_id: "backend",
      path: "src/auth.rs",
      side: "head_commit",
      start_line: 1,
      end_line: 4,
      is_binary: false,
      full_diff: false,
      total_lines: 10,
      lines: ["unchanged_one();", "unchanged_two();", "committed_only();"],
      diff_lines: [],
    });

    render(<HunkViewer {...base} viewMode="three_way" onLoadFileContext={onLoadFileContext} />);
    const committedEl = await screen.findByText("committed_only();");
    expect(committedEl.closest(".flex")).toHaveClass("bg-amber-50/90");

    const threeWay = screen.getByTestId("three-way-diff");
    const headCol = threeWay.children[2] as HTMLElement;
    expect(within(headCol).getByText("unchanged_one();").closest(".flex")).not.toHaveClass("bg-amber-50/90");
    expect(within(headCol).getByText("unchanged_two();").closest(".flex")).not.toHaveClass("bg-amber-50/90");
  });

  it("folds and expands code blocks in unified diff with an inline summary pill", () => {
    const onToggleFoldStart = vi.fn();
    const base = makeProps();
    base.hunk = {
      ...base.hunk,
      old_start: 1,
      old_count: 4,
      new_start: 1,
      new_count: 4,
      lines: [" fn run() {", "  if (ok) {", "   work();", "  }"],
    };
    const foldRanges = [{ start_line: 1, end_line: 4, kind: "function", label: "fn run()" }];

    const { rerender } = render(
      <HunkViewer
        {...base}
        foldRanges={foldRanges}
        collapsedFoldStarts={new Set()}
        onToggleFoldStart={onToggleFoldStart}
      />
    );
    expect(screen.getByText("work();")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Fold block at line 1" }));
    expect(onToggleFoldStart).toHaveBeenCalledWith(1);

    rerender(
      <HunkViewer
        {...base}
        foldRanges={foldRanges}
        collapsedFoldStarts={new Set([1])}
        onToggleFoldStart={onToggleFoldStart}
      />
    );
    expect(screen.queryByText("work();")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /3 lines folded — click to expand/i }));
    expect(onToggleFoldStart).toHaveBeenCalledTimes(2);
  });

  it("renders inline diagnostic wavy underlines and gutter marker tooltip", () => {
    const base = makeProps();
    base.hunk = {
      ...base.hunk,
      old_start: 1,
      old_count: 1,
      new_start: 1,
      new_count: 1,
      lines: ["+let bad = missing_fn();"],
    };
    render(
      <HunkViewer
        {...base}
        diagnostics={[
          {
            line: 1,
            startCol: 11,
            endCol: 21,
            severity: "error",
            message: "Cannot find function missing_fn",
            source: "rustc",
          },
        ]}
      />
    );
    const diagSpan = screen.getByText("missing_fn");
    expect(diagSpan).toHaveClass("decoration-wavy", "decoration-rose-500");
    expect(diagSpan).toHaveAttribute("title", "Cannot find function missing_fn");
  });

  it("prefers semantic IDE references inside Blast radius when available", async () => {
    const onOpenDefinitionTarget = vi.fn();
    const onLookupCallSites = vi.fn();
    const onRequestReferences = vi.fn().mockResolvedValue({
      symbol: "verify_token",
      truncated: false,
      references: [
        {
          repoRelPath: "src/routes.rs",
          absPath: "/repo/src/routes.rs",
          line: 42,
          column: 5,
          snippet: "verify_token(&tok)?;",
        },
      ],
    });
    const base = makeProps({ onLookupCallSites });
    render(
      <HunkViewer
        {...base}
        repoRoot="/repo"
        onRequestReferences={onRequestReferences}
        onOpenDefinitionTarget={onOpenDefinitionTarget}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Usages" }));
    expect(await screen.findByText("IDE semantic")).toBeInTheDocument();
    expect(onLookupCallSites).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Open in IDE" }));
    expect(onOpenDefinitionTarget).toHaveBeenCalledWith({
      repoRelPath: "src/routes.rs",
      absPath: "/repo/src/routes.rs",
      line: 42,
      column: 5,
    });
  });

  it("opens blast radius panel from hover Usages action even when hunk.context_hint is null", async () => {
    vi.useFakeTimers();
    try {
      const origCaret = document.caretRangeFromPoint;
      const lineText = "let total = compute_sum(items);";
      document.caretRangeFromPoint = () => {
        const td = document.querySelector("td.whitespace-pre");
        const textNode = td?.firstChild?.firstChild ?? td?.firstChild ?? null;
        if (!textNode) return null;
        const r = document.createRange();
        r.setStart(textNode, 14);
        r.setEnd(textNode, 14);
        return r;
      };
      const onRequestHover = vi.fn().mockResolvedValue({
        symbolName: "compute_sum",
        signature: "fn compute_sum(items: &[i32]) -> i32",
        docsHtml: "<div><b>fn compute_sum</b><p>Sums items.</p></div>",
      });
      const onRequestReferences = vi.fn().mockResolvedValue({
        symbol: "compute_sum",
        truncated: false,
        references: [
          {
            repoRelPath: "src/main.rs",
            absPath: "/repo/src/main.rs",
            line: 88,
            column: 10,
            snippet: "compute_sum(&data)",
          },
        ],
      });
      const base = makeProps();
      base.hunk = {
        ...base.hunk,
        context_hint: null,
        old_start: 1,
        old_count: 1,
        new_start: 1,
        new_count: 1,
        lines: [`+${lineText}`],
      };

      render(
        <HunkViewer
          {...base}
          repoRoot="/repo"
          onRequestHover={onRequestHover}
          onRequestReferences={onRequestReferences}
        />
      );

      const codeCell = screen.getByText(lineText).closest("td")!;
      fireEvent.mouseMove(codeCell, { clientX: 50, clientY: 10 });
      // Before 550ms dwell delay: nothing requested or shown.
      await vi.advanceTimersByTimeAsync(300);
      expect(onRequestHover).not.toHaveBeenCalled();

      // After 550ms dwell delay: popover opens with docs, no duplicate plain signature <pre>.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(onRequestHover).toHaveBeenCalledTimes(1);
      const popover = screen.getByTestId("code-intel-popover");
      expect(popover).toBeInTheDocument();
      expect(popover.querySelector("pre")).toBeNull();

      // Click outside closes popover.
      fireEvent.mouseDown(document.body);
      expect(screen.queryByTestId("code-intel-popover")).toBeNull();

      // Re-open and click Usages — panel opens even though hunk.context_hint is null!
      fireEvent.mouseMove(codeCell, { clientX: 50, clientY: 10 });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(600);
      });
      const popover2 = screen.getByTestId("code-intel-popover");
      await act(async () => {
        fireEvent.click(within(popover2).getByRole("button", { name: "Usages" }));
        await Promise.resolve();
      });
      expect(screen.getByTestId("blast-radius-panel")).toBeInTheDocument();
      expect(screen.getAllByText("src/main.rs:88").length).toBeGreaterThanOrEqual(1);

      document.caretRangeFromPoint = origCaret;
    } finally {
      vi.useRealTimers();
    }
  });
});
