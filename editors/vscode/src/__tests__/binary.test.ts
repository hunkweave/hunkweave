import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveHunkweaveBinary } from "../binary.js";

describe("resolveHunkweaveBinary", () => {
  it("prefers configured binaryPath when it exists and errors if missing", () => {
    const resolved = resolveHunkweaveBinary({
      configuredPath: " /opt/bin/hunkweave ",
      extensionPath: "/ext",
      existsSync: (p) => p === "/opt/bin/hunkweave",
    });
    expect(resolved).toEqual({ command: "/opt/bin/hunkweave", source: "custom" });

    expect(() =>
      resolveHunkweaveBinary({
        configuredPath: "/missing/hunkweave",
        extensionPath: "/ext",
        existsSync: () => false,
      })
    ).toThrow(/does not exist/);
  });

  it("falls back to bundled binary inside extension bin/ and then PATH", () => {
    const expectedBundled = path.join("/ext", "bin", "hunkweave");
    const bundled = resolveHunkweaveBinary({
      extensionPath: "/ext",
      platform: "linux",
      existsSync: (p) => p === expectedBundled,
    });
    expect(bundled).toEqual({ command: expectedBundled, source: "bundled" });

    const onPath = resolveHunkweaveBinary({
      extensionPath: "/ext",
      platform: "linux",
      existsSync: () => false,
    });
    expect(onPath).toEqual({ command: "hunkweave", source: "path" });

    const onWindowsPath = resolveHunkweaveBinary({
      extensionPath: "/ext",
      platform: "win32",
      existsSync: () => false,
    });
    expect(onWindowsPath).toEqual({ command: "hunkweave.exe", source: "path" });
  });
});
