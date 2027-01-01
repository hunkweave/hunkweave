import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({
  DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
  DiagnosticTag: { Unnecessary: 1, Deprecated: 2 },
}));

import {
  cockpitTabKey,
  expandDeclarationEndLine,
  extractHttpUrls,
  formatCockpitTabTitle,
  mapVsCodeDiagnostics,
  parseInboundMessage,
  resolveRepoPath,
} from "../cockpitPanel";
import { resolveSidecarApiUrl } from "../server";

describe("cockpitPanel pure helpers", () => {
  it("computes stable tab keys for start and review routes", () => {
    expect(cockpitTabKey("/")).toBe("start");
    expect(cockpitTabKey("/start")).toBe("start");
    expect(cockpitTabKey("/r/rv-123")).toBe("review:rv-123");
    expect(cockpitTabKey("/r/rv%20123#hunk=h1")).toBe("review:rv 123");
  });

  it("formats consistent tab titles for start, titled reviews, long titles, and ID fallbacks", () => {
    expect(formatCockpitTabTitle("start")).toBe("RevBook: Start");
    expect(formatCockpitTabTitle("review:abcdef123456", "Auth refactor")).toBe(
      "RevBook: Auth refactor"
    );
    expect(formatCockpitTabTitle("review:abcdef123456", null)).toBe("RevBook: abcdef12");
    expect(
      formatCockpitTabTitle("review:abcdef123456", "A very long review title that definitely exceeds thirty-six characters")
    ).toBe("RevBook: A very long review title that defin…");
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

  it("expands Rust structs across multi-line attribute macros, doc comments, and string braces", () => {
    const lines = [
      "#[epmacros::m_build_db (",
      "    table = \"work_team\",",
      "    extra = { \"key\": \"}\" }",
      ")]",
      "/// Represents a team.",
      "pub struct WorkTeam<'a> {",
      "    pub name: &'a str,",
      "    pub note: String, // } ignored",
      "    pub label: &'static str, // \"{\"",
      "    pub count: usize,",
      "}",
      "pub fn after() {}",
    ];
    expect(expandDeclarationEndLine(lines, 0, 3)).toBe(10);

    const unit = ["#[derive(Debug)]", "pub struct Marker;", "fn next() {}"];
    expect(expandDeclarationEndLine(unit, 0, 0)).toBe(1);
  });

  it("maps VS Code diagnostics to 1-based normalized severity payloads", () => {
    const mapped = mapVsCodeDiagnostics([
      {
        range: { start: { line: 4, character: 2 }, end: { line: 4, character: 9 } },
        severity: 0,
        message: "expected `;`",
        source: "rust-analyzer",
      },
      {
        range: { start: { line: 8, character: 0 }, end: { line: 9, character: 3 } },
        severity: 1,
        message: "unused var",
      },
      {
        range: { start: { line: 10, character: 1 }, end: { line: 10, character: 4 } },
        severity: 2,
        message: "hint msg",
      },
    ] as never);

    expect(mapped).toEqual([
      { line: 5, startCol: 3, endCol: 10, severity: "error", message: "expected `;`", source: "rust-analyzer" },
      { line: 9, startCol: 1, endCol: 1, severity: "warning", message: "unused var", source: null },
      { line: 11, startCol: 2, endCol: 5, severity: "info", message: "hint msg", source: null },
    ]);
  });

  it("maps Unnecessary and Deprecated diagnostic tags", async () => {
    const { mapVsCodeDiagnostics } = await import("../cockpitPanel.js");
    const mapped = mapVsCodeDiagnostics([
      {
        range: { start: { line: 2, character: 4 }, end: { line: 2, character: 12 } },
        severity: 1,
        message: "never used",
        source: "rustc",
        tags: [1],
      },
      {
        range: { start: { line: 6, character: 0 }, end: { line: 6, character: 8 } },
        severity: 1,
        message: "deprecated API",
        source: "ts",
        tags: [2],
      },
    ] as never);

    expect(mapped[0].tags).toEqual(["unnecessary"]);
    expect(mapped[1].tags).toEqual(["deprecated"]);
  });

  it("classifies hover symbol kinds from markdown signatures", async () => {
    const { classifyHoverSymbolKind } = await import("../cockpitPanel.js");
    expect(classifyHoverSymbolKind("```rust\npub fn load_session(id: &str)\n```")).toBe("function");
    expect(classifyHoverSymbolKind("```rust\npub struct ReviewSession {}\n```")).toBe("struct");
    expect(classifyHoverSymbolKind("```ts\ninterface DiffScope {}\n```")).toBe("interface");
    expect(classifyHoverSymbolKind("```ts\n(method) Foo.bar(): void\n```")).toBe("method");
  });

  it("follows single and multi-hop git rename chains and guards cycles", async () => {
    const { parseGitRenameChain } = await import("../cockpitPanel.js");
    const output = [
      "R098\tcrates/mid/src/hydrate.rs\tcrates/revbook-ast/src/hydrate.rs",
      "R100\tcrates/hunkweave-ast/src/hydrate.rs\tcrates/mid/src/hydrate.rs",
      "R090\ta/b.rs\tc/d.rs",
    ].join("\n");
    expect(parseGitRenameChain(output, "crates/hunkweave-ast/src/hydrate.rs")).toBe(
      "crates/revbook-ast/src/hydrate.rs"
    );
    expect(parseGitRenameChain(output, "a/b.rs")).toBe("c/d.rs");
    expect(parseGitRenameChain(output, "missing.rs")).toBeNull();
    expect(() => parseGitRenameChain("R100\tb.rs\ta.rs\nR100\ta.rs\tb.rs\n", "a.rs")).not.toThrow();
  });
});
