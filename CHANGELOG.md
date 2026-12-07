# Changelog

All notable changes to `hunkweave` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
