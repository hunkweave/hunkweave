# Architecture Overview

`hunkweave` is a Rust workspace of five crates plus an embedded React/TypeScript web cockpit (`web/`). It keeps git diff parsing, secret filtering, hunk verification, and local state deterministic in Rust, while delegating narrative grouping and Q&A to pluggable local AI CLI adapters.

## Data Flow

```mermaid
flowchart LR
    Targets["Git Ranges / Working Tree / PRs"] --> Core["hunkweave-core\n(Collect, Secret Guard, Noise Fold, Ledger)"]
    Core --> AST["hunkweave-ast\n(tree-sitter Symbols & Imports)"]
    Core --> AI["hunkweave-ai\n(digest-ai / ast-hybrid / Explain / Ask)"]
    AST --> AI
    AI --> Verifier["hunkweave-core::verifier\n(100% Hunk Coverage Check)"]
    Core --> Server["hunkweave-server\n(Loopback Axum HTTP/SSE + SQLite)"]
    Verifier --> Server
    Server --> UI["Embedded Web Cockpit (web/)\nor Headless IDE Extension"]
```

1. **Collection & Deterministic Ledger (`hunkweave-core`)**: Git diffs are collected across one or more repositories or PRs, normalized, checked by Secret Guard and noise folding, and indexed into a `HunkLedger` using stable content hashes.
2. **Optional Static Graph (`hunkweave-ast`)**: When `ast-hybrid` is selected, `tree-sitter` parses changed Rust, TypeScript, and JavaScript files locally to extract symbols and verified static dependency edges.
3. **Analysis & Interactive AI (`hunkweave-ai`)**: Analyzers (`digest-ai`, `ast-hybrid`, or offline `none`) organize hunks into chapters with story flow and dependency edges. Provider CLIs (`claude`, `codex`, `agy`, `copilot`) are invoked via isolated temporary directories with tool execution disabled.
4. **Verification (`hunkweave-core::verifier`)**: Every non-excluded hunk in the ledger is checked against the generated plan so no hunk is silently dropped or duplicated.
5. **Local Server & UI (`hunkweave-server` + `web/`)**: An Axum server bound strictly to `127.0.0.1` serves the embedded SPA and authenticated HTTP/SSE endpoints backed by SQLite (`state.db`).

---

## Workspace Crates & Frontend

| Component | Path | Responsibilities |
| --- | --- | --- |
| `hunkweave-core` | [`crates/hunkweave-core`](../crates/hunkweave-core) | Git diff collection (`collect.rs`, `git.rs`), XDG & `.hunkweaveignore` config (`config.rs`), repository discovery (`discover.rs`), codebase context & health scanning (`context.rs`), Secret Guard & noise detection (`noise.rs`), deterministic hunk ledger (`ledger.rs`), 100% coverage verifier (`verifier.rs`), SQLite persistence (`store.rs`), HTML sanitization (`sanitize.rs`), Markdown & AI prompt export (`export.rs`), PR resolution (`pr.rs`), selection filters (`selection.rs`). |
| `hunkweave-ast` | [`crates/hunkweave-ast`](../crates/hunkweave-ast) | Local `tree-sitter` symbol & import extraction for Rust (`rust_lang.rs`) and TypeScript/JavaScript (`ts_lang.rs`), plus AST code folding (`folding.rs`) for functions, types, and control-flow blocks. |
| `hunkweave-ai` | [`crates/hunkweave-ai`](../crates/hunkweave-ai) | Provider resolution (`provider.rs`), CLI passthrough adapters (`cli_adapter.rs`, `agy_session.rs`), model discovery (`models.rs`), built-in prompt catalog & overrides (`prompts.rs`), `digest-ai` and `ast-hybrid` analyzers, and streaming Explain Selection / Adaptive Slides / Walkthrough / File Summary / warm Ask chat (`explain.rs`). |
| `hunkweave-server` | [`crates/hunkweave-server`](../crates/hunkweave-server) | Loopback Axum HTTP/SSE router (`lib.rs`), route modules (`routes/` — codebase, walkthrough, prompts, folding, context drafts/forks, notes/export), Start-screen handlers (`start/`), Host/Origin/CSRF & BLAKE3+`subtle` auth (`auth.rs`), multi-review registry (`review.rs`), provider pool (`pool.rs`), JSON Schema (`schema.rs`), and embedded SPA assets (`embed-ui` default feature). |
| `hunkweave-cli` | [`crates/hunkweave-cli`](../crates/hunkweave-cli) | CLI entrypoint (`main.rs`), target & PR resolution (`targets.rs`, `pr.rs`), analyzer benchmarking (`bench.rs`), and SHA-256 self-upgrade with `--json` (`upgrade.rs`). |
| `web/` | [`web/`](../web) | React 19 + TypeScript + Vite + Tailwind web cockpit (Start screen, Demo Review sandbox, Setup Doctor, Command Palette, Story Flow / Architecture Graph / Swimlanes / Dependency Table, Living Codebase Map, Context Health, Focused Review Mode, 5 diff viewers, Native IDE Code Intelligence with hover/Peek Definition/Usages/folding, sticky real-code minimap, live workflow DAG, unified resizable AI Dock with Summary/Walkthrough/Explain/Slides/Ask, and 5 accent palettes). |

