import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "./api";
import {
  ideRequestJson,
  isIdeHost,
  notifyIdeReviewProgress,
  openInIdeDiff,
  openInIdeEditor,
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
    expect(openInIdeDiff("/repo", "src/main.rs")).toBe(false);
  });

  it("supports JetBrains JCEF bridge when __HUNKWEAVE_JETBRAINS_POST__ is injected", async () => {
    const jbPosted: string[] = [];
    window.__HUNKWEAVE_JETBRAINS_POST__ = (json) => jbPosted.push(json);

    expect(isIdeHost()).toBe(true);
    expect(openInIdeEditor("/repo", "src/main.rs", 12)).toBe(true);
    expect(JSON.parse(jbPosted[0])).toEqual({
      type: "open-file",
      repoRoot: "/repo",
      relPath: "src/main.rs",
      line: 12,
    });
  });

  it("proxies JSON requests, error responses, editor actions, and navigate events", async () => {
    window.acquireVsCodeApi = () => ({
      postMessage: (msg) => posted.push(msg),
    });

    expect(isIdeHost()).toBe(true);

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

    notifyIdeReviewProgress(3, 8, "rev-1");
    expect(posted.shift()).toEqual({
      type: "review-progress",
      reviewed: 3,
      total: 8,
      reviewId: "rev-1",
    });

    const onNavigate = vi.fn();
    const unsub = subscribeIdeNavigate(onNavigate);
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "navigate", path: "/r/rev-2" },
      })
    );
    expect(onNavigate).toHaveBeenCalledWith("/r/rev-2");
    unsub();
  });
});
