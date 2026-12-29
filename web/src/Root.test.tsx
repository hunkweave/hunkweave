import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Root } from "./Root";
import { resetIdeBridgeForTests } from "./lib/ideBridge";

describe("Root", () => {
  beforeEach(() => {
    resetIdeBridgeForTests();
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
  });
  afterEach(() => {
    delete window.acquireVsCodeApi;
    delete window.__HUNKWEAVE_INITIAL_PATH__;
    resetIdeBridgeForTests();
    vi.unstubAllGlobals();
  });

  it("renders the start screen at / and the cockpit at /r/<id>", async () => {
    const { unmount } = render(<Root pathname="/" />);
    expect(
      await screen.findByRole("heading", { name: "What do you want to review?" })
    ).toBeInTheDocument();
    unmount();

    render(<Root pathname="/r/rv-1" />);
    expect(await screen.findByText("Loading hunkweave…")).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith("/api/r/rv-1/session", expect.anything());
  });

  it("notifies IDE host of route changes and opens reviews in dedicated tabs from Start", async () => {
    const posted: Array<Record<string, unknown>> = [];
    const replyJson = (id: unknown, payload: unknown) => {
      queueMicrotask(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: {
              type: "api-response",
              id,
              ok: true,
              status: 200,
              bodyText: JSON.stringify(payload),
            },
          })
        );
      });
    };

    window.acquireVsCodeApi = () => ({
      postMessage: (msg) => {
        const rec = msg as Record<string, unknown>;
        posted.push(rec);
        if (rec.type !== "api-request") return;
        if (rec.url === "/api/start/context") {
          replyJson(rec.id, {
            cwd_repo: null,
            defaults: { spec_paths: [], intent: null, strategy: "none", provider: null, model: null },
            flags_given: { strategy: false, provider: false, model: false },
            providers: [],
            auto_provider: null,
            last_analysis: null,
          });
        } else if (rec.url === "/api/repos" || rec.url === "/api/groups") {
          replyJson(rec.id, []);
        } else if (rec.url === "/api/start/draft") {
          replyJson(rec.id, { context_items: [] });
        } else if (rec.url === "/api/r/rv-42/refresh") {
          replyJson(rec.id, { revision: 2 });
        } else if (rec.url === "/api/recent") {
          replyJson(rec.id, [
            {
              id: "rv-42",
              title: "My Recent Review",
              repos: [
                {
                  name: "hunkweave",
                  path: "/repo",
                  scope: { kind: "uncommitted", part: "all", untracked: true },
                  pr_url: null,
                },
              ],
              strategy: "none",
              last_opened_at: 1798570000,
              reviewed: 1,
              total: 3,
              open_notes: 0,
              open: false,
            },
          ]);
        }
      },
    });
    window.__HUNKWEAVE_INITIAL_PATH__ = "/";

    render(<Root pathname="/" />);
    expect(posted.some((m) => m.type === "route-changed" && m.path === "/" && m.reviewId === null)).toBe(true);

    const recentTab = await screen.findByRole("tab", { name: /Recent\s*1/i });
    fireEvent.click(recentTab);

    await screen.findByText("My Recent Review");
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));

    await vi.waitFor(() => {
      expect(posted.some((m) => m.type === "open-route" && m.path === "/r/rv-42")).toBe(true);
    });
    // Start tab stays on Start rather than mutating into the review in place.
    expect(screen.getByRole("heading", { name: "What do you want to review?" })).toBeInTheDocument();
  });
});
