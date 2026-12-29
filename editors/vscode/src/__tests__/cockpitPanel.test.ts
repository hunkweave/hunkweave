import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({}));

import { formatCockpitTabTitle, cockpitTabKey, extractHttpUrls, parseInboundMessage, resolveRepoPath } from "../cockpitPanel";
import { resolveSidecarApiUrl } from "../server";

describe("cockpitPanel pure helpers", () => {
  it("computes stable tab keys for start and review routes", () => {
    expect(cockpitTabKey("/")).toBe("start");
    expect(cockpitTabKey("/start")).toBe("start");
    expect(cockpitTabKey("/r/rv-123")).toBe("review:rv-123");
    expect(cockpitTabKey("/r/rv%20123#hunk=h1")).toBe("review:rv 123");
  });

  it("formats consistent tab titles for start, titled reviews, long titles, and ID fallbacks", () => {
    expect(formatCockpitTabTitle("start")).toBe("Hunkweave: Start");
    expect(formatCockpitTabTitle("review:abcdef123456", "Auth refactor")).toBe(
      "Hunkweave: Auth refactor"
    );
    expect(formatCockpitTabTitle("review:abcdef123456", null)).toBe("Hunkweave: abcdef12");
    expect(
      formatCockpitTabTitle("review:abcdef123456", "A very long review title that definitely exceeds thirty-six characters")
    ).toBe("Hunkweave: A very long review title that defin…");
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

describe("webview message validation", () => {
  it("accepts well-formed messages and rejects malformed ones", () => {
    expect(parseInboundMessage({ type: "webview-ready" })).not.toBeNull();
    expect(parseInboundMessage({ type: "api-request", id: "1", url: "/api/x" })).not.toBeNull();
    expect(parseInboundMessage({ type: "api-request", id: 1, url: "/api/x" })).toBeNull();
    expect(parseInboundMessage({ type: "open-file", repoRoot: "/r", relPath: "a", line: "3" })).toBeNull();
    expect(parseInboundMessage({ type: "ide-intel-request", id: "i", method: "nope" })).toBeNull();
    expect(parseInboundMessage({ type: "ide-intel-request", id: "i", method: "hover", params: {} })).not.toBeNull();
    expect(parseInboundMessage({ type: "open-external-url", url: "https://x.dev" })).not.toBeNull();
    expect(parseInboundMessage({ type: "review-notes", reviewId: "r", markers: "x" })).toBeNull();
    expect(parseInboundMessage({ type: "open-route", path: "/r/rv-1" })).not.toBeNull();
    expect(parseInboundMessage({ type: "open-route", path: "/r/rv-1", title: "My Review" })).not.toBeNull();
    expect(parseInboundMessage({ type: "open-route", path: 42 })).toBeNull();
    expect(parseInboundMessage({ type: "route-changed", path: "/r/rv-1", reviewId: "rv-1", title: "Title" })).not.toBeNull();
    expect(parseInboundMessage({ type: "route-changed", path: "/", reviewId: null })).not.toBeNull();
    expect(parseInboundMessage({ type: "route-changed", path: "/" })).toBeNull();
    expect(parseInboundMessage({ type: "clipboard-write", id: "c1", text: "hi" })).not.toBeNull();
    expect(parseInboundMessage({ type: "clipboard-write", id: "c1", text: 123 })).toBeNull();
    expect(parseInboundMessage({ type: "clipboard-read", id: "c2" })).not.toBeNull();
    expect(parseInboundMessage({ type: "clipboard-read" })).toBeNull();
    expect(parseInboundMessage({ type: "unknown" })).toBeNull();
    expect(parseInboundMessage(null)).toBeNull();
    expect(parseInboundMessage("str")).toBeNull();
  });

  it("extracts unique http(s) links from hover markdown", () => {
    const md = "See [docs](https://doc.rust-lang.org/std/primitive.f64.html) and https://example.com/a.\n[again](https://example.com/a)";
    expect(extractHttpUrls(md)).toEqual([
      "https://doc.rust-lang.org/std/primitive.f64.html",
      "https://example.com/a",
    ]);
  });
});
