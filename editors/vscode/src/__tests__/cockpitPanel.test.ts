import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({}));

import { cockpitTabKey, resolveRepoPath } from "../cockpitPanel";

describe("cockpitPanel pure helpers", () => {
  it("computes stable tab keys for start and review routes", () => {
    expect(cockpitTabKey("/")).toBe("start");
    expect(cockpitTabKey("/start")).toBe("start");
    expect(cockpitTabKey("/r/rv-123")).toBe("review:rv-123");
    expect(cockpitTabKey("/r/rv%20123#hunk=h1")).toBe("review:rv 123");
  });

  it("resolves repository paths and rejects traversal outside repoRoot", () => {
    const root = path.resolve("/tmp/repo");
    expect(resolveRepoPath(root, "src/lib.rs")).toBe(path.join(root, "src", "lib.rs"));
    expect(resolveRepoPath(root, "../other/secret.rs")).toBeNull();
    expect(resolveRepoPath(root, "/etc/passwd")).toBeNull();
    expect(resolveRepoPath(root, "src/\0bad.rs")).toBeNull();
    expect(resolveRepoPath("", "src/lib.rs")).toBeNull();
  });
});
