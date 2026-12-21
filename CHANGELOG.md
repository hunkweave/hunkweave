# Changelog

All notable changes to `hunkweave` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-12-20

Feature release adding fix verification workflows, curated editor context reviews, GitHub Copilot support, IDE multi-tab & gutter-note integration, CLI upgrade checks, and fail-fast CLI authentication handling.

### Added

- **GitHub Copilot CLI Provider**: Added `copilot` as a supported AI CLI provider alongside `claude`, `codex`, and `agy`.
- **Fix Verification Reviews & Version Comparison**:
  - Copy focused fix prompts for individual unresolved notes in **Notes & Export**.
  - Preview and start a separate verification review (`POST /api/r/{id}/verify-version/preview`, `/verify-version`) without mutating the source snapshot.
  - Compare original and verification sessions in the new **Version Comparison** modal (hunk diff, note diff, single-line & new-side overlap matching, in-modal **Mark verified**, and cross-review `#hunk=` jumps).
  - Indexed `verification_parent_id` column in SQLite with chronological verification lineage in `GET /api/r/{id}/session`.
- **Curated Editor Context, Context-Only Reviews & Snapshot Forking**:
  - Editor and Explorer/Project View context actions in VS Code and JetBrains to add a file (saved or current buffer) or selection to a new review or an existing open review.
  - Persistent context drafts (`GET/PUT /api/start/draft`), context-only reviews that synthesize reviewable files/hunks (preserving extensions and line numbers), and snapshot-preserving **Context version** forks (`POST /api/r/{id}/fork/preview`, `/fork`).
- **Recent Reviews Management**: Added structured, bounded search (`GET /api/recent?q=...`), inline rename (`PATCH /api/recent/{id}`, `Escape` cancels), and inline two-step delete (`DELETE /api/recent/{id}`, replacing `window.confirm` for webview compatibility).
- **IDE Multi-Tab Cockpit, Sidecar Controls & Native Integration**:
  - Separate cockpit tab per review session plus a shared Start tab in both VS Code and JetBrains.
  - Explicit **Start / Stop / Restart** sidecar controls with manual-stop guards in both IDEs.
  - Native **Review Staged Changes** entry points in VS Code Git SCM and JetBrains Local Changes / Git Staging menus.
  - Unresolved review notes rendered as native editor gutter markers with hover text and click-to-focus in both IDEs.
  - **IDE Hover** and **Go to Definition** buttons in **Explain Selection**.
  - JetBrains **Logs** tab (**Show Logs** with Copy/Clear) and **Check Updates** action matching VS Code.
- **CLI Upgrade JSON Mode & Release Testing Automation**: Added `hunkweave upgrade --json`, in-IDE update checks, `scripts/setup-test-repo.sh`, and `docs/RELEASE_TESTING.md`.
- **Fail-Fast CLI Authentication Detection**: Detects interactive login prompts across `agy`, `claude`, `codex`, and `copilot` in streaming runs, persistent Ask chat sessions, and model discovery; terminates the waiting subprocess immediately and surfaces an amber banner with **Copy `<login-command>`**, **Switch provider**, and **Retry**.

### Improved

- **API Schema & Validation**: Exported `ContextDraftRequest`, `ContextDraftResponse`, `RecentReviewsQuery`, `ForkContextRequest`, `ForkContextPreview`, `VerificationVersionRequest`, `RenameRecentReviewRequest`, `RenameRecentReviewResponse`, and `DeleteRecentReviewResponse` in `schemas/hunkweave-api.schema.json`.
- **Accessibility & Modal UX**: Wrapped `VersionComparisonModal`, comparison loading/error overlays, and the Start Screen context fork modal in native `<Dialog>` with keyboard shortcut guards; disambiguated multi-version header labels in `CockpitHeader`.

### Fixed

- **Context Payload Limit**: Raised Axum `DefaultBodyLimit` to 12 MiB on context-accepting routes so the 8 MiB context cap works with JSON escaping overhead.
- **Title Preservation & Concurrency**: Serialized `open_review` under `rebuild_lock(id)` and preserved renamed custom titles across re-starts and reopens; cleared `verification_parent_id` on context forks; rejected sensitive context item names, NUL bytes, and whitespace-only `spec_paths`.
- **Start Screen Layout**: Kept the two-column grid locked when searching recent reviews with zero matches.
- **Older CLI Upgrade Error**: Surfaces a clear upgrade/binary-path message when `hunkweave upgrade --check --json` runs against an older CLI lacking `--json`.
- **IDE Stability & Security**: Added `resolveRepoPath` containment checks in both IDEs, fixed VS Code `showHover`/`revealDefinition` invocation args and `stopProcess()` `SIGKILL` fallback, fixed JetBrains `GutterIconRenderer` `equals`/`hashCode`, empty-document crashes, Windows path normalization, cross-project marker bleed, JCEF disposal ordering, `openOrNavigate` error handling, `startProcessBlocking()` stop race, and EDT file reads.

