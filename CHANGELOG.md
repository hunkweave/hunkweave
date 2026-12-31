# Changelog

All notable changes to **revbook** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.4.0] - 2026-12-31

Major rebrand, codebase comprehension, IDE intelligence, and design-system release transforming **Hunkweave** into **RevBook** and expanding beyond diffs into full repository exploration and cross-file context.

### Added

- **Rebrand & Official Brand Identity (`NR-017`)**: Renamed the project from `Hunkweave` to **RevBook** (`revbook` CLI, `revbook-*` crates, `revbook-api.schema.json`, `revbook-dev.revbook` VS Code extension, `dev.revbook.jetbrains` JetBrains plugin, and new exact geometric SVG/PNG logo kit).
- **Persistent Incremental Codebase Index & Cross-File Context Hydration (`NR-016` Phases 1–2)**: Added local SQLite + Tree-sitter + FTS5 indexing (`blake3` content-addressed updates across up to 10,000 files), parallel IDE LSP/PSI + AST **Context Pills** attached before `Explain` and `Ask`, inline **External Callers Outside This Diff** blast radius, and a **0-Token Doc Drift** checker for `AGENTS.md`, `CLAUDE.md`, and `docs/`.
- **Explore Codebase Mode (`NR-016` Phase 3)**: Added a dedicated `Explore` tab on the Start Screen with auto-detected entry points, **Architectural Tours**, **Task Locator**, cross-file **Trace Flow** sequence diagrams in the AI Dock, and **Copy Mentor Questions**.
- **Separate Model & Stepped Effort Controls (`NR-018`)**: Added a multi-step Effort switch alongside Model selection across Start, Settings, and AI Dock, and fixed `agy` `--model`/`--effort` conflict handling.
- **Wave 3 Design System & Custom Component Kit (`NR-011`, `NR-012`, `NR-007`)**: Replaced raw HTML `<select>`, `<details>`, `<input>`, and `<textarea>` controls with shared custom primitives, standardized loading states, tooltips with shortcut badges, and stripped generic AI styling.
- **Hybrid Usages Panel (`NR-006`)**: Reimagined symbol usages with inline peek, bottom drawer, and right-side dock modes.

### Improved

- **Post-Fix Diff Refresh & Version Comparison (`NR-002`)**: Unified refresh/verification paths with delta summaries and improved cross-version hunk/note correlation via `origin_note_id`.
- **Compact Auto-Syncing AI Dock (`NR-008`, `NR-015`)**: Slimmed header/footer chrome to prioritize reading and chat space, aligned all AI Dock tabs consistently, and synced the dock automatically with the active file in Focus Mode.
- **Contextual UX & Commit Range Picker**: Added dynamic commit range picker, mid-review file/context addition, double-arrow unreviewed navigation, reset-progress & close-and-delete review actions, rich rendered notes dialog, and context-aware hover/selection/file actions (e.g., Markdown render toggle).
- **Dynamic AI Model Discovery (`NR-013`)**: Removed static hardcoded model lists across `claude`, `codex`, `copilot`, and `agy` in favor of live discovery and streaming progress.

### Fixed

- **Per-Session Note Isolation & Gutter Markers (`NR-003`, `NR-004`)**: Scoped review notes strictly to session ID (cloning parent notes on verification/context forks) and tracked active review IDs so gutter note markers appear consistently from Start screen navigation.
- **Bidirectional OS Clipboard (`NR-010`)**: Added a host clipboard bridge across Web, VS Code, and JetBrains JCEF (copy/cut/paste providers).
- **Tab Consistency & IDE Restart Recovery (`NR-014`)**: Opening a review from the Start screen now creates a dedicated review tab and restores open tabs across IDE restarts.
- **Full-Struct Peek Definition & Live IDE Diagnostics (`NR-001`, `NR-005`)**: Fixed Rust attribute/struct truncation in Peek Definition with height toggles and truncation footers, enabled JetBrains `PsiErrorElement` syntax diagnostics on unopened files, woke VS Code LSP lazily, and fixed wavy underline rendering over intraline word diffs.
- **Linux JCEF Select Alignment (`NR-009`)**: Eliminated native `<select>` dropdown vertical pointer drift via custom in-DOM `Select`.

## [0.3.0] - 2026-12-26

Major UX, code-intelligence, and hardening release bringing native IDE hover/peek/navigation inside diffs, interactive slide-by-slide explanations, a redesigned editorial interface, and security and performance improvements across CLI, Web, VS Code, and JetBrains.

### Added