> Because `hunkweave-server` embeds `web/dist` at compile time via the default `embed-ui` Cargo feature, run `pnpm --dir web build` before building `hunkweave-cli` or running `cargo test --workspace`. For headless API-only checks, use `cargo check -p hunkweave-server --no-default-features`.

---

## Key Invariants

- **100% Hunk Coverage**: `verifier.rs` guarantees every non-excluded hunk from `HunkLedger` maps cleanly into the review chapters without silent omissions.
- **Security & Local-Only Boundaries**: Loopback-only (`127.0.0.1`) binding, Host/Origin/CSRF validation, constant-time launch/Bearer token authentication, Secret Guard redaction, isolated AI CLI execution, and `lol_html` + sandboxed `<iframe>` rendering are documented in detail in [SECURITY.md](../SECURITY.md).

---

## Local HTTP / SSE API & IDE Integration

IDE extensions and automation clients can launch the server in headless mode:

```bash
hunkweave serve --headless --json --exit-on-stdin-eof
```

The machine-readable JSON Schema for wire types is generated from Rust types via `hunkweave schema` (and checked into [`schemas/hunkweave-api.schema.json`](../schemas/hunkweave-api.schema.json)).

### Primary Endpoints

All `/api/*` routes require either an authenticated session cookie (obtained from `GET /auth`) or a `Bearer` launch token.

| Scope | Endpoint | Purpose |
| --- | --- | --- |
| Auth | `GET /auth` | Exchanges the one-time launch token for a port-scoped `HttpOnly; SameSite=Strict` cookie. |
| Global | `GET /api/v1/health`, `GET /api/health` | Server health and capability probe. |
| Global | `GET /api/reviews` | List active review sessions in the registry. |
| Global | `GET/PATCH/DELETE /api/recent`, `/api/recent/{review_id}` | Search, rename, or delete saved reviews. |
| Global | `GET/PUT/DELETE /api/prompts`, `/api/prompts/{id}` | List, override, or reset built-in AI prompt templates (also under `/api/v1/prompts`). |
| Global | `GET/PUT /api/start/draft` | Load or persist curated editor context drafts. |
| Global | `POST /api/start` | Start a new review session from the Start screen or IDE client. |
| Review | `GET /api/r/{review_id}/session` | Fetch current review snapshot, chapters, files, hunks, and notes. |
| Review | `GET /api/r/{review_id}/revision` | Poll current diff/analysis revision metadata. |
| Review | `GET /api/r/{review_id}/watch` | Watch local working-tree changes for refresh prompts. |
| Review | `POST /api/r/{review_id}/refresh` | Re-collect git diffs for the review session. |
| Review | `POST /api/r/{review_id}/fork/preview`, `/fork` | Preview and create a snapshot-preserving context version fork. |
| Review | `POST /api/r/{review_id}/verify-version/preview`, `/verify-version` | Preview the current working diff and start it as a separate verification review without mutating the source review. Verification lineage is persisted with the review selection and exposed in the session response for navigation and comparison. |
| Review | `GET /api/r/{review_id}/analysis/stream` | SSE stream for live workflow DAG stage/batch progress and final plan. |
| Review | `POST /api/r/{review_id}/analysis/rerun` | Re-run analysis (e.g. switching strategy/provider/model). |
| Review | `GET /api/r/{review_id}/file-context` | Load full file/base/HEAD context lines for folding, minimap, and 3-way views. |
| Review | `GET /api/r/{review_id}/repo-map` | Fetch Living Codebase Map module heat and dependency edges. |
| Review | `GET /api/r/{review_id}/context-health` | Inspect staleness of repository context files (e.g. `AGENTS.md`, `CLAUDE.md`, `docs/`). |
| Review | `POST /api/r/{review_id}/walkthrough` | Generate a line-mapped full-file walkthrough. |
| Review | `POST /api/r/{review_id}/folding` | Compute AST code-folding ranges for a file. |
| Review | `PUT /api/r/{review_id}/hunks/{content_hash}/status` | Persist hunk reviewed status to SQLite. |
| Review | `POST /api/r/{review_id}/chapters/{id}/reviewed` | Mark an entire chapter reviewed. |
| Review | `POST /api/r/{review_id}/notes`, `PATCH/DELETE /api/r/{review_id}/notes/{id}` | Create, update, or delete inline review notes. |
| Review | `POST /api/r/{review_id}/explain/stream` | Stream an Explain Selection walkthrough, diagram, or sandboxed widget. |
| Review | `POST /api/r/{review_id}/explain/chat/stream` | Stream a follow-up Ask chat reply using warm CLI sessions. |
| Review | `POST /api/r/{review_id}/file-summary/stream` | Stream an on-demand per-file summary. |
| Review | `POST /api/r/{review_id}/export/markdown`, `/export/agent-prompt` | Export review notes as Markdown or structured AI fix prompts. |
