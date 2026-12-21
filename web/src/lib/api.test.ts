import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHunkweaveApi, reviewIdFromPath } from "./api";

describe("reviewIdFromPath", () => {
  it("reads the id from /r/<id> only", () => {
    expect(reviewIdFromPath("/r/rv-abc123")).toBe("rv-abc123");
    expect(reviewIdFromPath("/r/rv-abc123/")).toBe("rv-abc123");
    for (const path of ["/", "/r/", "/r/a/b", "/assets/x.js", "/r/%E0"]) {
      expect(reviewIdFromPath(path)).toBeNull();
    }
  });
});

describe("createHunkweaveApi", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn().mockImplementation(
      async () => new Response(JSON.stringify({ revision: 1 }), { status: 200 })
    );
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const call = (idx: number) => {
    const [url, init] = fetchMock.mock.calls[idx] as [string, RequestInit | undefined];
    return { url, method: init?.method ?? "GET" };
  };

  it("every call is prefixed with the review", async () => {
    const api = createHunkweaveApi("rv-1");
    await api.getSession();
    await api.setHunkStatus("h", true);
    await api.refreshReview();
    await api.previewVerificationVersion();
    await api.startVerificationVersion("fingerprint");
    await api.getRevision();

    expect(call(0)).toEqual({ url: "/api/r/rv-1/session", method: "GET" });
    expect(call(1)).toEqual({ url: "/api/r/rv-1/hunks/h/status", method: "PUT" });
    expect(call(2)).toEqual({ url: "/api/r/rv-1/refresh", method: "POST" });
    expect(call(3)).toEqual({ url: "/api/r/rv-1/verify-version/preview", method: "POST" });
    expect(call(4)).toEqual({ url: "/api/r/rv-1/verify-version", method: "POST" });
    const [, startInit] = fetchMock.mock.calls[4] as [string, RequestInit];
    expect(JSON.parse(startInit.body as string)).toEqual({ fingerprint: "fingerprint" });
    expect(call(5)).toEqual({ url: "/api/r/rv-1/revision", method: "GET" });
  });

  it("the review id is URL-encoded in the prefix", async () => {
    await createHunkweaveApi("a b/c").getSession();
    expect(call(0).url).toBe("/api/r/a%20b%2Fc/session");
  });
});