- **Native IDE Code Intelligence**: Hover documentation with external and source links, syntax-highlighted **Peek Definition**, **Usages**, **Go to Definition** (including standard library and dependency sources), and collapsible code blocks across all diff modes.
- **Adaptive Slides Explainer**: Interactive, slide-by-slide visual explanations for functions and code selections.
- **Line-Mapped Full-File Walkthrough**: Syntax-highlighted walkthrough synchronized side by side with code lines.
- **Living Codebase Map & Context Health**: Explore your project's structure visually and keep codebase context organized across reviews.
- **Customizable Built-in Prompts**: View, override, or reset all built-in AI prompts directly from Settings.
- **1-Click Demo Review**: Try RevBook immediately on an interactive sample review with zero setup.
- **Command Palette (`Cmd/Ctrl+K`), PR Review Digest & Setup Doctor**: Jump anywhere with keyboard search, copy a paste-ready PR review digest, and diagnose CLI or AI provider setup in one panel.

### Improved

- **Redesigned UI & Themes**: Editorial layout, 5 high-contrast accent palettes, crisp vector icons replacing emojis, compact Focus Mode and header layout, a sticky real-code file minimap, and a unified resizable **AI Dock**.
- **Performance**: Faster startup and diff loading on large repositories, smoother scrolling, and a much smaller initial web bundle.
- **IDE Experience**: Closer JetBrains and VS Code feature parity, quick review picker in VS Code, dark-mode plugin icon, and cleaner IDE notifications.

### Fixed

- **Windows Compatibility**: Fixed Windows path handling, PowerShell installer `PATH` setup, and CLI self-upgrade on Windows.
- **Stability & Edge Cases**: Fixed IDE threading and lifecycle issues, hover/peek/folding glitches, Focus Mode scrolling and verification checkpoints, and dark-mode contrast issues.

### Security

- Hardened IDE webviews and rendered documentation against XSS, restricted local proxy and file access to workspace repositories, and improved sensitive-file filtering and CLI upgrade verification.

## [0.2.0] - 2026-12-20

Feature release adding fix verification workflows, curated editor context reviews, GitHub Copilot support, multi-tab IDE integration, update checks, and faster CLI authentication feedback.

### Added

- **GitHub Copilot CLI Support**: Choose `copilot` alongside `claude`, `codex`, and `agy` as your AI provider.
- **Fix Verification & Version Comparison**: Copy focused fix prompts from unresolved notes, start separate verification reviews without modifying the original snapshot, compare changes and notes side by side, mark notes verified, and jump across linked versions.
- **Curated Editor Context & Context-Only Reviews**: Add saved files, unsaved editor buffers, or selected lines to new or existing reviews with persistent drafts and snapshot-preserving **Context version** forks.
- **Recent Reviews Management**: Search, rename inline, and safely delete saved reviews with two-step confirmation.
- **Multi-Tab IDE Cockpit & Sidecar Controls**: Dedicated tab per review alongside a shared Start tab, explicit **Start / Stop / Restart** server controls, and **Review Staged Changes** actions in VS Code and JetBrains.
- **Native Editor Notes & Code Links**: View unresolved review notes as editor gutter markers with hover text and click-to-focus, plus **IDE Hover** and **Go to Definition** actions inside **Explain Selection**.
- **In-IDE Logs & Update Checks**: Added JetBrains **Logs** viewer and in-IDE CLI update checks matching VS Code.
- **Instant Login Detection**: Immediately detects unauthenticated AI CLI sessions and displays an actionable banner with a copyable login command, provider switch, and retry.

### Improved

- **Clearer Version Navigation & Dialogs**: Added keyboard-friendly modals and clearer labels when switching between linked review versions.
- **Large Context Support**: Raised context payload limits so larger files and selections attach reliably.

### Fixed

- **Review Titles & Search Layout**: Preserved custom renamed titles across restarts and kept the Start Screen layout steady when search returns no matches.
- **Upgrade Error Messages**: Shown clearer guidance when checking for updates against an older CLI version.
- **IDE Stability & Safety**: Improved workspace path checks, Windows path handling, gutter note consistency, and background task reliability across VS Code and JetBrains.

## [0.1.0] - 2026-12-08

First stable release of **revbook** — a local, story-driven code review cockpit across CLI, Web, VS Code / Cursor / Windsurf, and JetBrains IDEs.

### Highlights

