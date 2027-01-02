# RevBook for VS Code, Cursor & Windsurf

Story-driven local code review inside your IDE — across single or multi-repository diffs, pull requests, and design specs.

**Open Source (MIT / Apache-2.0) · 100% Local · Uses Your Own AI CLIs (`claude`, `codex`, `copilot`, `agy`) · Works 100% Offline**

[![Watch the RevBook Full Product Tour](https://img.youtube.com/vi/S3nugD8gTJ0/maxresdefault.jpg)](https://youtu.be/S3nugD8gTJ0)

*Watch the [Full Product Tour (2:29)](https://youtu.be/S3nugD8gTJ0) or the [Launch Video](https://youtu.be/oRevt6smzsU) ([بالعربي](https://youtu.be/9S9MUkGYgcU)).*

## Features

See the full [Feature Guide](https://github.com/revbook-dev/revbook/blob/main/docs/FEATURES.md) for everything inside the cockpit (Focused Review Mode, 5 diff modes, sticky real-code minimap, Adaptive Slides Explainer, Full-File Walkthrough, Living Codebase Map, Context Health, Built-in Prompts, Demo Review, Command Palette, Setup Doctor, and PR Review Digest).

VS Code, Cursor & Windsurf integration:

- **Cockpit-in-a-Tab**: Opens a dedicated tab per review session plus a shared Start tab, with **Auto / Light / Dark** live theme sync and **5 high-contrast accent palettes**.
- **Native IDE Code Intelligence**: Powered by VS Code's language servers — hover docs with links, syntax-highlighted **Peek Definition**, **Usages**, **Go to Definition** (including standard library and dependency sources), and collapsible code blocks across all diff modes.
- **Quick Start Sidebar & Review Picker**: Start Working Tree, Staged, Branch Range, or PR reviews across multi-root workspaces, resume saved reviews, or pick any open review from the Command Palette.
- **Native Source Control Entry Point**: Launch an optional review of staged Git changes directly from the Source Control view (never intercepts or blocks commits).
- **Sidecar Controls**: Start, stop, and restart the local server from the RevBook Server view; manually stopped servers stay stopped until restarted.
- **Curated Editor Context**: Right-click files (saved or current buffer) or selections (including unsaved edits) in the editor or Explorer to add context to a new review or fork an existing one via **Context version**.
- **Native Editor Integration**: **Open in Editor**, **Open Native Diff**, unresolved review notes as editor gutter markers with hover text and click-to-focus, and live `RevBook: X/Y hunks` status bar progress.
- **Remote-SSH Ready**: Runs directly on remote Linux hosts without manual SSH port forwarding.

## What's New in 0.4.0

- **Rebrand to RevBook**: Fresh `revbook-dev.revbook` identity, exact geometric logo kit, and Wave 3 editorial hairline design system (custom in-DOM component kit, zero AI slop).
- **Local Codebase Indexing & Context Pills**: Persistent incremental SQLite + Tree-sitter + FTS5 index paired with VS Code LSP definitions to attach external signatures before `Explain` and `Ask`, plus **External Blast Radius** and **0-Token Doc Drift** (`AGENTS.md` / `CLAUDE.md` / `docs/`).
- **Explore Codebase Mode**: New **Explore** tab with auto-detected entry points, **Architectural Tours**, **Task Locator**, cross-file **Trace Flow** sequence diagrams, and **Copy Mentor Questions**.
- **Native IDE Intelligence Upgrade**: Automated LSP wake-up for live diagnostics & unused-symbol dimming, full-struct **Peek Definition**, **Hybrid Usages** (inline peek ↔ bottom/side dock), per-session gutter note isolation, bidirectional OS clipboard, and tab restart recovery.
- **Better AI Controls & Review Flow**: Dynamic model discovery across all 4 AI CLIs, separate multi-step **Effort** switch, compact auto-syncing **AI Dock**, post-fix delta comparison, commit range picker, and mid-review file/context additions.
- See the [Changelog](./CHANGELOG.md) for full details.

## Settings

- `revbook.binaryPath`: Optional path to a custom `revbook` executable (leave empty to use the bundled binary or `revbook` on `PATH`).
- `revbook.defaultStrategy`: Strategy used by Quick Start actions (`default`, `digest-ai`, `ast-hybrid`, or `none`).

## Author

Created and maintained by **Mohamed Samir** ([@MohamedSamir245](https://github.com/MohamedSamir245)).
