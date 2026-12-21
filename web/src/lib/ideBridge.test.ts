import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "./api";
import { createStartApi } from "./startApi";
import {
  ideRequestJson,
  invokeIdeCodeAction,
  isIdeHost,
  notifyIdeReviewNotes,
  notifyIdeReviewProgress,
  onIdeContextItem,
  onIdeContextFork,
  openInIdeDiff,
  openInIdeEditor,
  onIdeFocusNote,
  resetIdeBridgeForTests,
  subscribeIdeNavigate,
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
});