- **Deterministic Local Diff Engine**: Full hunk coverage, sensitive-file filtering, bulk/generated folding, multi-repo and GitHub/GitLab PR review, and pluggable analysis strategies.
- **Rich Local Cockpit**: Focused Review Mode, 5 diff modes (Unified, Split, Word-level, Connected Ribbon, 3-Way), IDE File Minimap, System Map, Workflow DAG, Dark Mode with live IDE theme sync, Ignore Whitespace, live working-tree change detection, Mermaid previews, and AI File Summary / Explain Selection / Ask chat.
- **Official IDE Extensions**: Stable VS Code / Cursor / Windsurf extension and JetBrains IDE plugin with automatic CLI version mismatch warnings.
- **Cross-Platform Installers**: Prebuilt Linux, macOS, and Windows binaries with checksum verification via installer scripts and built-in self-upgrade.

## [0.1.0-alpha.6] - 2026-12-08

### Added

- **Version-Aware Binary Caching & Drift Warnings**: Both IDE plugins now warn when the CLI version mismatches the plugin, and JetBrains keeps separate cached CLI binaries per plugin version.
- **Windows PowerShell Installer**: Added a checksum-verified Windows installer script (`scripts/install.ps1`).

### Improved

- **Streamlined Builds & Releases**: Simplified multi-platform builds and artifact publishing across Linux, macOS, and Windows.

## [0.1.0-alpha.5] - 2026-12-08

### Added

- **Dark Mode & Live IDE Theme Sync**: Added `Auto / Light / Dark` theme switching with dark palettes across all views, syntax highlighting, maps, and diagrams, automatically tracking VS Code and JetBrains themes.
- **Ignore Whitespace Toggle**: Filter indentation and whitespace-only edits on demand from Settings.
- **Live Working-Tree Change Detection**: Shows a subtle refresh banner whenever reviewed files change on disk.
- **Mermaid Diagrams in Previews**: Safely renders `mermaid` blocks in Markdown previews with a zoomable viewer and source fallback.
- **Redesigned Start Page**: Added a persistent header with **Settings**, a compact sticky **Recent reviews** sidebar, and a single **Strategy** selector.

### Improved

- **Cleaner Toolbars & Filters**: Moved **System Map** to the header, tightened Focus Review and navigation controls to icon buttons with tooltips, improved context expansion controls, and added include/exclude negation filters.

## [0.1.0-alpha.4] - 2026-12-07

### Fixed

- **VS Code Package Resolution**: Published a universal fallback extension alongside platform-specific builds so every OS resolves icons, documentation, and matching binaries cleanly.
- **JetBrains Compatibility**: Fixed IntelliJ 2024.3 compatibility issues and release packaging.

## [0.1.0-alpha.3] - 2026-12-07

### Added

- **VS Code / Cursor / Windsurf Extension**: Embedded the full RevBook cockpit inside an editor tab with a Quick Start sidebar, multi-root workspace support, native file and diff jumps, status bar progress, and Remote-SSH support.
- **JetBrains IDE Plugin**: Embedded the cockpit in IntelliJ IDEA, RustRover, WebStorm, PyCharm, GoLand, and CLion with a Quick Start tool window, native jumps, status bar progress, and verified automatic CLI download.
- **RevBook Brand Icon**: New icon across the web cockpit, VS Code extension, and JetBrains plugin.

## [0.1.0-alpha.2] - 2026-12-07

### Added

- **Focused Review Mode**: Review large changes one file at a time with progress tracking, unreviewed-only navigation, auto-advance on approval, and quick file jumping.
- **5 Diff View Modes & File Minimap**: Added **Connected Ribbon** and **3-Way Diff** alongside Unified, Split, and Word-level modes, plus an overview ruler and code minimap.
- **Interactive AI Assistance**: Added on-demand **File Summary**, context-aware **Ask** chat, and **Explain Selection** with diagrams and interactive visuals.
- **Visual Analysis Progress**: Added a stage-by-stage workflow graph with click-to-inspect progress logs.
- **One-Line Installer & Self-Upgrade**: Added [`scripts/install.sh`](https://github.com/revbook-dev/revbook/blob/main/scripts/install.sh) and checksum-verified `revbook upgrade`.
- **Documentation & Community Guides**: Added [Configuration](https://github.com/revbook-dev/revbook/blob/main/docs/CONFIGURATION.md), [Architecture](https://github.com/revbook-dev/revbook/blob/main/docs/ARCHITECTURE.md), [Code of Conduct](https://github.com/revbook-dev/revbook/blob/main/CODE_OF_CONDUCT.md), and issue/PR templates.

### Improved

- **Smoother Navigation**: Added a floating change navigator and cleaner inline context-expansion controls.
