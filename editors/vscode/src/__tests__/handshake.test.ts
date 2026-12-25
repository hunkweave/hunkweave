import { describe, expect, it } from "vitest";
import {
  expectedCliVersionForExtension,
  isServerOlderThan,
  parseHandshakeLine,
  rewriteWebviewHtml,
} from "../handshake.js";

describe("parseHandshakeLine", () => {
  it("parses valid JSON handshake lines and strips trailing slashes", () => {
    const line = JSON.stringify({
      api_version: 1,
      server_version: "0.1.0-alpha.2",
      port: 4173,
      base_url: "http://127.0.0.1:4173/",
      token: "secret-token",
      pid: 12345,
    });
    expect(parseHandshakeLine(line)).toEqual({
      api_version: 1,
      server_version: "0.1.0-alpha.2",
      port: 4173,
      base_url: "http://127.0.0.1:4173",
      token: "secret-token",
      pid: 12345,
    });
  });

  it("rejects non-JSON or incomplete lines", () => {
    expect(parseHandshakeLine("not json")).toBeNull();
    expect(parseHandshakeLine('{"port": 4173}')).toBeNull();
  });
});

describe("rewriteWebviewHtml", () => {
  it("rewrites root asset URLs, injects CSP, and safely serializes initial path", () => {
    const raw = `<!doctype html><html><head><script type="module" src="/assets/index.js"></script><link rel="stylesheet" href="/assets/index.css"></head><body><div id="root"></div></body></html>`;
    const out = rewriteWebviewHtml(
      raw,
      (rel) => `vscode-webview://host/${rel}`,
      "vscode-webview://host",
      "/r/rev-1</script>",
      "dark"
    );

    expect(out).toContain('src="vscode-webview://host/assets/index.js"');
    expect(out).toContain('href="vscode-webview://host/assets/index.css"');
    expect(out).toContain("Content-Security-Policy");
    expect(out).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    const nonceMatch = /script-src[^;]*'nonce-([^']+)'/.exec(out);
    expect(nonceMatch).not.toBeNull();
    expect(out).toContain(`<script nonce="${nonceMatch![1]}">window.__HUNKWEAVE_INITIAL_PATH__`);
    expect(out).toContain(`<script nonce="${nonceMatch![1]}">window.__HUNKWEAVE_INITIAL_THEME__`);
    expect(out).toContain("\\u003c/script>");
    expect(out).toContain('window.__HUNKWEAVE_INITIAL_THEME__ = "dark"');
  });
});

describe("version comparison helpers", () => {
  it("maps 0.0.N extension versions to 0.1.0-alpha.N and preserves stable versions", () => {
    expect(expectedCliVersionForExtension("0.0.6")).toBe("0.1.0-alpha.6");
    expect(expectedCliVersionForExtension("0.1.0")).toBe("0.1.0");
  });

  it("detects older server versions across prereleases and stable releases", () => {
    expect(isServerOlderThan("0.1.0-alpha.4", "0.1.0-alpha.6")).toBe(true);
    expect(isServerOlderThan("0.1.0-alpha.6", "0.1.0")).toBe(true);
    expect(isServerOlderThan("0.1.0", "0.1.0")).toBe(false);
    expect(isServerOlderThan("0.1.1", "0.1.0")).toBe(false);
    expect(isServerOlderThan("0.1.0", "0.1.0-alpha.6")).toBe(false);
  });

  it("ignores +build metadata and handles prereleases without a trailing number", () => {
    expect(isServerOlderThan("0.1.0+abc123", "0.1.0")).toBe(false);
    expect(isServerOlderThan("0.0.9+abc123", "0.1.0")).toBe(true);
    expect(isServerOlderThan("0.2.0-beta", "0.2.0")).toBe(true);
    expect(isServerOlderThan("0.2.0", "0.2.0-beta.2")).toBe(false);
  });
});
