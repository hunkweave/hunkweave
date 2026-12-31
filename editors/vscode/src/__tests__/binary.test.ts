import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveRevBookBinary } from "../binary.js";

describe("resolveRevBookBinary", () => {
  it("prefers configured binaryPath when it exists and errors if missing", () => {
    const resolved = resolveRevBookBinary({
      configuredPath: " /opt/bin/revbook ",
      extensionPath: "/ext",
      existsSync: (p) => p === "/opt/bin/revbook",
    });
    expect(resolved).toEqual({ command: "/opt/bin/revbook", source: "custom" });

    expect(() =>
      resolveRevBookBinary({
        configuredPath: "/missing/revbook",
        extensionPath: "/ext",
        existsSync: () => false,
      })
    ).toThrow(/does not exist/);
  });

  it("falls back to bundled binary inside extension bin/ and then PATH", () => {
    const expectedBundled = path.join("/ext", "bin", "revbook");
    const bundled = resolveRevBookBinary({
      extensionPath: "/ext",
      platform: "linux",
      existsSync: (p) => p === expectedBundled,
    });
    expect(bundled).toEqual({ command: expectedBundled, source: "bundled" });

    const onPath = resolveRevBookBinary({
      extensionPath: "/ext",
      platform: "linux",
      existsSync: () => false,
    });
    expect(onPath).toEqual({ command: "revbook", source: "path" });

    const onWindowsPath = resolveRevBookBinary({
      extensionPath: "/ext",
      platform: "win32",
      existsSync: () => false,
    });
    expect(onWindowsPath).toEqual({ command: "revbook.exe", source: "path" });
  });
});