## [0.1.0] - 2026-12-08

First stable release of **hunkweave** — consolidating all alpha releases into a production-ready local code review cockpit across CLI, Web, VS Code / Cursor / Windsurf, and JetBrains IDEs.

### Highlights

- **Deterministic Local Diff Engine & 100% Hunk Coverage**: Rust-powered parsing, sensitive-file guards, bulk/generated folding, multi-repo & GitHub/GitLab PR review, and pluggable analysis strategies (`digest-ai`, `ast-hybrid`, `none`).
- **Rich Local Cockpit**: Focused Review Mode, 5 diff modes (Unified, Split, Word-level, Connected Ribbon, 3-Way), IDE File Minimap, multi-view System Map, interactive Workflow DAG, Dark Mode + live IDE theme sync, Ignore Whitespace (`-w`), live working-tree watcher, Mermaid previews, and AI File Summary / Explain Selection / Ask chat.
- **Official IDE Extensions**: Stable VS Code / Cursor / Windsurf extension (universal + platform-specific `.vsix` bundles with OIDC publishing and CLI drift warnings) and JetBrains IDE plugin (version-aware binary cache and drift warnings).
- **Cross-Platform Installers**: Prebuilt Linux (`glibc` & static `musl`), macOS (Apple Silicon & Intel), and Windows binaries with SHA-256 verification via `scripts/install.sh`, `scripts/install.ps1`, and `hunkweave upgrade`.

## [0.1.0-alpha.6] - 2026-12-08

### Added

- **Version-Aware JetBrains Binary Caching & IDE Drift Warnings**: Both the JetBrains plugin and VS Code extension now detect CLI version or API mismatch against `server_version` and warn cleanly; JetBrains isolates cached CLI downloads per plugin version (`ide-bin/<version>/<target>/`) so plugin upgrades automatically fetch matching CLI binaries.
- **Windows PowerShell Installer (`scripts/install.ps1`) & CI Coverage**: Added `scripts/install.ps1` with SHA-256 verification and added Windows unit-test CI checks plus path-filtered monorepo CI.
- **API Schema Parity**: Added `RefreshRequest` and `WatchResponse` to `schemas/hunkweave-api.schema.json`.

### Changed

- **Unified 2-Workflow CI/CD Pipeline**: Consolidated GitHub Actions down to `ci.yml` and `release.yml` with single-pass `web/dist` artifacts, decoupled JetBrains/macOS builds, OIDC-compatible selective republish/retry inputs, and updated `README.md` (deferring Homebrew/AUR packaging for later).

## [0.1.0-alpha.5] - 2026-12-08

### Added

- **Dark Mode + Live IDE Theme Sync**: Added `Auto / Light / Dark` theme switching in Settings (both Start page and Cockpit), dark surface/diff palettes across every view, Shiki `github-dark` syntax highlighting, dark ReactFlow System Map, dark-aware Mermaid diagrams, and automatic live theme sync from VS Code (`activeColorTheme`) and JetBrains IDEs (`JBColor` / `LafManagerListener`).
- **Ignore Whitespace (`-w`) Toggle**: Filter indentation and whitespace-only edits on demand from the Settings drawer (`POST /api/r/{id}/refresh` and `git diff -w`).
- **Real-Time Working-Tree Watcher**: Polls local working-tree `HEAD`, status, tracked diff, and untracked files via `GET /api/r/{id}/watch` and shows a non-disruptive `Refresh diff` banner when disk changes occur.
- **Mermaid Rendering in Markdown File Previews**: Renders `mermaid` fenced code blocks inside zero-capability sandboxed iframes (`<iframe sandbox="">`) with a zoomable lightbox and source fallback.
- **Start Page Header, Configuration Drawer & Compact Layout**: Added a persistent top header with **Settings** (including Theme and display defaults) on the Start page, moved **Recent reviews** into a compact sticky right sidebar, and unified analysis mode selection into a single **Strategy** dropdown.
- **Local Plugin Build Scripts**: Added `scripts/build-jetbrains.sh` (local Gradle or Docker `gradle:8.12-jdk21`) and `scripts/build-vscode.sh` (`vsce package`) for local plugin verification before CI.

