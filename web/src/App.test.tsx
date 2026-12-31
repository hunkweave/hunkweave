import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { HttpError, type HunkweaveApi } from "./lib/api";
import { resetIdeBridgeForTests } from "./lib/ideBridge";
import type { SessionResponse } from "./types/api";

afterEach(() => {
  delete window.acquireVsCodeApi;
  vi.unstubAllGlobals();
  resetIdeBridgeForTests();
});

function makeFixtureSession(): SessionResponse {
  return {
    session_id: "sess-1",
    review_id: "rv-1",
    title: "backend main..HEAD",
    revision: 0,
    analysis_state: "complete",
    active_strategy: "digest-ai",
    active_provider: "mock",
    auto_provider: "claude",
    editor_uri_template: "vscode://file/{abs_path}:{line}",
    reviewed_hashes: ["ch-hash-1"],
    ledger: {
      repos: [
        {
          repo_id: "backend",
          root: "/tmp/backend",
          branch: "feat/auth",
          range_label: "main..HEAD",
          stream_key: "stream-backend",
          pr_url: null,
          is_readonly_cache: false,
        },
      ],
      files: [
        {
          repo_id: "backend",
          rel_path: "src/auth.rs",
          old_path: null,
          status: "modified",
          role: "source",
          noise: "hand_written",
          is_sensitive: false,
          is_binary: false,
          added_lines: 4,
          removed_lines: 1,
          bulk_summary: null,
          hunks: [
            {
              id: "h1",
              content_hash: "ch-hash-1",
              repo_id: "backend",
              file_path: "src/auth.rs",
              old_start: 10,
              old_count: 2,
              new_start: 10,
              new_count: 5,
              header: "@@ -10,2 +10,5 @@",
              context_hint: "fn verify",
              added_lines: 3,
              removed_lines: 0,
              is_bulk_placeholder: false,
              lines: [" fn verify() {", "+  check_expiry();", "+  return true;", " }"],
            },
            {
              id: "h2",
              content_hash: "ch-hash-2",
              repo_id: "backend",
              file_path: "src/auth.rs",
              old_start: 30,
              old_count: 1,
              new_start: 33,
              new_count: 2,
              header: "@@ -30,1 +33,2 @@",
              context_hint: "fn sign",
              added_lines: 1,
              removed_lines: 1,
              is_bulk_placeholder: false,
              lines: ["- old_sign();", "+ new_sign();"],
            },
          ],
        },
        {
          repo_id: "backend",
          rel_path: "src/routes.rs",
          old_path: null,
          status: "modified",
          role: "source",
          noise: "hand_written",
          is_sensitive: false,
          is_binary: false,
          added_lines: 2,
          removed_lines: 0,
          bulk_summary: null,
          hunks: [
            {
              id: "h3",
              content_hash: "ch-hash-3",
              repo_id: "backend",
              file_path: "src/routes.rs",
              old_start: 1,
              old_count: 1,
              new_start: 1,
              new_count: 3,
              header: "@@ -1,1 +1,3 @@",
              context_hint: "fn router",
              added_lines: 2,
              removed_lines: 0,
              is_bulk_placeholder: false,
              lines: ["+ mount_auth();"],
            },
          ],
        },
      ],
    },
    plan: {
      schema_version: 1,
      strategy: "digest-ai",
      overview: "Auth and routing update",
      chapters: [
        {
          id: "ch-1",
          order: 1,
          title: "Token Verification",
          risk: "high",
          kind: "feature",
          summary: "Updates token expiry and signing.",
          key_decisions: [
            {
              title: "Enforce expiry check",
              rationale: "Rejects stale sessions.",
              hunk_ids: ["h1"],
            },
          ],
          hunk_ids: ["h1", "h2"],
          spec_refs: ["SPEC-AUTH-1"],
        },
        {
          id: "ch-2",
          order: 2,
          title: "Route Mounting",
          risk: "low",
          kind: "feature",
          summary: "Mounts auth route into router.",
          key_decisions: [],
          hunk_ids: ["h3"],
          spec_refs: [],
        },
      ],
      edges: [
        {
          from_chapter: "ch-1",
          to_chapter: "ch-2",
          kind: "static",
          label: "exports middleware",
        },
      ],
      spec_traceability: [
        {
          requirement: "SPEC-AUTH-1",
          status: "covered",
          chapter_ids: ["ch-1"],
        },
      ],
      orphan_hunk_ids: [],
      unassigned_hunk_ids: [],
      coverage_stats: {
        total_handwritten_hunks: 3,
        assigned_handwritten_hunks: 3,
        folded_noise_files: 0,
      },
    },
    notes: [],
    changed_notes: [
      {
        id: "note-changed-1",
        session_id: "sess-old",
        repo_stream_key: "stream-backend",
        chapter_id: "ch-1",
        hunk_id: "h1",
        content_hash: "old-hash",
        repo_id: "backend",
        file_path: "src/auth.rs",
        line_start: 12,
        line_end: 14,
        body: "Fix expiry edge case",
        severity: "blocker",
        resolved: false,
        created_at: 1700000000,
      },
    ],
  };
}

function makeMockApi(session: SessionResponse): HunkweaveApi {
  return {
    getSession: vi.fn().mockResolvedValue(session),
    refreshReview: vi.fn().mockResolvedValue({ revision: 1 }),
    previewVerificationVersion: vi.fn().mockResolvedValue({
      preview: {
        repos: [],
        send: {
          handwritten_files: 1,
          handwritten_lines: 4,
          generated_files: 0,
          bulk_files: 0,
          sensitive_files: 0,
        },
        commit_subjects: 0,
        spec_names: [],
        pr_specs: 0,
        fingerprint: "verification-fingerprint",
      },
      title: `${session.title} (verification)`,
      strategy: session.active_strategy,
    }),
    startVerificationVersion: vi.fn().mockResolvedValue({ review_id: "rv-verification" }),
    getRevision: vi.fn().mockResolvedValue({ revision: session.revision }),
    streamAnalysis: vi.fn().mockReturnValue(() => {}),
    rerunAnalysis: vi.fn().mockResolvedValue({
      status: "complete",
      strategy: "digest-ai",
      provider: "mock",
      plan: session.plan,
    }),
    getFileContext: vi.fn().mockResolvedValue({
      repo_id: "backend",
      path: "src/auth.rs",
      side: "head",
      start_line: 1,
      end_line: 20,
      is_binary: false,
      full_diff: false,
      lines: ["line 1", "line 2"],
      diff_lines: [],
    }),
    setHunkStatus: vi.fn().mockImplementation(async (contentHash, reviewed) => ({
      content_hash: contentHash,
      reviewed,
    })),
    setChapterReviewed: vi.fn().mockResolvedValue({
      chapter_id: "ch-1",
      reviewed: true,
      updated_count: 2,
    }),
    createNote: vi.fn().mockImplementation(async (draft) => ({
      id: "note-new-1",
      session_id: "sess-1",
      repo_stream_key: "stream-backend",
      chapter_id: draft.chapter_id ?? null,
      hunk_id: draft.hunk_id ?? null,
      content_hash: draft.content_hash ?? null,
      repo_id: draft.repo_id ?? null,
      file_path: draft.file_path ?? null,
      line_start: draft.line_start ?? null,
      line_end: draft.line_end ?? null,
      body: draft.body,
      severity: draft.severity ?? null,
      resolved: false,
      created_at: 1700000100,
    })),
    resolveAllNotes: vi.fn().mockResolvedValue({ resolved_count: 1 }),
    updateNote: vi.fn().mockResolvedValue({
      id: "note-changed-1",
      session_id: "sess-old",
      repo_stream_key: "stream-backend",
      chapter_id: "ch-1",
      hunk_id: "h1",
      content_hash: "old-hash",
      repo_id: "backend",
      file_path: "src/auth.rs",
      line_start: 12,
      line_end: 14,
      body: "Fix expiry edge case",
      severity: "blocker",
      resolved: true,
      created_at: 1700000000,
    }),
    deleteNote: vi.fn().mockResolvedValue({ deleted: true, id: "note-changed-1" }),
    exportAgentPrompt: vi.fn().mockResolvedValue({ prompt: "Fix prompt" }),
    exportMarkdown: vi.fn().mockResolvedValue({ markdown: "# Review" }),
    explainSelection: vi.fn().mockResolvedValue({
      format: "example",
      markdown: "Explained",
      mermaid: null,
      sanitized_html: null,
      cached: false,
    }),
  };
}

function activeHunk(): string | null {
  return document.querySelector('[data-active="true"]')?.getAttribute("data-hunk-id") ?? null;
}

