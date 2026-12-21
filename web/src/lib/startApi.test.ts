import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "./api";
import { createStartApi } from "./startApi";
import type { StartRequest } from "../types/start";

describe("createStartApi", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn().mockImplementation(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const call = (idx: number) => {
    const [url, init] = fetchMock.mock.calls[idx] as [string, RequestInit | undefined];
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    return { url, method: init?.method ?? "GET", body };
  };

  it("calls the start routes with the right method and body", async () => {
    const api = createStartApi();
    const scope = { kind: "uncommitted", part: "all", untracked: true } as const;
    const req: StartRequest = {
      repos: [{ path: "/x", scope }],
      prs: [],
      group_id: null,
      fingerprint: null,
      spec_paths: [],
      intent: null,
      strategy: "none",
      provider: null,
      model: null,
    };

    await api.addRepo("/x");
    await api.forgetRepo("/x");
    await api.inspectRepo("/x");
    await api.previewRepo("/x", scope);
    await api.updateGroup("g", "G", ["/x"]);
    await api.deleteGroup("a b");
    await api.start(req);
    await api.listRecent();
    await api.closeReview("rv-1");
    await api.refreshReview("rv-1");
    await api.listRecent("repo name");
    await api.renameRecent("rv/1", "My review");
    await api.deleteRecent("rv/1");

    expect(call(0)).toEqual({ url: "/api/repos", method: "POST", body: { path: "/x" } });
    expect(call(1)).toEqual({ url: "/api/repos/forget", method: "POST", body: { path: "/x" } });
    expect(call(2)).toEqual({ url: "/api/repos/inspect", method: "POST", body: { path: "/x" } });
    expect(call(3)).toEqual({ url: "/api/repos/preview", method: "POST", body: { path: "/x", scope } });
    expect(call(4)).toEqual({ url: "/api/groups/g", method: "PUT", body: { name: "G", repo_paths: ["/x"] } });
    expect(call(5)).toEqual({ url: "/api/groups/a%20b", method: "DELETE", body: undefined });
    expect(call(6)).toEqual({ url: "/api/start", method: "POST", body: req });
    expect(call(7)).toEqual({ url: "/api/recent", method: "GET", body: undefined });
    expect(call(8)).toEqual({ url: "/api/r/rv-1", method: "DELETE", body: undefined });
    expect(call(9)).toEqual({ url: "/api/r/rv-1/refresh", method: "POST", body: undefined });
    expect(call(10)).toEqual({
      url: "/api/recent?q=repo%20name",
      method: "GET",
      body: undefined,
    });
    expect(call(11)).toEqual({
      url: "/api/recent/rv%2F1",
      method: "PATCH",
      body: { title: "My review" },
    });
    expect(call(12)).toEqual({
      url: "/api/recent/rv%2F1",
      method: "DELETE",
      body: undefined,
    });
  });

  it("loads and saves editor context drafts", async () => {
    const api = createStartApi();
    const items = [{ name: "src/lib.rs:1", content: "fn selected() {}" }];

    await api.getContextDraft();
    await api.saveContextDraft(items);

    expect(call(0)).toEqual({ url: "/api/start/draft", method: "GET", body: undefined });
    expect(call(1)).toEqual({
      url: "/api/start/draft",
      method: "PUT",
      body: { context_items: items },
    });
  });

  it("previews and starts a context fork from a review", async () => {
    const api = createStartApi();
    const items = [{ name: "src/lib.rs:1", content: "fn selected() {}" }];

    await api.previewContextFork("rv/1", items);
    await api.startContextFork("rv/1", items, "fingerprint");

    expect(call(0)).toEqual({
      url: "/api/r/rv%2F1/fork/preview",
      method: "POST",
      body: { context_items: items },
    });
    expect(call(1)).toEqual({
      url: "/api/r/rv%2F1/fork",
      method: "POST",
      body: { context_items: items, fingerprint: "fingerprint" },
    });
  });

  it("lookupPr posts the reference and the optional repository", async () => {
    const api = createStartApi();
    const url = "https://github.com/o/r/pull/7";
    await api.lookupPr("7", "/r");
    await api.lookupPr(url, null);
    expect(call(0)).toEqual({ url: "/api/prs/lookup", method: "POST", body: { pr: "7", repo_path: "/r" } });
    expect(call(1)).toEqual({ url: "/api/prs/lookup", method: "POST", body: { pr: url, repo_path: null } });
  });

  it("listOpenPrs posts the path", async () => {
    await createStartApi().listOpenPrs("/r");
    expect(call(0)).toEqual({ url: "/api/prs/open", method: "POST", body: { path: "/r" } });
  });

  it("surfaces the server's error message", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "not a git repository: /etc" }), { status: 400 })
    );
    await expect(createStartApi().addRepo("/etc")).rejects.toThrow("not a git repository: /etc");
  });

  it("keeps the HTTP status on a rejected start", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: "changed since preview" }), { status: 409 }));
    const err = await createStartApi()
      .start({ repos: [], prs: [], spec_paths: [], intent: null, strategy: "digest-ai", provider: "claude", model: null, group_id: null, fingerprint: "f" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({ message: "changed since preview", status: 409 });
  });
});