### Improved

- **Cockpit Ergonomics & Minimal Toolbars**: Moved the **System Map** toggle to the header so it takes zero space when collapsed, arranged Settings AI provider/model selectors into two clean rows, and streamlined the Focus Review bar and floating Change Navigator into compact icon buttons with tooltips.
- **GitHub-Style Context Expansion & Ordered Exclude/Include Filters**: Deduplicated hidden-line expanders to show only `Show all N` for small gaps and capped `above` / `below` increments for large gaps, removed duplicate gutter numbers/labels, and added ordered negation rules (`!<path>`) with single-file `Only` / `Exclude all` / `Include all` controls.

### Refactored

- **Frontend Maintainability**: Extracted `useAnalysisStream`, `useExplainAndChat`, `useFileSummaries`, and `ChapterFileHeader` from `App.tsx` and `ChapterView.tsx`.

## [0.1.0-alpha.4] - 2026-12-07

### Fixed

- **VS Code Multi-Platform + Universal Marketplace Publishing**: Publish a universal fallback `.vsix` alongside all platform `.vsix` packages in a single `vsce publish` invocation so Linux/macOS/Windows clients resolve README, icon, and matching binaries cleanly.
- **JetBrains Plugin Build & Release Attachment**: Fixed Kotlin 2024.3 `FileEditor.setState` and `FormBuilder.addComponentFillVertically` compile errors, and made manual `jetbrains.yml` release attachments explicit.

## [0.1.0-alpha.3] - 2026-12-07

### Added

- **VS Code / Cursor / Windsurf Extension (`editors/vscode/`)**: Cockpit-in-a-Tab embedding the full Hunkweave UI, minimal Quick Start / Reviews / Server sidebar, multi-root workspace commands, native **Open in Editor** & **Open Native Diff**, status bar review progress (`Hunkweave: X/Y hunks`), Remote-SSH compatibility, and platform-specific `.vsix` bundles with embedded static binaries.
- **JetBrains IDE Plugin (`editors/jetbrains/`)**: Cockpit-in-a-Tab (JCEF) for IntelliJ IDEA, RustRover, WebStorm, PyCharm, GoLand, and CLion, Quick Start & recent reviews tool window, native file/diff jumps, status bar progress widget, and SHA-256-verified binary auto-download.
- **Custom Hunkweave Brand Icon**: New transparent squircle icon exported across the VS Code extension, JetBrains plugin, and web cockpit favicon.

## [0.1.0-alpha.2] - 2026-12-07

### Added

- **Focused Review Mode**: Walk through large reviews one file at a time (`Start Review` / `Continue Review` / `Pause Review`) with separated all-files and unreviewed-only navigation, auto-advance on file approval, and quick file-tree jumping.
- **5 Diff View Modes + IDE File Minimap**: Added JetBrains-style **Connected Ribbon** (single-scroller GPU-translated layout with symmetrical unchanged-region folding) and **3-Way Diff** (`Base | Result | HEAD` with LCS highlighting) alongside Unified, Split, and Word-level modes, plus a global toggle for an Overview Ruler or Code Minimap.
- **Interactive AI Assistance**: Added the on-demand **File Summary** drawer and context-aware **Ask** chat powered by warm CLI sessions alongside **Explain Selection** (Markdown walkthroughs, Mermaid diagrams, and sandboxed interactive widgets).
- **GitHub Actions–Style Workflow DAG**: Visual analysis progress graph showing sequential and parallel stage columns with click-to-inspect step logs.
- **Easy Install & Self-Upgrade**: Added [`scripts/install.sh`](./scripts/install.sh) one-liner (with automatic static `musl` selection on Linux) and the built-in `hunkweave upgrade` CLI subcommand with SHA-256 verification.
- **Open-Source Docs & Community Files**: Added [docs/CONFIGURATION.md](./docs/CONFIGURATION.md), [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md), [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md), [CODEOWNERS](./.github/CODEOWNERS), and GitHub Issue/PR templates.

### Improved

- **Seamless File Flow & Context Expansion**: Added a floating bottom-right change navigator and deduplicated hunk context controls (`above` / `between` / `below`).
