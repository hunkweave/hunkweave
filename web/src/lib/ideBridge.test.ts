import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "./api";
import { createStartApi } from "./startApi";
import {
  ideIntelRequest,
  ideReadClipboard,
  ideRequestJson,
  ideWriteClipboard,
  invokeIdeCodeAction,
  isIdeHost,
  notifyIdeReviewNotes,
  notifyIdeReviewProgress,
  notifyIdeRouteChanged,
  onIdeContextItem,
  onIdeContextFork,
  onIdeDiagnosticsChanged,
  onNativeCaretChanged,
  onNativeEditorAction,
  onNativeWalkthroughStep,
  openAbsPathInIdeEditor,
  openIdeRoute,
  openInIdeDiff,
  openInIdeEditor,
  openNativeDiffFile,
  onIdeFocusNote,
  queryIdeCapabilities,
  queryIdeHover,
  resetIdeBridgeForTests,
  setIdeDiffSurface,
  subscribeIdeNavigate,
  syncNativeDiffWalkthrough,
} from "./ideBridge";

describe("ideBridge", () => {
  const posted: unknown[] = [];

  beforeEach(() => {
    posted.length = 0;
    resetIdeBridgeForTests();
  });

  afterEach(() => {
    delete window.acquireVsCodeApi;
    delete window.__HUNKWEAVE_JETBRAINS_POST__;
    delete window.__HUNKWEAVE_INITIAL_PATH__;
    resetIdeBridgeForTests();
  });

  it("reports non-IDE mode when acquireVsCodeApi is absent", () => {
    expect(isIdeHost()).toBe(false);
    expect(openInIdeEditor("/repo", "src/main.rs", 10)).toBe(false);
    expect(invokeIdeCodeAction("/repo", "src/main.rs", 10, "hover")).toBe(false);
    expect(openInIdeDiff("/repo", "src/main.rs")).toBe(false);
  });

  it("supports JetBrains JCEF bridge when __HUNKWEAVE_JETBRAINS_POST__ is injected", async () => {
    const jbPosted: string[] = [];
    window.__HUNKWEAVE_JETBRAINS_POST__ = (json) => jbPosted.push(json);

    expect(isIdeHost()).toBe(true);
    expect(JSON.parse(jbPosted[0])).toEqual({ type: "webview-ready" });
    expect(openInIdeEditor("/repo", "src/main.rs", 12)).toBe(true);
    expect(JSON.parse(jbPosted[1])).toEqual({
      type: "open-file",
      repoRoot: "/repo",
      relPath: "src/main.rs",
      line: 12,
    });
  });

  it("round-trips saved context drafts through the JetBrains API bridge", async () => {
    const jbPosted: Array<Record<string, unknown>> = [];
    window.__HUNKWEAVE_JETBRAINS_POST__ = (json) => jbPosted.push(JSON.parse(json) as Record<string, unknown>);
    const api = createStartApi();
    const item = { name: "src/lib.rs:3-4", content: "fn current() {}" };

    const load = api.getContextDraft();
    const loadRequest = jbPosted[1];
    expect(loadRequest).toMatchObject({
      type: "api-request",
      method: "GET",
      url: "/api/start/draft",
    });
    window.dispatchEvent(new MessageEvent("message", {
      data: {
        type: "api-response",
        id: loadRequest.id,
        ok: true,
        status: 200,
        bodyText: JSON.stringify({ context_items: [item] }),
      },
    }));
    await expect(load).resolves.toEqual([item]);

    const save = api.saveContextDraft([item]);
    const saveRequest = jbPosted[2];
    expect(saveRequest).toMatchObject({
      type: "api-request",
      method: "PUT",
      url: "/api/start/draft",
      body: JSON.stringify({ context_items: [item] }),
    });
    window.dispatchEvent(new MessageEvent("message", {
      data: {
        type: "api-response",
        id: saveRequest.id,
        ok: true,
        status: 200,
        bodyText: JSON.stringify({ context_items: [item] }),
      },
    }));
    await expect(save).resolves.toEqual([item]);
  });

  it("round-trips saved context drafts through the JetBrains API bridge", async () => {
    const jbPosted: Array<Record<string, unknown>> = [];
    window.__HUNKWEAVE_JETBRAINS_POST__ = (json) =>
      jbPosted.push(JSON.parse(json) as Record<string, unknown>);
    const api = createStartApi();
    const item = { name: "src/lib.rs:3-4", content: "fn current() {}" };

    const load = api.getContextDraft();
    const loadRequest = jbPosted[1];
    expect(loadRequest).toMatchObject({
      type: "api-request",
      method: "GET",
      url: "/api/start/draft",
    });
    window.dispatchEvent(new MessageEvent("message", {
      data: {
        type: "api-response",
        id: loadRequest.id,
        ok: true,
        status: 200,
        bodyText: JSON.stringify({ context_items: [item] }),
      },
    }));
    await expect(load).resolves.toEqual([item]);

    const save = api.saveContextDraft([item]);
    const saveRequest = jbPosted[2];
    expect(saveRequest).toMatchObject({
      type: "api-request",
      method: "PUT",
      url: "/api/start/draft",
      body: JSON.stringify({ context_items: [item] }),
    });
    window.dispatchEvent(new MessageEvent("message", {
      data: {
        type: "api-response",
        id: saveRequest.id,
        ok: true,
        status: 200,
        bodyText: JSON.stringify({ context_items: [item] }),
      },
    }));
    await expect(save).resolves.toEqual([item]);
  });

  it("proxies JSON requests, error responses, editor actions, and navigate events", async () => {
    window.acquireVsCodeApi = () => ({
      postMessage: (msg) => posted.push(msg),
    });

    expect(isIdeHost()).toBe(true);
    expect(posted.shift()).toEqual({ type: "webview-ready" });

    const okPromise = ideRequestJson<{ revision: number }>("/api/r/rev-1/revision");
    const okReq = posted.shift() as { id: string; url: string; method: string };
    expect(okReq.method).toBe("GET");
    expect(okReq.url).toBe("/api/r/rev-1/revision");

    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          type: "api-response",
          id: okReq.id,
          ok: true,
          status: 200,
          bodyText: JSON.stringify({ revision: 7 }),
        },
      })
    );
    await expect(okPromise).resolves.toEqual({ revision: 7 });

    const errPromise = ideRequestJson("/api/start", {
      method: "POST",
      body: JSON.stringify({ repos: [] }),
    });
    const errReq = posted.shift() as { id: string; method: string };
    expect(errReq.method).toBe("POST");

    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          type: "api-response",
          id: errReq.id,
          ok: false,
          status: 400,
          bodyText: JSON.stringify({ error: "Select at least one repository" }),
        },
      })
    );
    await expect(errPromise).rejects.toBeInstanceOf(HttpError);

    expect(openInIdeEditor("/repo", "src/lib.rs", 42)).toBe(true);
    expect(posted.shift()).toEqual({
      type: "open-file",
      repoRoot: "/repo",
      relPath: "src/lib.rs",
      line: 42,
    });

    expect(openInIdeDiff("/repo", "src/lib.rs", "modified")).toBe(true);
    expect(posted.shift()).toEqual({
      type: "open-native-diff",
      repoRoot: "/repo",
      relPath: "src/lib.rs",
      status: "modified",
    });

    expect(invokeIdeCodeAction("/repo", "src/lib.rs", 42, "definition", "fn verify")).toBe(true);
    expect(posted.shift()).toEqual({
      type: "code-action",
      repoRoot: "/repo",
      relPath: "src/lib.rs",
      line: 42,
      action: "definition",
      symbolName: "fn verify",
    });

    notifyIdeReviewProgress(3, 8, "rev-1");
    expect(posted.shift()).toEqual({
      type: "review-progress",
      reviewed: 3,
      total: 8,
      reviewId: "rev-1",
    });
    notifyIdeReviewNotes("rev-1", [{
      noteId: "note-1",
      hunkId: "h-1",
      contentHash: "hash-1",
      repoRoot: "/repo",
      relPath: "src/lib.rs",
      lineStart: 42,
      lineEnd: 45,
      body: "Check this behavior",
      severity: "warning",
      changed: true,
    }]);
    expect(posted.shift()).toEqual({
      type: "review-notes",
      reviewId: "rev-1",
      markers: [{
        noteId: "note-1",
        hunkId: "h-1",
        contentHash: "hash-1",
        repoRoot: "/repo",
        relPath: "src/lib.rs",
        lineStart: 42,
        lineEnd: 45,
        body: "Check this behavior",
        severity: "warning",
        changed: true,
      }],
    });

    const onFocusNote = vi.fn();
    const unsubscribeFocusNote = onIdeFocusNote(onFocusNote);
    window.dispatchEvent(new MessageEvent("message", {
      data: {
        type: "focus-note",
        note: { reviewId: "rev-1", noteId: "note-1", hunkId: "h-1", contentHash: "hash-1" },
      },
    }));
    expect(onFocusNote).toHaveBeenCalledWith({
      reviewId: "rev-1",
      noteId: "note-1",
      hunkId: "h-1",
      contentHash: "hash-1",
    });
    unsubscribeFocusNote();

    const onNavigate = vi.fn();
    const unsub = subscribeIdeNavigate(onNavigate);
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "navigate", path: "/r/rev-2" },
      })
    );
    expect(onNavigate).toHaveBeenCalledWith("/r/rev-2");
    unsub();

    const onContextItem = vi.fn();
    const unsubscribeContext = onIdeContextItem(onContextItem);
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "add-context", item: { name: "src/lib.rs:1-2", content: "fn f() {}" } },
      })
    );
    expect(onContextItem).toHaveBeenCalledWith({ name: "src/lib.rs:1-2", content: "fn f() {}" });
    unsubscribeContext();

    const onContextFork = vi.fn();
    const unsubscribeContextFork = onIdeContextFork(onContextFork);
    window.dispatchEvent(new MessageEvent("message", {
      data: {
        type: "add-context-to-review",
        request: {
          reviewId: "rev-2",
          item: { name: "src/lib.rs:3-4", content: "fn selected() {}" },
        },
      },
    }));
    expect(onContextFork).toHaveBeenCalledWith({
      reviewId: "rev-2",
      item: { name: "src/lib.rs:3-4", content: "fn selected() {}" },
    });
    unsubscribeContextFork();
  });

  it("re-queues focus-note when active listener declines it for another review", () => {
    const posted: unknown[] = [];
    window.acquireVsCodeApi = () => ({ postMessage: (msg) => posted.push(msg) });

    const rv1Handler = vi.fn(() => false);
    const unsub1 = onIdeFocusNote(rv1Handler);

    window.dispatchEvent(new MessageEvent("message", {
      data: {
        type: "focus-note",
        note: { reviewId: "rev-2", noteId: "note-99", hunkId: "h-9", contentHash: null },
      },
    }));
    expect(rv1Handler).toHaveBeenCalledTimes(1);
    unsub1();

    const rv2Handler = vi.fn(() => true);
    const unsub2 = onIdeFocusNote(rv2Handler);
    expect(rv2Handler).toHaveBeenCalledWith({
      reviewId: "rev-2",
      noteId: "note-99",
      hunkId: "h-9",
      contentHash: null,
    });
    unsub2();
  });

  it("handles ide-intel-request correlation, non-IDE null fallback, abort, and error", async () => {
    await expect(queryIdeCapabilities()).resolves.toBeNull();
    expect(openAbsPathInIdeEditor("/lib/Foo.kt", 12, 4)).toBe(false);

    resetIdeBridgeForTests();
    const sent: Array<Record<string, unknown>> = [];
    window.acquireVsCodeApi = () => ({ postMessage: (msg) => sent.push(msg as Record<string, unknown>) });
    expect(isIdeHost()).toBe(true);
    sent.shift(); // webview-ready

    const capsPromise = queryIdeCapabilities();
    const capsReq = sent.shift()!;
    expect(capsReq).toMatchObject({ type: "ide-intel-request", method: "capabilities", params: {} });
    window.dispatchEvent(new MessageEvent("message", {
      data: {
        type: "ide-intel-response",
        id: capsReq.id,
        ok: true,
        payload: {
          ide: "jetbrains",
          hover: true,
          definition: true,
          folding: true,
          diagnostics: true,
          references: true,
          nativeDiffEmbed: false,
        },
      },
    }));
    await expect(capsPromise).resolves.toMatchObject({ ide: "jetbrains", hover: true });

    const errPromise = queryIdeHover("/repo", "src/main.rs", 10, 5);
    const errReq = sent.shift()!;
    expect(errReq).toMatchObject({
      type: "ide-intel-request",
      method: "hover",
      params: { repoRoot: "/repo", relPath: "src/main.rs", line: 10, column: 5 },
    });
    window.dispatchEvent(new MessageEvent("message", {
      data: {
        type: "ide-intel-response",
        id: errReq.id,
        ok: false,
        error: "outside repo",
      },
    }));
    await expect(errPromise).rejects.toThrow("outside repo");

    const controller = new AbortController();
    const abortPromise = ideIntelRequest("folding", { repoRoot: "/repo", relPath: "a.rs" }, {
      signal: controller.signal,
    });
    controller.abort();
    await expect(abortPromise).rejects.toMatchObject({ name: "AbortError" });

    expect(openInIdeEditor("/repo", "src/main.rs", 12, 8)).toBe(true);
    expect(sent.pop()).toEqual({
      type: "open-file",
      repoRoot: "/repo",
      relPath: "src/main.rs",
      line: 12,
      column: 8,
    });
    expect(openAbsPathInIdeEditor("/lib/Foo.kt", 7, 3)).toBe(true);
    expect(sent.pop()).toEqual({
      type: "open-abs-file",
      absPath: "/lib/Foo.kt",
      line: 7,
      column: 3,
    });
  });

  it("bridges native diff surface toggle, file sync, walkthrough badges, caret, and actions", () => {
    const sent: Array<Record<string, unknown>> = [];
    window.acquireVsCodeApi = () => ({ postMessage: (msg) => sent.push(msg as Record<string, unknown>) });
    expect(setIdeDiffSurface("native")).toBe(true);
    sent.shift(); // webview-ready
    expect(sent.pop()).toEqual({ type: "set-diff-surface", mode: "native" });

    expect(openNativeDiffFile("/repo", "src/a.kt", 19)).toBe(true);
    expect(sent.pop()).toEqual({
      type: "native-diff-open-file",
      repoRoot: "/repo",
      relPath: "src/a.kt",
      line: 19,
    });

    const stepPayload = {
      repoRoot: "/repo",
      relPath: "src/a.kt",
      activeStepId: "ws-1",
      steps: [{ id: "ws-1", index: 1, startLine: 5, endLine: 12, title: "Init" }],
    };
    expect(syncNativeDiffWalkthrough(stepPayload)).toBe(true);
    expect(sent.pop()).toEqual({ type: "native-diff-walkthrough", ...stepPayload });

    const onStep = vi.fn();
    const onCaret = vi.fn();
    const onAction = vi.fn();
    const u1 = onNativeWalkthroughStep(onStep);
    const u2 = onNativeCaretChanged(onCaret);
    const u3 = onNativeEditorAction(onAction);

    window.dispatchEvent(new MessageEvent("message", { data: { type: "native-walkthrough-step", stepId: "ws-2" } }));
    window.dispatchEvent(new MessageEvent("message", { data: { type: "native-caret-changed", repoRoot: "/repo", relPath: "src/a.kt", line: 22 } }));
    window.dispatchEvent(new MessageEvent("message", { data: { type: "native-editor-action", action: "explain", absPath: "/repo/src/a.kt", startLine: 4, endLine: 8, selectedText: "fun run() {}" } }));

    expect(onStep).toHaveBeenCalledWith("ws-2");
    expect(onCaret).toHaveBeenCalledWith({ repoRoot: "/repo", relPath: "src/a.kt", line: 22 });
    expect(onAction).toHaveBeenCalledWith({
      action: "explain",
      absPath: "/repo/src/a.kt",
      startLine: 4,
      endLine: 8,
      selectedText: "fun run() {}",
    });
    u1();
    u2();
    u3();
  });

  it("bridges clipboard write/read, open-route, and route-changed messages", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const setState = vi.fn();
    window.acquireVsCodeApi = () => ({
      postMessage: (msg) => sent.push(msg as Record<string, unknown>),
      setState,
    });

    expect(isIdeHost()).toBe(true);
    sent.shift(); // webview-ready

    const writePromise = ideWriteClipboard("copied text");
    const writeMsg = sent.shift()!;
    expect(writeMsg).toMatchObject({ type: "clipboard-write", text: "copied text" });
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "clipboard-response", id: writeMsg.id, ok: true },
      })
    );
    await expect(writePromise).resolves.toBe(true);

    const readPromise = ideReadClipboard();
    const readMsg = sent.shift()!;
    expect(readMsg).toMatchObject({ type: "clipboard-read" });
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "clipboard-response", id: readMsg.id, ok: true, text: "pasted text" },
      })
    );
    await expect(readPromise).resolves.toBe("pasted text");

    expect(openIdeRoute("/r/rev-9", "Auth Refactor")).toBe(true);
    expect(sent.shift()).toEqual({
      type: "open-route",
      path: "/r/rev-9",
      title: "Auth Refactor",
    });

    notifyIdeRouteChanged("/r/rev-9", "rev-9", "Auth Refactor");
    expect(setState).toHaveBeenCalledWith({ path: "/r/rev-9" });
    expect(sent.shift()).toEqual({
      type: "route-changed",
      path: "/r/rev-9",
      reviewId: "rev-9",
      title: "Auth Refactor",
    });

    const onDiag = vi.fn();
    const unsubDiag = onIdeDiagnosticsChanged(onDiag);
    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          type: "ide-diagnostics-changed",
          repoRoot: "/repo",
          relPath: "src/main.rs",
          indexing: false,
          diagnostics: [
            { line: 4, startCol: 1, endCol: 6, severity: "error", message: "boom" },
          ],
        },
      })
    );
    expect(onDiag).toHaveBeenCalledWith({
      repoRoot: "/repo",
      relPath: "src/main.rs",
      indexing: false,
      diagnostics: [{ line: 4, startCol: 1, endCol: 6, severity: "error", message: "boom" }],
    });
    unsubDiag();
  });
});
