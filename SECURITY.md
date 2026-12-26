# Security Policy

## Threat Model & Architecture Boundaries

`hunkweave` is designed for **local single-user execution**:

- **Loopback-only binding**: The embedded HTTP/SSE server strictly binds to `127.0.0.1` (IPv4 loopback) and verifies the bound socket address at startup.
- **Host, Origin & CSRF defense**: All requests validate the `Host` header against `127.0.0.1`/`localhost` and the bound port, and state-changing requests (`POST`, `PUT`, `PATCH`, `DELETE`) enforce strict `Origin`/`Referer` matching unless authenticated with a `Bearer` launch token.
- **Constant-time authentication**: Session cookies are `HttpOnly; SameSite=Strict` and port-scoped; launch tokens and Bearer tokens use 256-bit random values compared in constant time via BLAKE3 + `subtle`.
- **Secret Guard**: `.env*`, private key files, certificates, and custom sensitive globs are flagged as sensitive, stripped from AI prompts (`digest-ai`, `ast-hybrid`), blocked from **Explain Selection**, **File Summary**, **Walkthrough**, **Ask** chat, and curated context drafts, rejected as `--spec` inputs, and redacted in agent-fix prompt exports.
- **AI subprocess isolation**: Provider CLIs (`claude`, `codex`, `agy`, `copilot`) are spawned in an isolated temporary directory with tool execution disabled, session markers scrubbed, and process-group cleanup (`SIGKILL`) on timeout.
- **XSS & HTML sandboxing**: Explain interactive widgets are sanitized structurally with `lol_html` + strict CSP inside `<iframe sandbox="allow-scripts" referrerPolicy="no-referrer">`; Mermaid diagrams render inside zero-capability `<iframe sandbox="">`; IDE hover documentation uses strict allowlist HTML sanitization; Markdown renders as pure React nodes without `dangerouslySetInnerHTML`; JetBrains JCEF enforces strict CSP and `onBeforeBrowse` origin checks; VS Code webviews use nonce-based CSP (no `'unsafe-inline'`); editor links enforce a strict scheme allowlist.
- **IDE bridge & upgrade safety**: IDE plugins restrict local proxy requests and Bearer tokens to loopback server origins, enforce symlink-safe workspace path containment before reading or opening files, and validate release tags and SHA-256 checksums during `hunkweave upgrade`.
- **Private local storage**: SQLite persistence (`state.db`) and cloned PR caches are created with user-private Unix permissions (`0600` files / `0700` directories).

## Supported Versions

Only the latest release / `main` branch receives security updates.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.
Instead, use GitHub's **Private Vulnerability Reporting** ("Security" → "Report a vulnerability") on the repository so we can triage and ship a fix prior to disclosure.
