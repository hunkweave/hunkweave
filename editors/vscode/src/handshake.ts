import crypto from "node:crypto";

export interface HeadlessHandshake {
  api_version: number;
  server_version: string;
  port: number;
  base_url: string;
  token: string;
  pid: number;
}

/** Parses and validates the single-line JSON handshake printed by `hunkweave serve --headless --json`. */
export function parseHandshakeLine(rawLine: string): HeadlessHandshake | null {
  const trimmed = rawLine.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as Record<string, unknown>;
  if (
    typeof obj.api_version !== "number" ||
    typeof obj.server_version !== "string" ||
    typeof obj.port !== "number" ||
    typeof obj.base_url !== "string" ||
    typeof obj.token !== "string" ||
    typeof obj.pid !== "number"
  ) {
    return null;
  }
  return {
    api_version: obj.api_version,
    server_version: obj.server_version,
    port: obj.port,
    base_url: obj.base_url.replace(/\/+$/, ""),
    token: obj.token,
    pid: obj.pid,
  };
}

/** Maps VS Code pre-release extension versioning (`0.0.N`) to CLI version (`0.1.0-alpha.N`). */
export function expectedCliVersionForExtension(extVersion: string): string {
  const clean = extVersion.trim().replace(/^v/, "");
  const pre = /^0\.0\.(\d+)$/.exec(clean);
  if (pre) {
    return `0.1.0-alpha.${pre[1]}`;
  }
  return clean;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  preNumber: number | null;
}

function parseSemver(raw: string): ParsedSemver | null {
  const clean = raw.trim().replace(/^v/, "").replace(/\+.*$/, "");
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(clean);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    // Any prerelease sorts before the release; order prereleases by their trailing number.
    preNumber: m[4] !== undefined ? Number(/(\d+)$/.exec(m[4])?.[1] ?? 0) : null,
  };
}

/** Returns true when `serverVersion` is strictly older than `expectedVersion`. */
export function isServerOlderThan(serverVersion: string, expectedVersion: string): boolean {
  const actual = parseSemver(serverVersion);
  const expected = parseSemver(expectedVersion);
  if (!actual || !expected) return false;
  if (actual.major !== expected.major) return actual.major < expected.major;
  if (actual.minor !== expected.minor) return actual.minor < expected.minor;
  if (actual.patch !== expected.patch) return actual.patch < expected.patch;
  if (actual.preNumber === null && expected.preNumber === null) return false;
  if (actual.preNumber !== null && expected.preNumber === null) return true;
  if (actual.preNumber === null && expected.preNumber !== null) return false;
  return (actual.preNumber ?? 0) < (expected.preNumber ?? 0);
}

/** Escapes a value safely for embedding inside an inline `<script>` JSON literal. */
function safeJsonScriptLiteral(value: string): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

/**
 * Rewrites built Vite `index.html` asset URLs to `vscode-webview://` URIs, sets a strict
 * Webview CSP matching Hunkweave's requirements (Shiki WASM, Mermaid, sandboxed Explain widgets),
 * and injects `window.__HUNKWEAVE_INITIAL_PATH__` and optional `window.__HUNKWEAVE_INITIAL_THEME__`.
 */
export function rewriteWebviewHtml(
  rawHtml: string,
  resolveWebviewAssetUri: (relAssetPath: string) => string,
  cspSource: string,
  initialPath: string,
  initialTheme?: "light" | "dark"
): string {
  const nonce = crypto.randomBytes(16).toString("base64");
  const csp = [
    `default-src 'none'`,
    `script-src ${cspSource} 'nonce-${nonce}' 'wasm-unsafe-eval'`,
    `style-src ${cspSource} 'unsafe-inline'`,
    `img-src ${cspSource} data: blob:`,
    `font-src ${cspSource} data:`,
    `connect-src 'none'`,
    `frame-src ${cspSource} data: blob:`,
    `object-src 'none'`,
    `base-uri 'none'`,
    `form-action 'none'`,
  ].join("; ");

  const rewritten = rawHtml.replace(
    /\b(src|href)="\/([^"]+)"/g,
    (_full, attr: string, relPath: string) => `${attr}="${resolveWebviewAssetUri(relPath)}"`
  );

  const themeScript = initialTheme
    ? `\n    <script nonce="${nonce}">window.__HUNKWEAVE_INITIAL_THEME__ = ${safeJsonScriptLiteral(initialTheme)};</script>`
    : "";
  const injection = [
    `<meta http-equiv="Content-Security-Policy" content="${csp}">`,
    `<script nonce="${nonce}">window.__HUNKWEAVE_INITIAL_PATH__ = ${safeJsonScriptLiteral(initialPath)};</script>${themeScript}`,
  ].join("\n    ");

  if (rewritten.includes("</head>")) {
    return rewritten.replace("</head>", `    ${injection}\n  </head>`);
  }
  return `${injection}\n${rewritten}`;
}
