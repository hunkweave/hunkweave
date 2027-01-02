# RevBook for JetBrains IDEs

Story-driven local code review inside IntelliJ IDEA, RustRover, WebStorm, PyCharm, GoLand, CLion, and Android Studio.

**Open Source (MIT / Apache-2.0) · 100% Local · Uses Your Own AI CLIs (`claude`, `codex`, `copilot`, `agy`) · Works 100% Offline**

[![Watch the RevBook Full Product Tour](https://img.youtube.com/vi/S3nugD8gTJ0/maxresdefault.jpg)](https://youtu.be/S3nugD8gTJ0)

*Watch the [Full Product Tour (2:29)](https://youtu.be/S3nugD8gTJ0) or the [Launch Video](https://youtu.be/oRevt6smzsU) ([بالعربي](https://youtu.be/9S9MUkGYgcU)).*

## Features

See the full [Feature Guide](https://github.com/revbook-dev/revbook/blob/main/docs/FEATURES.md) for everything inside the cockpit (Focused Review Mode, 5 diff modes, sticky real-code minimap, Adaptive Slides Explainer, Full-File Walkthrough, Living Codebase Map, Context Health, Built-in Prompts, Demo Review, Command Palette, Setup Doctor, and PR Review Digest), and the [Changelog](https://github.com/revbook-dev/revbook/blob/main/CHANGELOG.md) for release notes.

JetBrains IDE integration:

- **Cockpit-in-a-Tab (JCEF)**: Opens a dedicated tab per review session plus a shared Start tab, with automatic JetBrains Light/Dark theme sync, dark-mode plugin icon, and **5 high-contrast accent palettes**.
- **Native IDE Code Intelligence**: Powered by JetBrains' PSI/analyzer — hover documentation with links, syntax-highlighted **Peek Definition**, **Usages**, **Go to Definition** (including standard library and dependency sources), and collapsible code blocks across all diff modes.
- **Quick Start Tool Window, Logs & Updates**: Start Working Tree, Staged, Branch Range, or PR reviews across multi-root VCS projects, resume saved reviews, start/stop/restart the sidecar server, inspect live logs (**Show Logs** / **Logs** tab), and check or apply CLI updates (**Check Updates**).
- **Native VCS Entry Point**: Launch an optional review of staged Git changes from Local Changes or the Git staging tree (never intercepts or blocks commits).
- **Curated Editor Context**: Right-click files (saved or current buffer) or selections (including unsaved edits) in the editor or Project View to add context to a new review or fork an existing one via **Context version**.
- **Native Editor Integration**: **Open in Editor**, **Open Native Diff**, unresolved review notes as editor gutter markers with hover text and click-to-focus, balloon notifications, and live `RevBook: X/Y hunks` status bar progress.
- **Zero Setup**: Uses a configured `Binary path`, `revbook` on `PATH`, or offers 1-click SHA-256-verified download from GitHub Releases (with static `musl` binaries on Linux).

## What's New in 0.4.0

- **Rebrand to RevBook**: Fresh `dev.revbook.jetbrains` identity, exact two-tone geometric logo kit, and Wave 3 editorial hairline design system (custom in-DOM components fixing Linux JCEF dropdown alignment).
- **Local Codebase Indexing & Context Pills**: Persistent incremental SQLite + Tree-sitter + FTS5 index paired with JetBrains PSI definitions to attach external signatures before `Explain` and `Ask`, plus **External Blast Radius** and **0-Token Doc Drift** (`AGENTS.md` / `CLAUDE.md` / `docs/`).
- **Explore Codebase Mode**: New **Explore** tab with auto-detected entry points, **Architectural Tours**, **Task Locator**, cross-file **Trace Flow** sequence diagrams, and **Copy Mentor Questions**.
- **Native IDE Intelligence Upgrade**: Unopened-file `PsiErrorElement` diagnostics & unused-symbol dimming, full-struct **Peek Definition** (fixing Rust attribute/macro truncation), **Hybrid Usages** (inline peek ↔ bottom/side dock), per-session gutter note isolation, bidirectional JCEF OS clipboard, and tab restart recovery.
- **Better AI Controls & Review Flow**: Dynamic model discovery across all 4 AI CLIs, separate multi-step **Effort** switch, compact auto-syncing **AI Dock**, post-fix delta comparison, commit range picker, and mid-review file/context additions.
- See the [Changelog](https://github.com/revbook-dev/revbook/blob/main/CHANGELOG.md) for full details.

## Building Locally

```bash
pnpm --dir ../../web build
./gradlew buildPlugin   # or `gradle buildPlugin` with JDK 21 + Gradle 8.13
```

## Author

Created and maintained by **Mohamed Samir** ([@MohamedSamir245](https://github.com/MohamedSamir245)).
