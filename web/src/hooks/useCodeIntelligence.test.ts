import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useCodeIntelligence } from "./useCodeIntelligence";
import type { HunkweaveApi } from "../lib/api";

describe("useCodeIntelligence", () => {
  it("keeps loadFileIntel stable after loading and does not retry failed files in the same revision", async () => {
    const getFileFolding = vi
      .fn()
      .mockResolvedValueOnce({ ranges: [{ start_line: 1, end_line: 5, kind: "function" }], source: "ast" })
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce({ ranges: [{ start_line: 1, end_line: 3, kind: "function" }], source: "ast" });

    const api = {
      getFileFolding,
    } as unknown as HunkweaveApi;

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
});
