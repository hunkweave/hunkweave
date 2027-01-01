import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useCodeIntelligence } from "./useCodeIntelligence";
import type { RevBookApi } from "../lib/api";
import { resetIdeBridgeForTests } from "../lib/ideBridge";

describe("useCodeIntelligence", () => {
  beforeEach(() => {
    resetIdeBridgeForTests();
  });

  afterEach(() => {
    delete window.acquireVsCodeApi;
    resetIdeBridgeForTests();
    vi.useRealTimers();
  });

  it("keeps loadFileIntel stable after loading and does not retry failed files in the same revision", async () => {
    const getFileFolding = vi
      .fn()
      .mockResolvedValueOnce({ ranges: [{ start_line: 1, end_line: 5, kind: "function" }], source: "ast" })
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce({ ranges: [{ start_line: 1, end_line: 3, kind: "function" }], source: "ast" });

    const api = {
      getFileFolding,
    } as unknown as RevBookApi;

    const { result, rerender } = renderHook(
      ({ revision }: { revision: number }) => useCodeIntelligence({ api, revision }),
      { initialProps: { revision: 1 } }
    );

    await waitFor(() => expect(typeof result.current.loadFileIntel).toBe("function"));
    const firstFn = result.current.loadFileIntel;

    act(() => {
      result.current.loadFileIntel("repo", null, "src/ok.ts");
      result.current.loadFileIntel("repo", null, "src/fail.ts");
    });

    await waitFor(() => {
      expect(result.current.foldRangesByFile["repo:src/ok.ts"]?.ranges).toHaveLength(1);
    });
    expect(result.current.loadFileIntel).toBe(firstFn);

    // Calling again in the same revision does not re-fetch ok.ts or retry fail.ts.
    act(() => {
      result.current.loadFileIntel("repo", null, "src/ok.ts");
      result.current.loadFileIntel("repo", null, "src/fail.ts");
    });
    expect(getFileFolding).toHaveBeenCalledTimes(2);

    // Bumping revision clears attempted sets so a new snapshot can retry.
    rerender({ revision: 2 });
    await waitFor(() => expect(result.current.foldRangesByFile).toEqual({}));
    act(() => {
      result.current.loadFileIntel("repo", null, "src/fail.ts");
    });
    expect(getFileFolding).toHaveBeenCalledTimes(3);
  });

  it("applies live diagnostic pushes, retries while indexing, and respects skipDiagnostics", async () => {
    vi.useFakeTimers();
    let diagCalls = 0;
    const sent: Array<Record<string, unknown>> = [];
    window.acquireVsCodeApi = () => ({
      postMessage: (msg) => {
        const rec = msg as Record<string, unknown>;
        sent.push(rec);
        if (rec.type === "ide-intel-request" && rec.method === "capabilities") {
          queueMicrotask(() => {
            window.dispatchEvent(
              new MessageEvent("message", {
                data: {
                  type: "ide-intel-response",
                  id: rec.id,
                  ok: true,
                  payload: {
                    ide: "jetbrains",
                    hover: true,
                    definition: true,
                    folding: false,
                    diagnostics: true,
                    references: true,
                    nativeDiffEmbed: false,
                  },
                },
              })
            );
          });
        } else if (rec.type === "ide-intel-request" && rec.method === "diagnostics") {
          diagCalls += 1;
          const isFirst = diagCalls === 1;
          queueMicrotask(() => {
            window.dispatchEvent(
              new MessageEvent("message", {
                data: {
                  type: "ide-intel-response",
                  id: rec.id,
                  ok: true,
                  payload: {
                    indexing: isFirst,
                    diagnostics: isFirst
                      ? [{ line: 3, startCol: 1, endCol: 5, severity: "error", message: "syntax err", source: "syntax" }]
                      : [{ line: 3, startCol: 1, endCol: 5, severity: "error", message: "type err", source: "compiler" }],
                  },
                },
              })
            );
          });
        }
      },
    });

    const api = {
      getFileFolding: vi.fn().mockResolvedValue({ ranges: [], source: "ast" }),
    } as unknown as RevBookApi;

    const { result } = renderHook(() => useCodeIntelligence({ api, revision: 1 }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    act(() => {
      result.current.loadFileIntel("repo", "/repo/", "src/readonly.rs", { skipDiagnostics: true });
      result.current.loadFileIntel("repo", "/repo/", "src/main.rs");
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(diagCalls).toBe(1);
    expect(result.current.diagnosticsByFile["repo:src/main.rs"]?.[0]?.message).toBe("syntax err");

    // Retry fires after indexing delay and picks up compiler diagnostic.
    await act(async () => {
      vi.advanceTimersByTime(2600);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(diagCalls).toBe(2);
    expect(result.current.diagnosticsByFile["repo:src/main.rs"]?.[0]?.message).toBe("type err");

    // Live push updates diagnostics immediately without another request.
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            type: "ide-diagnostics-changed",
            repoRoot: "/repo",
            relPath: "src/main.rs",
            indexing: false,
            diagnostics: [
              { line: 9, startCol: 2, endCol: 8, severity: "warning", message: "live warning" },
            ],
          },
        })
      );
    });
    expect(result.current.diagnosticsByFile["repo:src/main.rs"]?.[0]?.message).toBe("live warning");
  });

  it("tracks live ideIndexing state from capabilities and ide-indexing-changed pushes and clears hover cache on exit", async () => {
    let hoverCalls = 0;
    window.acquireVsCodeApi = () => ({
      postMessage: (msg) => {
        const rec = msg as Record<string, unknown>;
        if (rec.type === "ide-intel-request" && rec.method === "capabilities") {
          queueMicrotask(() => {
            window.dispatchEvent(
              new MessageEvent("message", {
                data: {
                  type: "ide-intel-response",
                  id: rec.id,
                  ok: true,
                  payload: {
                    ide: "jetbrains",
                    hover: true,
                    definition: true,
                    folding: false,
                    diagnostics: false,
                    references: false,
                    nativeDiffEmbed: false,
                    indexing: true,
                  },
                },
              })
            );
          });
        } else if (rec.type === "ide-intel-request" && rec.method === "hover") {
          hoverCalls += 1;
          queueMicrotask(() => {
            window.dispatchEvent(
              new MessageEvent("message", {
                data: {
                  type: "ide-intel-response",
                  id: rec.id,
                  ok: true,
                  payload: { symbolName: "foo", signature: "fn foo()" },
                },
              })
            );
          });
        }
      },
    });

    const api = {
      getFileFolding: vi.fn().mockResolvedValue({ ranges: [], source: "ast" }),
    } as unknown as RevBookApi;

    const { result } = renderHook(() => useCodeIntelligence({ api, revision: 1 }));
    await waitFor(() => expect(result.current.ideIndexing).toBe(true));

    await act(async () => {
      await result.current.requestHover("/repo", "src/a.rs", 1, 1);
      await result.current.requestHover("/repo", "src/a.rs", 1, 1);
    });
    expect(hoverCalls).toBe(1);

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "ide-indexing-changed", indexing: false },
        })
      );
    });
    expect(result.current.ideIndexing).toBe(false);

    await act(async () => {
      await result.current.requestHover("/repo", "src/a.rs", 1, 1);
    });
    expect(hoverCalls).toBe(2);

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "ide-indexing-changed", indexing: true },
        })
      );
    });
    expect(result.current.ideIndexing).toBe(true);
  });
});
