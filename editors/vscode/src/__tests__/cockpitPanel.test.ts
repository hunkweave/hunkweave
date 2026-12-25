import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({}));

import { cockpitTabKey, resolveRepoPath } from "../cockpitPanel";
import { resolveSidecarApiUrl } from "../server";

describe("cockpitPanel pure helpers", () => {
  it("computes stable tab keys for start and review routes", () => {
    expect(cockpitTabKey("/")).toBe("start");
    expect(cockpitTabKey("/start")).toBe("start");
    expect(cockpitTabKey("/r/rv-123")).toBe("review:rv-123");
    expect(cockpitTabKey("/r/rv%20123#hunk=h1")).toBe("review:rv 123");
  });

  it("resolves repository paths, allows ..foo filenames, blocks symlinks, and enforces allowedRoots", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hw-vscode-sec-"));
    try {
      const repo = path.join(tmp, "repo");
      const outside = path.join(tmp, "outside");
      fs.mkdirSync(path.join(repo, "src"), { recursive: true });
      fs.mkdirSync(outside, { recursive: true });
      const secretFile = path.join(outside, "secret.txt");
      fs.writeFileSync(secretFile, "secret");
      fs.writeFileSync(path.join(repo, "..foo"), "ok");
      const escapeLink = path.join(repo, "src", "escape.txt");
      fs.symlinkSync(secretFile, escapeLink);

      expect(resolveRepoPath(repo, "src/lib.rs")).toBe(path.join(repo, "src", "lib.rs"));
      expect(resolveRepoPath(repo, "..foo")).toBe(path.join(repo, "..foo"));
      expect(resolveRepoPath(repo, "../outside/secret.txt")).toBeNull();
      expect(resolveRepoPath(repo, "/etc/passwd")).toBeNull();
      expect(resolveRepoPath(repo, "src/\0bad.rs")).toBeNull();
      expect(resolveRepoPath("", "src/lib.rs")).toBeNull();
      expect(resolveRepoPath(repo, "src/escape.txt")).toBeNull();

      expect(resolveRepoPath(repo, "src/lib.rs", [tmp])).toBe(path.join(repo, "src", "lib.rs"));
      expect(resolveRepoPath(outside, "secret.txt", [repo])).toBeNull();
      expect(resolveRepoPath("/etc", "passwd", [repo])).toBeNull();
      expect(resolveRepoPath(repo, "src/lib.rs", [])).toBeNull();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("validates sidecar proxy URLs strictly against base_url origin and /api/ prefix", () => {
    const base = "http://127.0.0.1:4173";
    expect(resolveSidecarApiUrl(base, "/api/r/rv-1/session")).toBe(
      "http://127.0.0.1:4173/api/r/rv-1/session"
    );
    expect(resolveSidecarApiUrl(base, "/api/recent?q=auth")).toBe(
      "http://127.0.0.1:4173/api/recent?q=auth"
    );
    expect(() => resolveSidecarApiUrl(base, "https://evil.example/api/x")).toThrow();
    expect(() => resolveSidecarApiUrl(base, "//evil.example/api/x")).toThrow();
    expect(() => resolveSidecarApiUrl(base, "@evil.example/api/x")).toThrow();
    expect(() => resolveSidecarApiUrl(base, "/health")).toThrow();
    expect(() => resolveSidecarApiUrl(base, "/api/..\\evil")).toThrow();
    expect(() => resolveSidecarApiUrl(base, "/api/test\nX-Evil: 1")).toThrow();
  });
});