describe("App cockpit state, coverage, navigation, and shortcuts", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.history.replaceState(null, "", "#");
  });


  it("renders coverage reviewed/total, the notes-to-verify banner, and switches chapter from the sidebar", async () => {
    const api = makeMockApi(makeFixtureSession());
    render(<App api={api} />);

    // Top coverage bar reads reviewed/total accurately (1/3)
    expect(await screen.findByTestId("coverage-counter")).toHaveTextContent("1/3");

    // Verify Fixed Notes pill renders when changed_notes.length > 0
    expect(
      screen.getByRole("button", { name: /1 note to verify/i })
    ).toBeInTheDocument();

    // Active chapter initially ch-1
    expect(screen.getByTestId("active-chapter-title")).toHaveTextContent("Token Verification");
    expect(activeHunk()).toBe("h1");

    // Clicking ch-2 in System Map switches Chapter Walkthrough and HunkViewer
    fireEvent.click(screen.getByTestId("chapter-nav-ch-2"));
    expect(screen.getByTestId("active-chapter-title")).toHaveTextContent("Route Mounting");
    expect(activeHunk()).toBe("h3");
  });

  it("publishes unresolved note locations to native IDE markers", async () => {
    const posted: unknown[] = [];
    window.acquireVsCodeApi = () => ({ postMessage: (message) => posted.push(message) });
    resetIdeBridgeForTests();
    render(<App api={makeMockApi(makeFixtureSession())} />);

    await waitFor(() => {
      expect(posted).toContainEqual({
        type: "review-notes",
        reviewId: "rv-1",
        markers: [{
          noteId: "note-changed-1",
          hunkId: "h1",
          contentHash: "old-hash",
          repoRoot: "/tmp/backend",
          relPath: "src/auth.rs",
          lineStart: 12,
          lineEnd: 14,
          body: "Fix expiry edge case",
          severity: "blocker",
          changed: true,
        }],
      });
    });

    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        data: {
          type: "focus-note",
          note: {
            reviewId: "rv-1",
            noteId: "note-changed-1",
            hunkId: "h2",
            contentHash: "ch-hash-2",
          },
        },
      }));
    });
    expect(await screen.findByText("Review Notes & Agent Fix Export")).toBeInTheDocument();
    expect(activeHunk()).toBe("h2");
    await waitFor(() => {
      expect(document.querySelector('[data-note-id="note-changed-1"]')).toHaveFocus();
    });

    delete window.acquireVsCodeApi;
    resetIdeBridgeForTests();
  });

  it("shows the first chapter and hunk in the same paint as the loaded cockpit", async () => {
    const api = makeMockApi(makeFixtureSession());
    let firstPaint: { title: string | null; hunk: string | null } | null = null;
    const observer = new MutationObserver(() => {
      if (firstPaint || !document.querySelector('[data-testid="coverage-counter"]')) return;
      firstPaint = {
        title: document.querySelector('[data-testid="active-chapter-title"]')?.textContent ?? null,
        hunk: activeHunk(),
      };
    });
    observer.observe(document.body, { childList: true, subtree: true });
    try {
      render(<App api={api} />);
      await screen.findByTestId("coverage-counter");
    } finally {
      observer.disconnect();
    }
    expect(firstPaint).toEqual({ title: "Token Verification", hunk: "h1" });
  });

  it("handles keyboard shortcuts (j, k, [, ], r, n, e, m) and disables them inside textarea/input", async () => {
    const api = makeMockApi(makeFixtureSession());
    render(<App api={api} />);

    await screen.findByTestId("coverage-counter");
    expect(activeHunk()).toBe("h1");

    // j moves to next hunk (h2)
    fireEvent.keyDown(window, { key: "j" });
    expect(activeHunk()).toBe("h2");

    // k moves back to previous hunk (h1)
    fireEvent.keyDown(window, { key: "k" });
    expect(activeHunk()).toBe("h1");

    // ] moves to next chapter (ch-2 -> h3)
    fireEvent.keyDown(window, { key: "]" });
    expect(screen.getByTestId("active-chapter-title")).toHaveTextContent("Route Mounting");
    expect(activeHunk()).toBe("h3");

    // [ moves back to previous chapter (ch-1 -> h1)
    fireEvent.keyDown(window, { key: "[" });
    expect(screen.getByTestId("active-chapter-title")).toHaveTextContent("Token Verification");
    expect(activeHunk()).toBe("h1");

    // r toggles reviewed state of current hunk (h1 was reviewed -> false => 0/3)
    fireEvent.keyDown(window, { key: "r" });
    await waitFor(() => {
      expect(api.setHunkStatus).toHaveBeenCalledWith("ch-hash-1", false);
    });
    await waitFor(() => expect(screen.getByTestId("coverage-counter")).toHaveTextContent("0/3"));
    expect(activeHunk()).toBe("h1");

    // r on an unreviewed hunk marks it and advances to the next unreviewed hunk
    fireEvent.keyDown(window, { key: "r" });
    await waitFor(() => expect(screen.getByTestId("coverage-counter")).toHaveTextContent("1/3"));
    await waitFor(() => expect(activeHunk()).toBe("h2"));
    fireEvent.keyDown(window, { key: "k" });
    expect(activeHunk()).toBe("h1");

    // m toggles System Map visibility (taking zero space when closed, and toggled from header)
    expect(screen.getByTestId("system-map-panel")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Toggle system map" })).toHaveAttribute(
      "aria-pressed",
      "true"
    );
    fireEvent.keyDown(window, { key: "m" });
    expect(screen.queryByTestId("system-map-panel")).toBeNull();
    expect(screen.getByRole("button", { name: "Toggle system map" })).toHaveAttribute(
      "aria-pressed",
      "false"
    );
    fireEvent.click(screen.getByRole("button", { name: "Toggle system map" }));
    expect(await screen.findByTestId("system-map-panel")).toBeInTheDocument();

    // e opens ExplainDrawer without immediately sending an AI request; user chooses mode first
    fireEvent.keyDown(window, { key: "e" });
    const drawer = await screen.findByTestId("explain-drawer");
    expect(drawer).toBeInTheDocument();
    expect(api.explainSelection).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Diagram" }));
    expect(api.explainSelection).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Generate explanation" }));
    await waitFor(() => {
      expect(api.explainSelection).toHaveBeenCalledWith(
        expect.objectContaining({ mode: "diagram" })
      );
    });

    // n opens inline note composer; typing j/k/r/m inside textarea does NOT trigger shortcuts
    fireEvent.keyDown(window, { key: "n" });
    const textarea = screen.getByLabelText(/New review note/i);
    expect(textarea).toBeInTheDocument();

    fireEvent.keyDown(textarea, { key: "j" });
    expect(activeHunk()).toBe("h1");
    fireEvent.keyDown(textarea, { key: "]" });
    expect(screen.getByTestId("active-chapter-title")).toHaveTextContent("Token Verification");
  });

  it("supports Open in Editor URI, BulkData fold/expand, and local-only sensitive file Explain guard", async () => {
    const session = makeFixtureSession();
    session.ledger.files.push(
      {
        repo_id: "backend",
        rel_path: "migrations/0001_seed.sql",
        old_path: null,
        status: "added",
        role: "migration",
        noise: "bulk_data",
        is_sensitive: false,
        is_binary: false,
        added_lines: 2000,
        removed_lines: 0,
        bulk_summary: {
          added_lines: 2000,
          removed_lines: 0,
          is_binary: false,
          detected_statements_or_keys: ["INSERT INTO users"],
          head_preview: ["+INSERT INTO users VALUES (1);"],
          tail_preview: [],
          summary_note: "Large SQL seed folded (2000 lines)",
        },
        hunks: [
          {
            id: "h-bulk",
            content_hash: "ch-hash-bulk",
            repo_id: "backend",
            file_path: "migrations/0001_seed.sql",
            old_start: 1,
            old_count: 0,
            new_start: 1,
            new_count: 2000,
            header: "@@ -0,0 +1,2000 @@",
            context_hint: null,
            added_lines: 2000,
            removed_lines: 0,
            is_bulk_placeholder: true,
            lines: [],
          },
        ],
      },
      {
        repo_id: "backend",
        rel_path: ".env.production",
        old_path: null,
        status: "modified",
        role: "config",
        noise: "hand_written",
        is_sensitive: true,
        is_binary: false,
        added_lines: 1,
        removed_lines: 0,
        bulk_summary: null,
        hunks: [
          {
            id: "h-sens",
            content_hash: "ch-hash-sens",
            repo_id: "backend",
            file_path: ".env.production",
            old_start: 1,
            old_count: 1,
            new_start: 1,
            new_count: 2,
            header: "@@ -1,1 +1,2 @@",
            context_hint: null,
            added_lines: 1,
            removed_lines: 0,
            is_bulk_placeholder: false,
            lines: ["+SECRET_KEY=local"],
          },
        ],
      }
    );
    session.plan!.chapters.push(
      {
        id: "ch-mechanical",
        order: 99,
        title: "Mechanical & Bulk Data",
        risk: "low",
        kind: "mechanical",
        summary: "Folded bulk data.",
        key_decisions: [],
        hunk_ids: ["h-bulk"],
        spec_refs: [],
      },
      {
        id: "ch-sensitive",
        order: 100,
        title: "Sensitive Files (Local Only)",
        risk: "high",
        kind: "sensitive",
        summary: "Local only files.",
        key_decisions: [],
        hunk_ids: ["h-sens"],
        spec_refs: [],
      }
    );

    const api = makeMockApi(session);
    (api.getFileContext as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      repo_id: "backend",
      path: "migrations/0001_seed.sql",
      side: "head",
      start_line: 1,
      end_line: 1,
      is_binary: false,
      full_diff: true,
      lines: [],
      diff_lines: ["@@ -0,0 +1,2000 @@", "+INSERT INTO users VALUES (1);"],
    });

    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");

    // Open in Editor link uses repo root + rel_path + hunk line
    const editorLink = screen.getAllByRole("link", { name: "Open in Editor" })[0];
    expect(editorLink).toHaveAttribute("href", "vscode://file//tmp/backend/src/auth.rs:10");

    // Navigate to BulkData chapter and load full raw diff on demand
    fireEvent.click(screen.getByTestId("chapter-nav-ch-mechanical"));
    expect(screen.getByText(/Large SQL seed folded/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Load Full Raw Diff/i }));
    await waitFor(() => {
      expect(api.getFileContext).toHaveBeenCalledWith({
        repo_id: "backend",
        path: "migrations/0001_seed.sql",
        full_diff: true,
      });
    });
    expect(await screen.findByText(/Full raw diff \(2 lines\)/i)).toBeInTheDocument();

    // Navigate to Sensitive chapter: Explain button cleanly hidden & badge rendered
    fireEvent.click(screen.getByTestId("chapter-nav-ch-sensitive"));
    expect(screen.getByText(/Sensitive · Local Only/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Explain" })).toBeNull();
  });

  it("restricts Provider selector to supported CLIs and none, and resolves changedNotes via Resolve All", async () => {
    const api = makeMockApi(makeFixtureSession());
    render(<App api={api} />);

    await screen.findByTestId("coverage-counter");

    // Provider selector restricts to auto, claude, codex, agy, none, plus active unlisted provider ('mock')
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const drawer = await screen.findByTestId("settings-drawer");
    const providerSelect = within(drawer).getByRole("combobox", { name: "Provider" });
    expect(providerSelect).toHaveAttribute("data-value", "mock");
    fireEvent.click(providerSelect);
    const listbox = await screen.findByRole("listbox");
    const optionValues = within(listbox)
      .getAllByRole("option")
      .map((o) => o.getAttribute("data-value"));
    expect(optionValues).toContain("auto");
    expect(optionValues).toContain("claude");
    expect(optionValues).toContain("codex");
    expect(optionValues).toContain("agy");
    expect(optionValues).toContain("copilot");
    expect(optionValues).toContain("none");
    expect(optionValues).toContain("mock");
    expect(optionValues).not.toContain("gemini");
    expect(optionValues).not.toContain("anthropic");
    expect(optionValues).not.toContain("openai");
    expect(optionValues).not.toContain("gemini-api");
    expect(optionValues).not.toContain("ollama");
    fireEvent.click(providerSelect);
    fireEvent.click(within(drawer).getByRole("button", { name: "Close settings" }));

    // Unresolved count includes changed_notes (1)
    expect(screen.getByRole("button", { name: /Notes & Export \(1\)/i })).toBeInTheDocument();
    const verifyPill = screen.getByRole("button", { name: /1 note to verify/i });
    fireEvent.click(verifyPill);

    // Resolve All is available even when only changedNotes are unresolved
    const resolveAllBtn = screen.getByRole("button", { name: "Resolve All" });
    fireEvent.click(resolveAllBtn);

    await waitFor(() => {
      expect(api.resolveAllNotes).toHaveBeenCalledTimes(1);
    });

    // Verify Fixed Notes pill clears and Notes & Export counter drops to (0)
    expect(
      screen.queryByRole("button", { name: /note to verify/i })
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Notes & Export \(0\)/i })).toBeInTheDocument();
  });

  it("starts a separate verification review from changed notes and preserves the source", async () => {
    const api = makeMockApi(makeFixtureSession());
    const onNavigateReview = vi.fn();
    render(<App api={api} onNavigateReview={onNavigateReview} />);

    await screen.findByTestId("coverage-counter");
    fireEvent.click(screen.getByRole("button", { name: /Notes & Export \(1\)/i }));
    fireEvent.click(screen.getByRole("button", { name: "Preview verification" }));
    fireEvent.click(await screen.findByRole("button", { name: "Start verification version" }));

    await waitFor(() => {
      expect(api.startVerificationVersion).toHaveBeenCalledWith("verification-fingerprint");
      expect(onNavigateReview).toHaveBeenCalledWith("rv-verification");
    });

    expect(api.refreshReview).not.toHaveBeenCalled();
    expect(api.rerunAnalysis).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Review Notes and Export" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Notes & Export \(1\)/i })).toBeInTheDocument();
  });

  it("copies a note-specific fix prompt for the selected agent and exposes verification afterward", async () => {
    const session = makeFixtureSession();
    session.notes = [session.changed_notes[0]];
    session.changed_notes = [];
    const api = makeMockApi(session);
    render(<App api={api} />);

    await screen.findByTestId("coverage-counter");
    fireEvent.click(screen.getByRole("button", { name: /Notes & Export \(1\)/i }));
    fireEvent.click(screen.getByRole("button", { name: "Copy fix prompt" }));

    await waitFor(() => {
      expect(api.exportAgentPrompt).toHaveBeenCalledWith(["note-changed-1"]);
    });
    expect(screen.getByText("Focused Agent Fix Prompt · mock CLI")).toBeInTheDocument();
    expect(screen.getByTestId("exported-prompt-rendered")).toHaveTextContent("Fix prompt");
    fireEvent.click(screen.getByRole("button", { name: "Raw" }));
    expect(screen.getByRole("textbox")).toHaveValue("Fix prompt");
    expect(screen.getByRole("button", { name: "Preview verification" })).toBeInTheDocument();
  });

  it("navigates to and compares a linked verification review", async () => {
    const source = makeFixtureSession();
    source.verification_versions = [{ review_id: "rv-verification", title: "Verification" }];
    source.changed_notes[0].body = "Original note text";
    source.changed_notes[0].resolved = true;
    source.ledger.files[0].hunks.push({
      ...source.ledger.files[0].hunks[0],
      id: "h-removed",
      content_hash: "ch-hash-removed",
      header: "@@ -80,2 +80,0 @@",
      lines: ["-removed_line();"],
    });
    const verification = structuredClone(source);
    verification.review_id = "rv-verification";
    verification.title = "Verification";
    verification.verification_parent = { review_id: source.review_id, title: source.title };
    verification.verification_versions = [];
    verification.ledger.files[0].hunks = verification.ledger.files[0].hunks.filter(
      (hunk) => hunk.id !== "h-removed"
    );
    verification.ledger.files[0].hunks.push({
      ...verification.ledger.files[0].hunks[0],
      id: "h-new",
      content_hash: "ch-hash-new",
      header: "@@ -50,0 +51,2 @@",
      lines: ["+added_line();"],
    });
    const changedNote = {
      ...source.changed_notes[0],
      body: "Verification note text",
      resolved: false,
      line_start: 22,
      line_end: 24,
      severity: "low",
    };
    verification.notes = [changedNote];
    verification.changed_notes = [];
    const fetchMock = vi.fn().mockImplementation((_input, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        const resolved = JSON.parse(String(init.body)).resolved as boolean;
        verification.notes = verification.notes.map((note) => ({ ...note, resolved }));
        return Promise.resolve({
          ok: true,
          json: async () => ({ ...changedNote, resolved }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => structuredClone(verification) });
    });
    vi.stubGlobal("fetch", fetchMock);
    const onNavigateReview = vi.fn();
    const api = makeMockApi(source);
    render(<App api={api} onNavigateReview={onNavigateReview} />);

    fireEvent.click(await screen.findByRole("combobox", { name: "Review version" }));
    fireEvent.click(await screen.findByRole("option", { name: /v2 · Verification/i }));
    expect(onNavigateReview).toHaveBeenCalledWith("rv-verification");
    fireEvent.click(screen.getByRole("button", { name: "Compare" }));

    expect(await screen.findByRole("dialog", { name: "Verification comparison" })).toBeTruthy();
    const updatedNote = screen.getByText("Updated · src/auth.rs:22").closest("li");
    expect(updatedNote).toHaveTextContent("Original: Original note text");
    expect(updatedNote).toHaveTextContent("Verification: Verification note text");
    expect(updatedNote).toHaveTextContent("Original location: src/auth.rs:12-14");
    expect(updatedNote).toHaveTextContent("Verification location: src/auth.rs:22-24");
    expect(updatedNote).toHaveTextContent("Original severity: blocker");
    expect(updatedNote).toHaveTextContent("Verification severity: low");
    expect(screen.getAllByText("Matched by hunk ID")).toHaveLength(2);
    fireEvent.click(screen.getByRole("tab", { name: /Changed Code/i }));
    const hunkChanges = screen.getByRole("region", { name: "Hunk changes" });
    expect(hunkChanges).toHaveTextContent("1 modified · 0 added · 0 removed · 3 unchanged");
    expect(within(hunkChanges).getByText("added_line();")).toBeInTheDocument();
    expect(within(hunkChanges).getByText("removed_line();")).toBeInTheDocument();
    fireEvent.click(within(hunkChanges).getByRole("button", { name: "Open in verification" }));
    expect(onNavigateReview).toHaveBeenLastCalledWith("rv-verification", "h-new");
    expect(screen.queryByRole("dialog", { name: "Verification comparison" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Compare" }));
    expect(await screen.findByRole("dialog", { name: "Verification comparison" })).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: /Changed Code/i }));
    fireEvent.click(within(screen.getByRole("region", { name: "Hunk changes" })).getByRole("button", { name: "Open in original" }));
    expect(onNavigateReview).toHaveBeenLastCalledWith("rv-verification", "h-new");
    expect(screen.queryByRole("dialog", { name: "Verification comparison" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Compare" }));
    expect(await screen.findByRole("dialog", { name: "Verification comparison" })).toBeTruthy();
    const noteChanges = screen.getByRole("region", { name: "Note changes" });
    fireEvent.click(within(noteChanges).getByRole("button", { name: "Open in verification" }));
    expect(onNavigateReview).toHaveBeenLastCalledWith("rv-verification", "h1");
    expect(screen.queryByRole("dialog", { name: "Verification comparison" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Compare" }));
    expect(await screen.findByRole("dialog", { name: "Verification comparison" })).toBeTruthy();
    fireEvent.click(within(screen.getByRole("region", { name: "Note changes" })).getByRole("button", { name: "Open in original" }));
    expect(activeHunk()).toBe("h1");
    expect(screen.queryByRole("dialog", { name: "Verification comparison" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Compare" }));
    expect(await screen.findByRole("dialog", { name: "Verification comparison" })).toBeTruthy();
    const refreshedNoteChanges = screen.getByRole("region", { name: "Note changes" });
    expect(within(refreshedNoteChanges).queryByText("Verified")).not.toBeInTheDocument();
    verification.notes = verification.notes.map((note) => ({ ...note, resolved: true }));
    fireEvent.click(within(refreshedNoteChanges).getByRole("button", { name: "Mark verified" }));

    await waitFor(() => {
      expect(api.updateNote).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/r/rv-verification/notes/note-changed-1",
        expect.objectContaining({ method: "PATCH" })
      );
      expect(within(refreshedNoteChanges).getByText("Verified")).toBeTruthy();
    });
    fireEvent.click(within(refreshedNoteChanges).getByRole("button", { name: "Reopen" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/r/rv-verification/notes/note-changed-1",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ resolved: false }),
        })
      );
      expect(within(refreshedNoteChanges).queryByText("Verified")).not.toBeInTheDocument();
      expect(within(refreshedNoteChanges).getByRole("button", { name: "Mark verified" })).toBeInTheDocument();
    });
  });

  it("marks notes in a verification review and navigates to removed hunks in the original", async () => {
    const source = makeFixtureSession();
    const removedHunk = {
      ...source.ledger.files[0].hunks[0],
      id: "h-removed",
      content_hash: "ch-hash-removed",
      header: "@@ -80,2 +80,0 @@",
    };
    source.ledger.files[0].hunks.push(removedHunk);
    const verification = structuredClone(source);
    verification.review_id = "rv-verification";
    verification.title = "Verification";
    verification.verification_parent = { review_id: source.review_id, title: source.title };
    verification.ledger.files[0].hunks = verification.ledger.files[0].hunks.filter(
      (hunk) => hunk.id !== "h-removed"
    );
    const fetchMock = vi.fn().mockImplementation((_input, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        const resolved = JSON.parse(String(init.body)).resolved as boolean;
        return Promise.resolve({
          ok: true,
          json: async () => ({ ...source.changed_notes[0], resolved }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => source });
    });
    vi.stubGlobal("fetch", fetchMock);
    const onNavigateReview = vi.fn();
    const api = makeMockApi(verification);
    render(<App api={api} onNavigateReview={onNavigateReview} />);

    await screen.findByTestId("coverage-counter");
    fireEvent.click(screen.getByRole("combobox", { name: "Review version" }));
    fireEvent.click(await screen.findByRole("option", { name: /v1 · Original/i }));
    expect(onNavigateReview).toHaveBeenCalledWith(source.review_id);
    fireEvent.click(screen.getByRole("button", { name: "Compare original" }));
    expect(await screen.findByRole("dialog", { name: "Verification comparison" })).toBeTruthy();
    fireEvent.click(within(screen.getByRole("region", { name: "Note changes" })).getByRole("button", { name: "Mark verified" }));
    await waitFor(() => {
      expect(api.updateNote).toHaveBeenCalledWith("note-changed-1", { resolved: true });
      expect(screen.getByText("Verified")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("tab", { name: /Changed Code/i }));
    fireEvent.click(within(screen.getByRole("region", { name: "Hunk changes" })).getByRole("button", { name: "Open in original" }));

    expect(onNavigateReview).toHaveBeenCalledWith(source.review_id, "h-removed");
  });

  it("marks verification notes in place when comparing from the verification review", async () => {
    const source = makeFixtureSession();
    const verification = structuredClone(source);
    verification.review_id = "rv-verification";
    verification.title = "Verification";
    verification.verification_parent = { review_id: source.review_id, title: source.title };
    const fetchMock = vi.fn().mockImplementation((_input, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        return Promise.resolve({
          ok: true,
          json: async () => ({ ...verification.changed_notes[0], resolved: true }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => source });
    });
    vi.stubGlobal("fetch", fetchMock);
    const api = makeMockApi(verification);
    render(<App api={api} />);

    await screen.findByTestId("coverage-counter");
    fireEvent.click(screen.getByRole("button", { name: "Compare original" }));
    expect(await screen.findByRole("dialog", { name: "Verification comparison" })).toBeTruthy();
    const noteChanges = screen.getByRole("region", { name: "Note changes" });
    fireEvent.click(within(noteChanges).getByRole("button", { name: "Mark verified" }));

    await waitFor(() => {
      expect(api.updateNote).toHaveBeenCalledWith("note-changed-1", { resolved: true });
      expect(within(noteChanges).getByText("Verified")).toBeInTheDocument();
    });
  });

  it("matches single-line notes and closes comparison modal on Escape without moving cockpit selection", async () => {
    const source = makeFixtureSession();
    source.changed_notes[0].line_start = source.ledger.files[0].hunks[0].new_start;
    source.changed_notes[0].line_end = null;
    source.changed_notes[0].content_hash = "old-hash";
    source.changed_notes[0].hunk_id = "missing-hunk";
    source.verification_versions = [{ review_id: "rv-verification", title: "Verification" }];
    const verification = structuredClone(source);
    verification.review_id = "rv-verification";
    verification.title = "Verification";
    verification.verification_parent = { review_id: source.review_id, title: source.title };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, json: async () => verification })
    );
    const api = makeMockApi(source);
    render(<App api={api} />);

    await screen.findByTestId("coverage-counter");
    const beforeHunk = activeHunk();
    fireEvent.click(screen.getByRole("button", { name: "Compare" }));
    const dialog = await screen.findByRole("dialog", { name: "Verification comparison" });
    expect(within(dialog).getAllByText("Matched by line overlap")).toHaveLength(2);

    fireEvent.keyDown(window, { key: "j" });
    expect(activeHunk()).toBe(beforeHunk);

    fireEvent.keyDown(dialog, { key: "Escape" });
    // Native <dialog> fires cancel/close; trigger cancel directly for JSDOM compatibility.
    dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Verification comparison" })).not.toBeInTheDocument();
    });
  });

  it("opens the current diff location when a changed note's old hunk no longer exists", async () => {
    const session = makeFixtureSession();
    session.changed_notes[0].file_path = "src/routes.rs";
    const api = makeMockApi(session);
    render(<App api={api} />);

    await screen.findByTestId("coverage-counter");
    fireEvent.click(screen.getByRole("button", { name: /Notes & Export \(1\)/i }));
    fireEvent.click(screen.getByRole("button", { name: "backend:src/routes.rs:12" }));

    expect(activeHunk()).toBe("h3");
    expect(screen.queryByRole("dialog", { name: "Review Notes and Export" })).not.toBeInTheDocument();
  });

  it("streams live model activity logs while analysis runs and updates plan on completion", async () => {
    const baseSession = makeFixtureSession();
    const finalPlan = baseSession.plan!;
    const pendingSession: SessionResponse = {
      ...baseSession,
      plan: null,
      analysis_state: "running",
    };

    let emitProgress: ((progress: import("./types/api").AnalysisProgress) => void) | null = null;
    const api = makeMockApi(pendingSession);
    vi.mocked(api.streamAnalysis).mockImplementation((onProgress) => {
      emitProgress = onProgress;
      return vi.fn();
    });

    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");
    await waitFor(() => {
      expect(emitProgress).not.toBeNull();
    });

    act(() => {
      emitProgress!({ Stage: "Extracting AST symbol and import graph" });
      emitProgress!({ Log: "agy session initialized" });
      emitProgress!({ Log: "agy streaming response (420 chars)…" });
    });

    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const logPanel = await screen.findByTestId("analysis-activity-log");
    expect(logPanel).toHaveTextContent("Extracting AST symbol and import graph");
    expect(logPanel).toHaveTextContent("agy session initialized");
    expect(logPanel).toHaveTextContent("agy streaming response (420 chars)…");

    act(() => {
      emitProgress!({
        Complete: {
          plan: finalPlan,
          report: {
            dropped_phantom_hunks: 0,
            deduped_hunks: 0,
            rescued_unassigned_hunks: 0,
            dropped_invalid_edges: 0,
            merged_overflow_chapters: 0,
          },
          metrics: {
            strategy: "ast-hybrid",
            provider: "agy",
            wall_ms: 1400,
            ast_ms: 200,
            map_ms: 0,
            reduce_ms: 1200,
            total_input_tokens: 100,
            total_output_tokens: 50,
            prompt_bytes: 12000,
            repair_retries: 0,
            rescued_hunks: 0,
          },
        },
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId("chapter-nav-ch-1")).toBeInTheDocument();
    });
    expect(screen.getByTestId("analysis-activity-log")).toHaveTextContent(
      /Analysis complete \(agy, ast-hybrid, 1\.4s\)/
    );
    fireEvent.click(within(screen.getByTestId("settings-drawer")).getByRole("button", { name: "Close settings" }));
  });

  it("shows every change as one readable list before a plan exists and keeps the reader's place when it arrives", async () => {
    const baseSession = makeFixtureSession();
    const finalPlan = baseSession.plan!;
    let emitProgress: ((progress: import("./types/api").AnalysisProgress) => void) | null = null;
    const api = makeMockApi({ ...baseSession, plan: null, analysis_state: "running" });
    vi.mocked(api.streamAnalysis).mockImplementation((onProgress) => {
      emitProgress = onProgress;
      return vi.fn();
    });

    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");

    expect(await screen.findByTestId("active-chapter-title")).toHaveTextContent("All changes");
    expect(document.querySelectorAll("[data-hunk-id]")).toHaveLength(3);
    expect(screen.queryByRole("button", { name: /Mark chapter reviewed/i })).toBeNull();

    fireEvent.keyDown(window, { key: "j" });
    fireEvent.keyDown(window, { key: "j" });
    expect(activeHunk()).toBe("h3");

    act(() => {
      emitProgress!({
        Complete: {
          plan: finalPlan,
          report: {
            dropped_phantom_hunks: 0,
            deduped_hunks: 0,
            rescued_unassigned_hunks: 0,
            dropped_invalid_edges: 0,
            merged_overflow_chapters: 0,
          },
          metrics: {
            strategy: "digest-ai",
            provider: "claude",
            wall_ms: 900,
            ast_ms: 0,
            map_ms: 500,
            reduce_ms: 400,
            total_input_tokens: 0,
            total_output_tokens: 0,
            prompt_bytes: 0,
            repair_retries: 0,
            rescued_hunks: 0,
          },
        },
      });
    });

    await waitFor(() =>
      expect(screen.getByTestId("active-chapter-title")).toHaveTextContent("Route Mounting")
    );
    expect(activeHunk()).toBe("h3");
  });

  it("hides reviewed hunks on demand and restores the active hunk from the URL hash", async () => {
    window.history.replaceState(null, "", "#hunk=h2");
    const api = makeMockApi(makeFixtureSession());
    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");

    await waitFor(() => expect(activeHunk()).toBe("h2"));
    expect(document.querySelector('[data-hunk-id="h1"]')).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const drawer = await screen.findByTestId("settings-drawer");
    fireEvent.click(within(drawer).getByRole("button", { name: "Hide reviewed" }));
    fireEvent.click(within(drawer).getByRole("button", { name: "Close settings" }));
    expect(document.querySelector('[data-hunk-id="h1"]')).toBeNull();
    expect(document.querySelector('[data-hunk-id="h2"]')).not.toBeNull();
    expect(screen.getByText(/1 reviewed hunk\(s\) hidden/)).toBeInTheDocument();
  });

  it("opens a review directly at the hunk carried in IDE navigation", async () => {
    const api = makeMockApi(makeFixtureSession());
    render(<App api={api} initialHunkId="h2" />);

    await screen.findByTestId("coverage-counter");
    expect(activeHunk()).toBe("h2");
  });

  it("offers a map-only view with a chapter summary and returns to the chosen chapter's diff", async () => {
    const api = makeMockApi(makeFixtureSession());
    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");

    fireEvent.keyDown(window, { key: "M", shiftKey: true });
    const mapPanel = screen.getByTestId("system-map-panel");
    expect(mapPanel).toHaveAttribute("data-full", "true");
    expect(screen.getByRole("main", { hidden: true })).not.toBeVisible();

    const summary = screen.getByRole("complementary", { name: "Selected chapter" });
    expect(summary).toHaveTextContent("Token Verification");

    fireEvent.click(screen.getByRole("button", { name: /Read this chapter/ }));
    expect(mapPanel).toHaveAttribute("data-full", "false");
    expect(screen.getByRole("main")).toBeVisible();
    expect(screen.getByTestId("active-chapter-title")).toHaveTextContent("Token Verification");
  });
});

describe("App per-review session", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.history.replaceState(null, "", "#");
  });

  it("does not open the analysis stream for an idle review and offers to run it", async () => {
    const api = makeMockApi({ ...makeFixtureSession(), plan: null, analysis_state: "idle" });
    vi.mocked(api.rerunAnalysis).mockResolvedValue({
      status: "running",
      strategy: "digest-ai",
      provider: "mock",
      plan: null,
    });
    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");

    expect(api.streamAnalysis).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Settings" })).toHaveAttribute(
      "title",
      expect.stringContaining("No analysis")
    );
    const status = screen.getByText(/No story yet/).closest('[role="status"]') as HTMLElement;
    expect(status).not.toBeNull();

    const run = Array.from(status.querySelectorAll("button")).find((b) => b.textContent === "Run with mock");
    expect(run).toBeDefined();
    fireEvent.click(run!);
    await waitFor(() => expect(api.rerunAnalysis).toHaveBeenCalledTimes(1));
  });

  it("Refresh re-collects and reloads the session", async () => {
    const first = makeFixtureSession();
    const second = makeFixtureSession();
    second.revision = 1;
    second.ledger.files[1].hunks.push({
      ...second.ledger.files[1].hunks[0],
      id: "h4",
      content_hash: "ch-hash-4",
    });
    second.plan!.chapters[1].hunk_ids.push("h4");
    const api = makeMockApi(first);
    vi.mocked(api.getSession).mockResolvedValueOnce(first).mockResolvedValueOnce(second);

    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");
    expect(document.querySelector('[data-hunk-id="h4"]')).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(api.getSession).toHaveBeenCalledTimes(2));
    expect(api.refreshReview).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("chapter-nav-ch-2"));
    await waitFor(() => expect(document.querySelector('[data-hunk-id="h4"]')).not.toBeNull());
  });

  it("reloads when another tab refreshed the review", async () => {
    const api = makeMockApi(makeFixtureSession());
    vi.mocked(api.getRevision).mockResolvedValue({ revision: 1 });
    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");
    expect(api.getSession).toHaveBeenCalledTimes(1);

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(api.getSession).toHaveBeenCalledTimes(2));
  });

  it("stays put on focus when the revision has not moved and shows no idle row with a plan", async () => {
    const api = makeMockApi(makeFixtureSession());
    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");
    expect(screen.queryByText(/No story yet/)).toBeNull();

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(api.getRevision).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(api.getSession).toHaveBeenCalledTimes(1);
  });

  it("keeps the cockpit and shows the error inline when a reload after Refresh fails", async () => {
    const api = makeMockApi(makeFixtureSession());
    vi.mocked(api.getSession)
      .mockResolvedValueOnce(makeFixtureSession())
      .mockRejectedValueOnce(new Error("reload went wrong"));
    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    const alert = await screen.findByText("reload went wrong");
    expect(alert.closest('[role="alert"]')).not.toBeNull();
    expect(screen.getByTestId("coverage-counter")).toHaveTextContent("1/3");
    expect(screen.queryByText("Unable to load hunkweave session")).toBeNull();
  });

  it("shows a PR refresh failure's server message and keeps the cockpit", async () => {
    const api = makeMockApi(makeFixtureSession());
    const msg = "could not open pull request https://github.com/o/r/pull/7: gh: not logged in";
    vi.mocked(api.refreshReview).mockRejectedValueOnce(new HttpError(msg, 502));
    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    const alert = await screen.findByText(msg);
    expect(alert.closest('[role="alert"]')).not.toBeNull();
    expect(screen.getByTestId("coverage-counter")).toBeInTheDocument();
  });

  it("ignores a stale reload that resolves after a newer one", async () => {
    const stale = makeFixtureSession();
    stale.revision = 1;
    const fresh = makeFixtureSession();
    fresh.revision = 2;
    fresh.ledger.files[1].hunks.push({
      ...fresh.ledger.files[1].hunks[0],
      id: "h4",
      content_hash: "ch-hash-4",
    });
    fresh.plan!.chapters[1].hunk_ids.push("h4");
    let resolveStale: (s: SessionResponse) => void = () => {};
    const api = makeMockApi(makeFixtureSession());
    vi.mocked(api.getRevision).mockResolvedValue({ revision: 2 });
    vi.mocked(api.getSession)
      .mockResolvedValueOnce(makeFixtureSession())
      .mockImplementationOnce(() => new Promise<SessionResponse>((r) => (resolveStale = r)))
      .mockResolvedValueOnce(fresh);
    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(api.getSession).toHaveBeenCalledTimes(2));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(api.getSession).toHaveBeenCalledTimes(3));
    fireEvent.click(screen.getByTestId("chapter-nav-ch-2"));
    await waitFor(() => expect(document.querySelector('[data-hunk-id="h4"]')).not.toBeNull());

    await act(async () => {
      resolveStale(stale);
    });
    expect(document.querySelector('[data-hunk-id="h4"]')).not.toBeNull();
  });

  it("follows the stream for a failed review and shows the server's failure instead of the idle row", async () => {
    const api = makeMockApi({ ...makeFixtureSession(), plan: null, analysis_state: "failed" });
    vi.mocked(api.streamAnalysis).mockImplementation((onEvent) => {
      queueMicrotask(() => onEvent({ Failed: "provider exploded" }));
      return () => {};
    });
    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");

    const failure = await screen.findByText(/Story analysis failed: provider exploded/);
    expect(failure.closest('[role="alert"]')).not.toBeNull();
    expect(api.streamAnalysis).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/No story yet/)).toBeNull();
  });

  it("clears a failed background reload's error once a later reload succeeds", async () => {
    const api = makeMockApi(makeFixtureSession());
    vi.mocked(api.getRevision).mockResolvedValue({ revision: 1 });
    vi.mocked(api.getSession)
      .mockResolvedValueOnce(makeFixtureSession())
      .mockRejectedValueOnce(new Error("reload went wrong"))
      .mockResolvedValueOnce(makeFixtureSession());
    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(await screen.findByText("reload went wrong")).toBeInTheDocument();

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(api.getSession).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.queryByText("reload went wrong")).toBeNull());
  });

  it("keeps an unrelated action error across a successful reload", async () => {
    const api = makeMockApi(makeFixtureSession());
    vi.mocked(api.getRevision).mockResolvedValue({ revision: 1 });
    vi.mocked(api.setHunkStatus).mockRejectedValue(new Error("status write failed"));
    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");

    fireEvent.keyDown(window, { key: "r" });
    expect(await screen.findByText("status write failed")).toBeInTheDocument();
    expect(screen.queryByText("This review was closed to save memory.")).toBeNull();

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(api.getSession).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(screen.getByText("status write failed")).toBeInTheDocument();
  });

  it("offers to reopen a review the server closed, without fetching until asked", async () => {
    const api = makeMockApi(makeFixtureSession());
    vi.mocked(api.getRevision).mockRejectedValue(new HttpError("review is not open; reload to reopen it", 404));
    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    const banner = await screen.findByText("This review was closed to save memory.");
    expect(banner.closest('[role="alert"]')).not.toBeNull();
    await act(async () => {});
    expect(api.getSession).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(api.getSession).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText("This review was closed to save memory.")).toBeNull());
  });

  it("offers to reopen when an action finds the review closed", async () => {
    const api = makeMockApi(makeFixtureSession());
    vi.mocked(api.setHunkStatus).mockRejectedValue(new HttpError("review is not open; reload to reopen it", 404));
    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");

    fireEvent.keyDown(window, { key: "r" });
    expect(await screen.findByText("This review was closed to save memory.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reopen" })).toBeInTheDocument();
    expect(api.getSession).toHaveBeenCalledTimes(1);
  });

  it("shows the server's message when the review cannot be rebuilt", async () => {
    const api = makeMockApi(makeFixtureSession());
    vi.mocked(api.getSession).mockRejectedValue(new Error("repository no longer exists: /tmp/gone"));
    render(<App api={api} />);
    expect(await screen.findByText("repository no longer exists: /tmp/gone")).toBeInTheDocument();
  });
  it("header links to the start screen", async () => {
    render(<App api={makeMockApi(makeFixtureSession())} />);
    await screen.findByTestId("coverage-counter");
    expect(screen.getByRole("link", { name: "New review" })).toHaveAttribute("href", "/");
  });

  const noStoryButton = () => {
    const status = screen.getByText(/No story yet/).closest('[role="status"]') as HTMLElement;
    return status.querySelector("button") as HTMLButtonElement;
  };

  it("run button names the provider it will use", async () => {
    const api = makeMockApi({
      ...makeFixtureSession(),
      plan: null,
      analysis_state: "idle",
      active_strategy: "digest-ai",
      active_provider: "auto",
      auto_provider: "claude",
    });
    vi.mocked(api.rerunAnalysis).mockResolvedValue({
      status: "running",
      strategy: "digest-ai",
      provider: "claude",
      plan: null,
    });
    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");

    const run = noStoryButton();
    expect(run).toHaveTextContent(/^Run with claude$/);
    expect(run).toBeEnabled();
    fireEvent.click(run);
    await waitFor(() =>
      expect(api.rerunAnalysis).toHaveBeenCalledWith({ strategy: "digest-ai", provider: "claude", refresh: true })
    );
  });

  it("run button says offline grouping for strategy none", async () => {
    const api = makeMockApi({
      ...makeFixtureSession(),
      plan: null,
      analysis_state: "idle",
      active_strategy: "none",
      active_provider: "none",
    });
    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");
    expect(noStoryButton()).toHaveTextContent(/^Run offline grouping$/);
  });

  it("run button is disabled without a provider", async () => {
    const api = makeMockApi({
      ...makeFixtureSession(),
      plan: null,
      analysis_state: "idle",
      active_strategy: "digest-ai",
      active_provider: "auto",
      auto_provider: null,
    });
    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");
    const run = noStoryButton();
    expect(run).toHaveTextContent(/^No AI provider found$/);
    expect(run).toBeDisabled();
  });

  const failedApi = (autoProvider: string | null) => {
    const api = makeMockApi({
      ...makeFixtureSession(),
      plan: null,
      analysis_state: "failed",
      active_strategy: "digest-ai",
      active_provider: "auto",
      auto_provider: autoProvider,
    });
    vi.mocked(api.streamAnalysis).mockImplementation((onEvent) => {
      queueMicrotask(() => onEvent({ Failed: "provider exploded" }));
      return () => {};
    });
    return api;
  };
  const retryButton = async () => {
    const failure = await screen.findByText(/Story analysis failed: provider exploded/);
    return (failure.closest('[role="alert"]') as HTMLElement).querySelector("button") as HTMLButtonElement;
  };

  it("retry names the provider it will use", async () => {
    const api = failedApi("claude");
    vi.mocked(api.rerunAnalysis).mockResolvedValue({
      status: "running",
      strategy: "digest-ai",
      provider: "claude",
      plan: null,
    });
    render(<App api={api} />);
    const retry = await retryButton();
    expect(retry).toHaveTextContent(/^Retry with claude$/);
    fireEvent.click(retry);
    await waitFor(() =>
      expect(api.rerunAnalysis).toHaveBeenCalledWith({ strategy: "digest-ai", provider: "claude", refresh: true })
    );
  });

  it("retry is disabled without a provider", async () => {
    const api = failedApi(null);
    render(<App api={api} />);
    const retry = await retryButton();
    expect(retry).toHaveTextContent(/^No AI provider found$/);
    expect(retry).toBeDisabled();
    fireEvent.click(retry);
    expect(api.rerunAnalysis).not.toHaveBeenCalled();
  });

  it("collapses a file even when it contains the active hunk", async () => {
    const api = makeMockApi(makeFixtureSession());
    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");

    expect(activeHunk()).toBe("h1");
    expect(document.querySelector('[data-hunk-id="h1"]')).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Collapse auth.rs" }));
    expect(document.querySelector('[data-hunk-id="h1"]')).toBeNull();
    expect(document.querySelector('[data-hunk-id="h2"]')).toBeNull();
    expect(screen.getByText("2 hunk(s) collapsed")).toBeInTheDocument();
  });

  it("toggles and persists the collapsible navigation sidebar via button and b shortcut", async () => {
    const api = makeMockApi(makeFixtureSession());
    const { unmount } = render(<App api={api} />);
    await screen.findByTestId("coverage-counter");

    expect(screen.getByTestId("navigation-sidebar")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Toggle navigation sidebar" }));
    expect(screen.queryByTestId("navigation-sidebar")).toBeNull();

    fireEvent.keyDown(window, { key: "b" });
    expect(screen.getByTestId("navigation-sidebar")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "b" });
    expect(screen.queryByTestId("navigation-sidebar")).toBeNull();
    unmount();

    // Closed preference persists across mounts.
    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");
    expect(screen.queryByTestId("navigation-sidebar")).toBeNull();
  });

  it("sends updated exclude globs from the Analysis popover and reloads session when revision advances", async () => {
    const first = makeFixtureSession();
    const second = makeFixtureSession();
    second.revision = 1;
    second.exclude_globs = ["*.snap"];
    const api = makeMockApi(first);
    vi.mocked(api.getSession).mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    vi.mocked(api.rerunAnalysis).mockResolvedValue({
      status: "running",
      strategy: "digest-ai",
      provider: "mock",
      plan: null,
      revision: 1,
    });

    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");

    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const drawer = await screen.findByTestId("settings-drawer");
    fireEvent.change(within(drawer).getByLabelText("Exclude files or globs"), {
      target: { value: "*.snap, docs/**" },
    });
    fireEvent.click(within(drawer).getByRole("button", { name: /Re-run/i }));

    await waitFor(() =>
      expect(api.rerunAnalysis).toHaveBeenCalledWith(
        expect.objectContaining({
          strategy: "digest-ai",
          exclude_globs: ["*.snap", "docs/**"],
        })
      )
    );
    await waitFor(() => expect(api.getSession).toHaveBeenCalledTimes(2));
  });

  it("picks discovered model and category preset in Cockpit Analysis popover", async () => {
    const session = makeFixtureSession();
    const api = makeMockApi(session);
    api.getProviderModels = vi.fn(async (provider) => ({
      provider,
      available: true,
      supports_live_list: true,
      models: [{ id: "cockpit-model", label: "Cockpit Model" }],
      hint: "Loaded 1 model(s) live.",
      source: "agy models",
      error: null,
    }));
    vi.mocked(api.rerunAnalysis).mockResolvedValue({
      status: "running",
      strategy: "digest-ai",
      provider: "mock",
      plan: null,
      revision: 0,
    });

    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");

    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const drawer = await screen.findByTestId("settings-drawer");
    const modelSelect = await within(drawer).findByRole("combobox", { name: "Pick discovered model" });
    fireEvent.click(modelSelect);
    const modelOption = await screen.findByRole("option", { name: /cockpit-model/ });
    fireEvent.click(modelOption);
    fireEvent.click(within(drawer).getByRole("button", { name: "Exclude generated code (@generated)" }));
    fireEvent.click(within(drawer).getByRole("button", { name: /Re-run/i }));

    await waitFor(() =>
      expect(api.rerunAnalysis).toHaveBeenCalledWith(
        expect.objectContaining({
          strategy: "digest-ai",
          model: "cockpit-model",
          exclude_globs: ["@generated"],
        })
      )
    );
  });

  it("renders GitHub-Actions-style analysis workflow tree and live token usage", async () => {
    const baseSession = makeFixtureSession();
    const finalPlan = baseSession.plan!;
    let emitProgress: ((progress: import("./types/api").AnalysisProgress) => void) | null = null;
    const api = makeMockApi({ ...baseSession, plan: null, analysis_state: "running" });
    vi.mocked(api.streamAnalysis).mockImplementation((onProgress) => {
      emitProgress = onProgress;
      return () => {};
    });

    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");
    await waitFor(() => expect(emitProgress).not.toBeNull());

    act(() => {
      emitProgress!({ Stage: "Mapping 2 diff batch(es)" });
      emitProgress!({ BatchStarted: { index: 1, total: 2 } });
      emitProgress!({ BatchStarted: { index: 2, total: 2 } });
      emitProgress!({ Log: "[batch 1/2] Digesting src/auth.rs" });
      emitProgress!({ Usage: { input_tokens: 0, output_tokens: 0, prompt_bytes: 8192 } });
    });

    const trees = screen.getAllByTestId("analysis-workflow-tree");
    const bannerTree = trees[0];
    expect(bannerTree).toHaveTextContent("Prepare & index diff");
    expect(bannerTree).toHaveTextContent("Mapping 2 diff batch(es)");
    expect(bannerTree).toHaveTextContent("Batch 1/2");
    expect(bannerTree).toHaveTextContent("Batch 2/2");
    const graph = within(bannerTree).getByTestId("analysis-workflow-graph");
    expect(graph.querySelectorAll("svg path").length).toBeGreaterThanOrEqual(4);
    expect(screen.getAllByTestId("analysis-token-usage")[0]).toHaveTextContent("~2.0k est. in");

    // Clicking a node drills into its logs/details, and Back returns to the connected graph.
    fireEvent.click(within(graph).getByTestId("workflow-node-batch-1"));
    const detail = within(bannerTree).getByTestId("analysis-workflow-detail");
    expect(within(detail).getByTestId("analysis-workflow-detail-logs")).toHaveTextContent(
      "Digesting src/auth.rs"
    );
    fireEvent.click(within(detail).getByRole("button", { name: "Back to workflow graph" }));
    expect(within(bannerTree).getByTestId("analysis-workflow-graph")).toBeInTheDocument();

    act(() => {
      emitProgress!({ BatchDone: { index: 1, total: 2 } });
      emitProgress!({ Usage: { input_tokens: 1500, output_tokens: 320, prompt_bytes: 8192 } });
      emitProgress!("Synthesizing");
      emitProgress!("Verifying");
    });
    expect(screen.getAllByTestId("analysis-token-usage")[0]).toHaveTextContent("1.5k in");
    expect(screen.getAllByTestId("analysis-token-usage")[0]).toHaveTextContent("320 out");

    act(() => {
      emitProgress!({
        Complete: {
          plan: finalPlan,
          report: {
            dropped_phantom_hunks: 0,
            deduped_hunks: 0,
            rescued_unassigned_hunks: 0,
            dropped_invalid_edges: 0,
            merged_overflow_chapters: 0,
          },
          metrics: {
            strategy: "digest-ai",
            provider: "agy",
            wall_ms: 1400,
            ast_ms: 0,
            map_ms: 600,
            reduce_ms: 800,
            total_input_tokens: 2400,
            total_output_tokens: 610,
            prompt_bytes: 12000,
            repair_retries: 0,
            rescued_hunks: 0,
          },
        },
      });
    });

    await waitFor(() => expect(screen.getByTestId("chapter-nav-ch-1")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(screen.getByTestId("analysis-token-usage")).toHaveTextContent("2.4k in");
    expect(screen.getByTestId("analysis-token-usage")).toHaveTextContent("610 out");
    fireEvent.click(within(screen.getByTestId("settings-drawer")).getByRole("button", { name: "Close settings" }));
  });

  it("switches System Map between Story flow, Architecture graph (+focus), Swimlanes, and Dependency table", async () => {
    const api = makeMockApi(makeFixtureSession());
    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");

    const mapPanel = screen.getByTestId("system-map-panel");
    expect(mapPanel).toHaveAttribute("data-view", "story");
    expect(screen.getByTestId("system-map-story")).toBeInTheDocument();

    // Swimlanes view
    fireEvent.click(screen.getByRole("button", { name: "Swimlanes view" }));
    expect(mapPanel).toHaveAttribute("data-view", "lanes");
    expect(screen.getByTestId("system-map-lanes")).toBeInTheDocument();

    // Dependency table view: clicking ch-2 row selects chapter 2
    fireEvent.click(screen.getByRole("button", { name: "Dependency table view" }));
    expect(mapPanel).toHaveAttribute("data-view", "table");
    const table = screen.getByTestId("system-map-table");
    fireEvent.click(within(table).getByText("Route Mounting"));
    expect(screen.getByTestId("active-chapter-title")).toHaveTextContent("Route Mounting");

    // Architecture graph view shows Focus selected chapter toggle
    fireEvent.click(screen.getByRole("button", { name: "Architecture graph view" }));
    expect(mapPanel).toHaveAttribute("data-view", "graph");
    const focusBtn = screen.getByRole("button", { name: "Focus selected chapter" });
    expect(focusBtn).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(focusBtn);
    expect(focusBtn).toHaveAttribute("aria-pressed", "true");
  });

  it("hides active reviewed files when Hide reviewed is active and collapses file on review toggle", async () => {
    const fixture = makeFixtureSession();
    // Mark all hunks unreviewed initially so we can mark the active file reviewed.
    fixture.reviewed_hashes = [];
    // 1. Keep auth.rs (h1, h2) and routes.rs (h3) in ch-1 so reviewing one hunk leaves auth.rs open,
    // then clicking Reviewed on auth.rs collapses it and scrolls routes.rs to top.
    fixture.plan!.chapters[0].hunk_ids = ["h1", "h2", "h3"];
    const scrolledNodes: Array<{ key: string | undefined; block: unknown }> = [];
    const origScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (arg) {
      if (this.dataset?.fileKey) {
        scrolledNodes.push({
          key: this.dataset.fileKey,
          block: typeof arg === "object" && arg ? arg.block : arg,
        });
      }
    };

    try {
      const api2 = makeMockApi(fixture);
      render(<App api={api2} />);
      await screen.findByTestId("coverage-counter");

      // Approve h1 from the floating bottom-right ChangeNavigatorBar (and auto-advance to h2).
      const nav = screen.getByTestId("change-navigator");
      expect(nav).toHaveTextContent("1/3");
      fireEvent.click(within(nav).getByRole("button", { name: "Approve change" }));
      await waitFor(() => expect(api2.setHunkStatus).toHaveBeenCalledWith("ch-hash-1", true));
      await waitFor(() =>
        expect(document.querySelector('[data-hunk-id="h1"]')).toHaveAttribute("data-reviewed", "true")
      );
      expect(nav).toHaveTextContent("2/3");

      // Click Reviewed on the first file header (routes.rs is second): collapses auth.rs and scrolls routes.rs to start.
      const fileReviewBtns = screen.getAllByTitle("Mark file reviewed (r)");
      fireEvent.click(fileReviewBtns[0]);
      await waitFor(() => expect(api2.setHunkStatus).toHaveBeenCalled());
      const collapseBtn = screen.getByRole("button", { name: /Expand auth\.rs|Collapse auth\.rs/ });
      expect(collapseBtn).toHaveAttribute("aria-expanded", "false");
      await waitFor(() => {
        expect(scrolledNodes).toContainEqual({ key: "backend:src/routes.rs", block: "start" });
      });

      // 2. Enabling Hide reviewed hides that reviewed file even though it was just reviewed.
      fireEvent.click(screen.getByRole("button", { name: "Settings" }));
      const drawer = screen.getByTestId("settings-drawer");
      fireEvent.click(within(drawer).getByRole("button", { name: "Hide reviewed" }));
      fireEvent.click(within(drawer).getByRole("button", { name: "Close settings" }));
      await waitFor(() => {
        expect(document.querySelector('[data-hunk-id="h1"]')).toBeNull();
      });
    } finally {
      HTMLElement.prototype.scrollIntoView = origScrollIntoView;
    }
  });

  it("supports file sort toggle, runtime model override in Explain, preserving mode outputs, and file summaries", async () => {
    const fixture = makeFixtureSession();
    // Put two distinct files in ch-1 (routes.rs before auth.rs) so Review order vs A-Z sort toggle appears.
    fixture.plan!.chapters[0].hunk_ids = ["h3", "h1"];
    const baseApi = makeMockApi(fixture);
    const explainSelectionStream = vi.fn(async (req, opts) => {
      opts?.onProgress?.("Streaming model step");
      return {
        format: req.mode,
        markdown: `Markdown for ${req.mode} (${req.model ?? "default"})`,
        mermaid: req.mode === "diagram" ? "flowchart LR\n  A --> B" : null,
        sanitized_html: null,
        cached: false,
      };
    });
    const summarizeFileStream = vi.fn(async (_req, opts) => {
      opts?.onProgress?.("Summarizing auth.rs…");
      opts?.onDelta?.("**Auth module** — ");
      opts?.onDelta?.("verifies bearer tokens.");
      return {
        summary: "**Auth module** — verifies bearer tokens before route handlers execute.",
        cached: false,
        usage: { input_tokens: 320, output_tokens: 48, prompt_bytes: 200 },
      };
    });
    const askChatStreamWithSession = vi.fn(async (req, opts) => {
      opts?.onProgress?.("Thinking…");
      opts?.onDelta?.("**Token** verification ");
      opts?.onDelta?.("checks expiry.");
      return {
        reply: "**Token** verification checks expiry.",
        usage: { input_tokens: 800, output_tokens: 120, prompt_bytes: 400 },
        provider: req.provider ?? "mock",
        model: req.model ?? "default",
        session_id: "agy-sess-1",
      };
    });
    const closeAskChatSession = vi.fn().mockResolvedValue(undefined);
    const api = {
      ...baseApi,
      explainSelectionStream,
      askChatStream: askChatStreamWithSession,
      summarizeFileStream,
      closeAskChatSession,
    };

    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");

    // File sort toggle switches between Review order and A-Z (auth.rs before routes.rs).
    expect(screen.getByRole("button", { name: "Review order" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "A–Z" }));
    expect(screen.getByRole("button", { name: "A–Z" })).toHaveAttribute("aria-pressed", "true");

    // Change global runtime model in Settings drawer BEFORE summarizing -> summarizeFileStream receives it!
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const settingsDrawer = screen.getByTestId("settings-drawer");
    const globalModelInput = within(settingsDrawer).getByLabelText("AI model") as HTMLInputElement;
    expect(globalModelInput).toBeInTheDocument();
    fireEvent.change(globalModelInput, { target: { value: "haiku-fast" } });
    fireEvent.click(within(settingsDrawer).getByRole("button", { name: "Close settings" }));

    // Icon-only Summarize button opens FileSummaryDrawer (zero inline banner in diff list), streams Markdown & shows tokens.
    const sumBtn = screen.getByRole("button", { name: "Summarize auth.rs" });
    expect(sumBtn).toHaveTextContent("");
    fireEvent.click(sumBtn);
    const summaryDrawer = await screen.findByTestId("file-summary-drawer");
    expect(within(summaryDrawer).getByText("Auth module")).toBeInTheDocument();
    expect(within(summaryDrawer).getByTestId("file-summary-token-usage")).toHaveTextContent("320 in");
    expect(summarizeFileStream).toHaveBeenCalledWith(
      expect.objectContaining({ repo_id: "backend", file_path: "src/auth.rs", model: "haiku-fast" }),
      expect.any(Object)
    );
    expect(document.querySelector('[data-testid="file-summary-backend:src/auth.rs"]')).toBeNull();

    // Open Explain drawer via file header's Explain button (closes summary drawer cleanly).
    fireEvent.click(screen.getAllByRole("button", { name: "Explain" })[0]);
    expect(screen.queryByTestId("file-summary-drawer")).toBeNull();
    const drawer = screen.getByTestId("explain-drawer");

    // Redundant model selector is absent from ExplainDrawer (global header selector controls it).
    expect(within(drawer).queryByLabelText("Explain provider")).toBeNull();
    expect(within(drawer).queryByLabelText("Model")).toBeNull();

    fireEvent.click(within(drawer).getByRole("button", { name: "Generate explanation" }));
    await within(drawer).findByText(/Markdown for auto \(haiku-fast\)/);
    expect(explainSelectionStream).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "auto", model: "haiku-fast" }),
      expect.any(Object)
    );

    // Switch to Worked Example and generate, then switch back to Auto -> old Auto output preserved!
    fireEvent.click(within(drawer).getByRole("button", { name: "Worked Example" }));
    fireEvent.click(within(drawer).getByRole("button", { name: "Generate explanation" }));
    await within(drawer).findByText(/Markdown for example \(haiku-fast\)/);

    fireEvent.click(within(drawer).getByRole("button", { name: "Auto" }));
    expect(within(drawer).getByText(/Markdown for auto \(haiku-fast\)/)).toBeInTheDocument();

    // Switch to Ask chat mode -> send message -> streams Markdown, caches session_id & shows total tokens.
    fireEvent.click(within(drawer).getByRole("button", { name: "Ask" }));
    fireEvent.change(within(drawer).getByLabelText("Chat message"), {
      target: { value: "What does verify do?" },
    });
    fireEvent.click(within(drawer).getByRole("button", { name: "Send" }));
    await within(drawer).findByText(/checks expiry\./);
    expect(within(drawer).getByTestId("ask-session-active")).toBeInTheDocument();
    expect(within(drawer).getByTestId("ask-total-token-usage")).toHaveTextContent("800 in");
    expect(within(drawer).getByTestId("ask-total-token-usage")).toHaveTextContent("120 out");
    expect(askChatStreamWithSession).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "haiku-fast",
        messages: [{ role: "user", content: "What does verify do?" }],
      }),
      expect.any(Object)
    );

    // Second turn reuses returned session_id.
    fireEvent.change(within(drawer).getByLabelText("Chat message"), {
      target: { value: "And what about expiry?" },
    });
    fireEvent.click(within(drawer).getByRole("button", { name: "Send" }));
    await within(drawer).findByText("And what about expiry?");
    await waitFor(() => {
      expect(askChatStreamWithSession).toHaveBeenLastCalledWith(
        expect.objectContaining({
          session_id: "agy-sess-1",
          model: "haiku-fast",
        }),
        expect.any(Object)
      );
    });

    // Clear closes the backend warm session cleanly.
    fireEvent.click(within(drawer).getByRole("button", { name: "Clear" }));
    expect(closeAskChatSession).toHaveBeenCalledWith("agy-sess-1");

    // Close Explain drawer and cycle through Ribbon, Clean, and 3-way diff modes.
    fireEvent.click(within(drawer).getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByRole("button", { name: "ribbon" }));
    expect(screen.getAllByTestId("ribbon-diff").length).toBeGreaterThanOrEqual(1);
    fireEvent.click(screen.getByRole("button", { name: "clean" }));
    expect(screen.getAllByTestId("clean-diff").length).toBeGreaterThanOrEqual(1);
    fireEvent.click(screen.getByRole("button", { name: "3-way diff" }));
    expect(screen.getAllByTestId("three-way-diff").length).toBeGreaterThanOrEqual(1);
    await screen.findAllByText("Working edits on top");
  });

  it("supports SettingsDrawer minimap style switching, global minimap toggle, and Ribbon full-file toggle across modes", async () => {
    const api = makeMockApi(makeFixtureSession());
    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");

    // Default: minimap is enabled in Overview ruler mode.
    const minimaps = screen.getAllByTestId("file-minimap");
    expect(minimaps.length).toBeGreaterThanOrEqual(1);
    expect(minimaps[0]).toHaveAttribute("data-minimap-style", "ruler");

    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const drawer = await screen.findByTestId("settings-drawer");
    expect(within(drawer).getByLabelText("Show file minimap")).toBeChecked();

    // Switch minimap style to Code minimap -> applies immediately across rendered files.
    fireEvent.click(within(drawer).getByRole("button", { name: "Code minimap" }));
    expect(screen.getAllByTestId("file-minimap")[0]).toHaveAttribute("data-minimap-style", "code");

    // Switch to Ribbon diff mode -> minimap appears there too and Ribbon context toggle works.
    fireEvent.click(screen.getByRole("button", { name: "ribbon" }));
    expect(screen.getAllByTestId("ribbon-diff").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByTestId("file-minimap")[0]).toHaveAttribute("data-minimap-style", "code");

    fireEvent.click(within(drawer).getByLabelText("Show full file in Ribbon"));
    expect(screen.getAllByRole("button", { name: "Toggle full file in Ribbon" })[0]).toHaveAttribute(
      "aria-pressed",
      "true"
    );

    // Disable minimap globally -> disappears across all modes.
    fireEvent.click(within(drawer).getByLabelText("Show file minimap"));
    expect(screen.queryByTestId("file-minimap")).toBeNull();

    // Re-enable ruler defaults for clean preference hygiene.
    fireEvent.click(within(drawer).getByLabelText("Show file minimap"));
    fireEvent.click(within(drawer).getByRole("button", { name: "Overview ruler" }));
    fireEvent.click(within(drawer).getByLabelText("Show full file in Ribbon"));
    fireEvent.click(within(drawer).getByRole("button", { name: "Close settings" }));
  });

  it("renders Markdown preview for .md files via SettingsDrawer and per-file Preview toggle", async () => {
    const fixture = makeFixtureSession();
    fixture.ledger.files[0].rel_path = "docs/README.md";
    fixture.ledger.files[0].hunks[0].file_path = "docs/README.md";
    fixture.ledger.files[0].hunks[0].lines = ["+ # Design Overview", "+ Added **preview** toggle."];
    fixture.ledger.files[0].hunks[1].file_path = "docs/README.md";

    const baseApi = makeMockApi(fixture);
    const getFileContext = vi.fn().mockResolvedValue({
      repo_id: "backend",
      path: "docs/README.md",
      side: "head",
      start_line: 1,
      end_line: 2,
      is_binary: false,
      full_diff: false,
      total_lines: 2,
      lines: ["# Design Overview", "Added **preview** toggle."],
      diff_lines: [],
    });

    render(<App api={{ ...baseApi, getFileContext }} />);
    await screen.findByTestId("coverage-counter");

    // Initially shows source diff, with a per-file Preview toggle on README.md.
    expect(screen.queryByTestId("markdown-file-preview")).toBeNull();

    // Enable global Markdown preview in Settings Drawer.
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const drawer = await screen.findByTestId("settings-drawer");
    fireEvent.click(within(drawer).getByLabelText("Preview rendered Markdown"));
    fireEvent.click(within(drawer).getByRole("button", { name: "Close settings" }));

    const preview = await screen.findByTestId("markdown-file-preview");
    expect(await within(preview).findByRole("heading", { name: "Design Overview" })).toBeInTheDocument();
    expect(getFileContext).toHaveBeenCalledWith(
      expect.objectContaining({ repo_id: "backend", path: "docs/README.md", side: "head" })
    );

    // Per-file toggle switches back to source diff without changing global setting.
    fireEvent.click(screen.getByRole("button", { name: "Diff" }));
    expect(screen.queryByTestId("markdown-file-preview")).toBeNull();
    expect(document.querySelector('[data-hunk-id="h1"]')).not.toBeNull();

    // Restore global setting off for clean localStorage state across tests.
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    fireEvent.click(within(screen.getByTestId("settings-drawer")).getByLabelText("Preview rendered Markdown"));
  });

  it("supports Focused Review Mode with Start/Continue/Pause, tree jump, separated all/unreviewed nav, and auto-advance", async () => {
    const fixture = makeFixtureSession();
    // Add an already-reviewed file (src/init.rs) at start of ch-1 and start with 2 unreviewed files (auth.rs, routes.rs).
    fixture.ledger.files.unshift({
      repo_id: "backend",
      rel_path: "src/init.rs",
      old_path: null,
      status: "modified",
      role: "source",
      noise: "hand_written",
      is_sensitive: false,
      is_binary: false,
      added_lines: 1,
      removed_lines: 0,
      bulk_summary: null,
      hunks: [
        {
          id: "h0",
          content_hash: "ch-hash-0",
          repo_id: "backend",
          file_path: "src/init.rs",
          old_start: 1,
          old_count: 1,
          new_start: 1,
          new_count: 2,
          header: "@@ -1,1 +1,2 @@",
          context_hint: "fn init",
          added_lines: 1,
          removed_lines: 0,
          is_bulk_placeholder: false,
          lines: ["+ init();"],
        },
      ],
    });
    fixture.reviewed_hashes = ["ch-hash-0", "ch-hash-1"];
    fixture.plan!.chapters[0].hunk_ids = ["h0", "h1", "h2"];

    const api = makeMockApi(fixture);
    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");

    // Partial review -> header shows Continue Review (2 left).
    const focusToggle = screen.getByTestId("focus-review-toggle");
    expect(focusToggle).toHaveTextContent("Continue Review (2 left)");

    // Enter Focus Mode -> collects first unreviewed file (auth.rs) and collapses sidebar.
    fireEvent.click(focusToggle);
    expect(screen.getByTestId("focus-review-view")).toBeInTheDocument();
    expect(screen.queryByTestId("navigation-sidebar")).toBeNull();
    expect(screen.getAllByTestId("chapter-scroller")[0].querySelectorAll("[data-file-key]")).toHaveLength(1);
    expect(screen.getByTestId("focus-header-bar")).toHaveTextContent("2 unreviewed left");

    // All-files Prev goes to reviewed init.rs; Unreviewed Prev is disabled since init.rs is reviewed!
    expect(screen.getByTestId("focus-prev-unreviewed")).toBeDisabled();
    expect(screen.getByTestId("focus-prev-any")).toHaveAttribute("aria-label", "Previous file");
    expect(screen.getByTestId("focus-next-any")).toHaveAttribute("aria-label", "Next chapter");
    expect(screen.getByTestId("focus-next-unreviewed")).toHaveAttribute(
      "aria-label",
      "Next unreviewed chapter"
    );

    fireEvent.click(screen.getByTestId("focus-prev-any"));
    expect(document.querySelector('[data-file-key="backend:src/init.rs"]')).not.toBeNull();

    // Unreviewed Next jumps straight from init.rs back to auth.rs (or Next chapter unreviewed to routes.rs).
    fireEvent.click(screen.getByTestId("focus-next-unreviewed"));
    expect(document.querySelector('[data-file-key="backend:src/auth.rs"]')).not.toBeNull();

    // Open Files tree in Focus Mode and jump directly to routes.rs in ch-2.
    fireEvent.click(screen.getByRole("button", { name: "Toggle file tree" }));
    const sidebar = screen.getByTestId("navigation-sidebar");
    fireEvent.click(within(sidebar).getByTestId("chapter-nav-ch-2"));
    expect(document.querySelector('[data-file-key="backend:src/routes.rs"]')).not.toBeNull();

    // Jump back to auth.rs via Prev unreviewed ch. and approve its last remaining hunk (h2) via ChangeNavigatorBar -> auto-advances to routes.rs!
    fireEvent.click(screen.getByTestId("focus-prev-unreviewed"));
    expect(document.querySelector('[data-file-key="backend:src/auth.rs"]')).not.toBeNull();
    const changeNav = screen.getByTestId("change-navigator");
    expect(within(changeNav).getByText("2/2")).toHaveAttribute(
      "title",
      expect.stringContaining("src/auth.rs")
    );
    fireEvent.click(within(changeNav).getByRole("button", { name: "Approve change" }));
    await waitFor(() => expect(api.setHunkStatus).toHaveBeenCalledWith("ch-hash-2", true));
    await waitFor(() =>
      expect(document.querySelector('[data-file-key="backend:src/routes.rs"]')).not.toBeNull()
    );

    // Pause Review exits Focus Mode, restores sidebar, and shows Continue Review (1 left).
    fireEvent.click(screen.getByRole("button", { name: "Pause focused review" }));
    expect(screen.queryByTestId("focus-review-view")).toBeNull();
    expect(screen.getByTestId("navigation-sidebar")).toBeInTheDocument();
    expect(screen.getByTestId("focus-review-toggle")).toHaveTextContent("Continue Review (1 left)");

    // Resume Focus Mode -> opens remaining unreviewed file (routes.rs); Approve file & Next completes review!
    fireEvent.click(screen.getByTestId("focus-review-toggle"));
    expect(document.querySelector('[data-file-key="backend:src/routes.rs"]')).not.toBeNull();
    fireEvent.click(screen.getByTestId("focus-approve-file"));
    await waitFor(() => expect(api.setHunkStatus).toHaveBeenCalledWith("ch-hash-3", true));
    expect(await screen.findByTestId("focus-complete-card")).toBeInTheDocument();
  });

  it("supports ignore-whitespace refresh toggle and displays working-tree change banner", async () => {
    const base = makeFixtureSession();
    const watchReview = vi.fn().mockResolvedValue({ revision: base.revision, changed: true });
    const api = { ...makeMockApi(base), watchReview };

    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");

    // Toggle Ignore Whitespace inside SettingsDrawer -> calls refreshReview({ ignore_whitespace: true })
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const drawer = await screen.findByTestId("settings-drawer");
    fireEvent.click(within(drawer).getByLabelText("Hide whitespace changes"));
    await waitFor(() =>
      expect(api.refreshReview).toHaveBeenCalledWith({ ignore_whitespace: true })
    );
    fireEvent.click(within(drawer).getByRole("button", { name: "Close settings" }));

    // Simulate window focus triggering watchReview -> changed banner appears and clears on Refresh diff click
    fireEvent(window, new Event("focus"));
    const banner = await screen.findByTestId("working-tree-changed-banner");
    expect(banner).toHaveTextContent("Working tree changed on disk");

    fireEvent.click(within(banner).getByRole("button", { name: "Refresh diff" }));
    await waitFor(() => expect(api.refreshReview).toHaveBeenCalledWith());
    await waitFor(() =>
      expect(screen.queryByTestId("working-tree-changed-banner")).toBeNull()
    );
  });

  it("renders Copy login command, Retry, and Switch provider on CLI auth error", async () => {
    const authMessage =
      "agy requires authentication. Run `agy` in your terminal to sign in, then retry.";
    const base = makeFixtureSession();
    let emitProgress: ((progress: import("./types/api").AnalysisProgress) => void) | null = null;
    const api = makeMockApi({ ...base, plan: null, analysis_state: "running" });
    vi.mocked(api.streamAnalysis).mockImplementation((onProgress) => {
      emitProgress = onProgress;
      return vi.fn();
    });

    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");
    await waitFor(() => expect(emitProgress).not.toBeNull());

    act(() => {
      emitProgress!({ Failed: authMessage });
    });

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(authMessage);
    expect(within(alert).getByRole("button", { name: "Copy `agy`" })).toBeInTheDocument();
    expect(within(alert).getByRole("button", { name: /Retry/i })).toBeInTheDocument();

    fireEvent.click(within(alert).getByRole("button", { name: "Switch provider" }));
    expect(await screen.findByTestId("settings-drawer")).toBeInTheDocument();
  });

  it("shows refresh delta summary after Refresh diff and Verify fixes CTA when unresolved notes exist", async () => {
    const initial = makeFixtureSession();
    const refreshed = structuredClone(initial);
    refreshed.revision = initial.revision + 1;
    refreshed.ledger.files[0].hunks[0] = {
      ...refreshed.ledger.files[0].hunks[0],
      content_hash: "ch-after-fix",
      lines: [" fn verify(tok: &str) -> bool {", "+    !tok.is_empty()", " }"],
    };
    const watchReview = vi.fn().mockResolvedValue({ revision: initial.revision, changed: true });
    const api = { ...makeMockApi(initial), watchReview };
    vi.mocked(api.getSession)
      .mockResolvedValueOnce(initial)
      .mockResolvedValue(refreshed);
    vi.mocked(api.previewVerificationVersion).mockResolvedValue({
      preview: {
        repos: [],
        send: { files: 1, hunks: 1, lines: 1, approx_tokens: 10 },
        commit_subjects: 0,
        spec_names: [],
        pr_specs: 0,
        fingerprint: "fp-verify-1",
      },
      title: "Verification",
      strategy: "none",
    } as never);
    vi.mocked(api.startVerificationVersion).mockResolvedValue({ review_id: "rv-next-2" });
    const onNavigateReview = vi.fn();

    render(<App api={api} onNavigateReview={onNavigateReview} />);
    await screen.findByTestId("coverage-counter");
    fireEvent(window, new Event("focus"));

    const banner = await screen.findByTestId("working-tree-changed-banner");
    expect(within(banner).getByRole("button", { name: /Verify fixes/i })).toBeInTheDocument();

    fireEvent.click(within(banner).getByRole("button", { name: "Refresh diff" }));
    const deltaBanner = await screen.findByTestId("refresh-delta-banner");
    expect(deltaBanner).toHaveTextContent(/1 modified/i);
    fireEvent.click(within(deltaBanner).getByRole("button", { name: /Dismiss/i }));
    await waitFor(() => expect(screen.queryByTestId("refresh-delta-banner")).toBeNull());

    // Trigger changed banner again with refreshed revision and start verification directly
    watchReview.mockResolvedValue({ revision: refreshed.revision, changed: true });
    fireEvent(window, new Event("focus"));
    const banner2 = await screen.findByTestId("working-tree-changed-banner");
    fireEvent.click(within(banner2).getByRole("button", { name: /Verify fixes/i }));
    await waitFor(() => {
      expect(api.startVerificationVersion).toHaveBeenCalledWith("fp-verify-1");
      expect(onNavigateReview).toHaveBeenCalledWith("rv-next-2");
    });
  });

  it("auto-syncs AI Dock target when switching files in Focus Mode and honors Pin", async () => {
    const base = makeFixtureSession();
    const api = makeMockApi(base);
    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");

    // Open AI Dock (Summary tab defaults to first file: auth.rs)
    fireEvent.click(screen.getByRole("button", { name: "Toggle AI dock" }));
    const dockHeader = await screen.findByRole("button", { name: "Pin AI dock" });
    expect(dockHeader).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "auth.rs" })).toBeInTheDocument();

    // Enter Focus Mode and step to next file (routes.rs)
    fireEvent.click(screen.getByTestId("focus-review-toggle"));
    await screen.findByTestId("focus-review-view");
    fireEvent.click(screen.getByTestId("focus-next-any"));
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "routes.rs" })).toBeInTheDocument();
    });

    // Pin dock to routes.rs and navigate back -> stays on routes.rs
    fireEvent.click(screen.getByRole("button", { name: "Pin AI dock" }));
    expect(await screen.findByText("Pinned")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("focus-prev-any"));
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "routes.rs" })).toBeInTheDocument();
    });

    // Unpin resumes syncing to current file (auth.rs)
    fireEvent.click(screen.getByRole("button", { name: "Unpin AI dock" }));
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "auth.rs" })).toBeInTheDocument();
    });
  });

  it("transitions Hybrid Usages smoothly across inline, right AI dock, and bottom drawer", async () => {
    const base = makeFixtureSession();
    const getCallSites = vi.fn().mockResolvedValue({
      symbol: "verify",
      total_callers: 2,
      outside_diff_count: 1,
      truncated: false,
      callers: [
        { rel_path: "src/auth.rs", line: 12, in_diff: true, snippet: "verify(tok)" },
        { rel_path: "src/routes.rs", line: 44, in_diff: false, snippet: "verify(req)" },
      ],
    });
    const api = { ...makeMockApi(base), getCallSites };

    render(<App api={api} />);
    await screen.findByTestId("coverage-counter");

    // Open Usages inline from first hunk
    fireEvent.click(screen.getAllByRole("button", { name: "Usages" })[0]);
    const inlinePanel = await screen.findByTestId("blast-radius-panel");
    expect(inlinePanel).toBeInTheDocument();

    // Pop out to right AI dock tab
    fireEvent.click(within(inlinePanel).getByRole("button", { name: "Dock usages right" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Usages", pressed: true })).toBeInTheDocument();
    });

    // Switch to bottom drawer
    fireEvent.click(screen.getByRole("button", { name: "Dock usages bottom" }));
    expect(await screen.findByTestId("bottom-usages-drawer")).toBeInTheDocument();

    // Snap back inline
    fireEvent.click(within(screen.getByTestId("bottom-usages-drawer")).getByRole("button", { name: "Inline" }));
    await waitFor(() => expect(screen.queryByTestId("bottom-usages-drawer")).toBeNull());
    expect(screen.getByTestId("blast-radius-panel")).toBeInTheDocument();
  });
});
