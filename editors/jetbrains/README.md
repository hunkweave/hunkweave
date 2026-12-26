# Hunkweave for JetBrains IDEs

Story-driven local code review inside IntelliJ IDEA, RustRover, WebStorm, PyCharm, GoLand, CLion, and Android Studio.

[![Watch the Hunkweave 0.3.0 Tour](https://img.youtube.com/vi/q1IPtE_tTWU/maxresdefault.jpg)](https://youtu.be/q1IPtE_tTWU)

*Watch the [3-minute walkthrough on YouTube](https://youtu.be/q1IPtE_tTWU).*

## Features

See the full [Feature Guide](https://github.com/hunkweave/hunkweave/blob/main/docs/FEATURES.md) for everything inside the cockpit (Focused Review Mode, 5 diff modes, sticky real-code minimap, Adaptive Slides Explainer, Full-File Walkthrough, Living Codebase Map, Context Health, Built-in Prompts, Demo Review, Command Palette, Setup Doctor, and PR Review Digest), and the [Changelog](https://github.com/hunkweave/hunkweave/blob/main/CHANGELOG.md) for release notes.

JetBrains IDE integration:

- **Cockpit-in-a-Tab (JCEF)**: Opens a dedicated tab per review session plus a shared Start tab, with automatic JetBrains Light/Dark theme sync, dark-mode plugin icon, and **5 high-contrast accent palettes**.
- **Native IDE Code Intelligence**: Powered by JetBrains' PSI/analyzer — hover documentation with links, syntax-highlighted **Peek Definition**, **Usages**, **Go to Definition** (including standard library and dependency sources), and collapsible code blocks across all diff modes.
- **Quick Start Tool Window, Logs & Updates**: Start Working Tree, Staged, Branch Range, or PR reviews across multi-root VCS projects, resume saved reviews, start/stop/restart the sidecar server, inspect live logs (**Show Logs** / **Logs** tab), and check or apply CLI updates (**Check Updates**).
- **Native VCS Entry Point**: Launch an optional review of staged Git changes from Local Changes or the Git staging tree (never intercepts or blocks commits).
- **Curated Editor Context**: Right-click files (saved or current buffer) or selections (including unsaved edits) in the editor or Project View to add context to a new review or fork an existing one via **Context version**.
- **Native Editor Integration**: **Open in Editor**, **Open Native Diff**, unresolved review notes as editor gutter markers with hover text and click-to-focus, balloon notifications, and live `Hunkweave: X/Y hunks` status bar progress.
- **Zero Setup**: Uses a configured `Binary path`, `hunkweave` on `PATH`, or offers 1-click SHA-256-verified download from GitHub Releases (with static `musl` binaries on Linux).

## What's New in 0.3.0

- **Native IDE Code Intelligence**: Hover docs with links, syntax-highlighted **Peek Definition**, **Usages**, **Go to Definition** (including standard library and dependency sources), and collapsible code blocks across all diff modes.
- **Adaptive Slides Explainer & Full-File Walkthrough**: Interactive slide-by-slide explanations (Black Box + Step-by-Step Slides) for functions and selections, plus a syntax-highlighted walkthrough synced side by side with code.
- **Living Codebase Map, Context Health & Built-in Prompts**: Visualize project structure and module heat, keep `AGENTS.md` / `docs/` context aligned, and customize or reset built-in AI prompts in Settings.
- **Demo Review, Command Palette & Diagnostics**: Try Hunkweave with zero setup, jump anywhere with `Cmd/Ctrl+K`, copy a paste-ready **PR Review Digest**, and run **Setup Doctor** in one panel.
- **Redesigned UI, Performance & Security**: Editorial themes with 5 high-contrast accent palettes, vector icons, unified resizable **AI Dock**, sticky real-code minimap, dark-mode plugin icon, faster large-repo loading, Windows compatibility fixes, and hardened webview/file security.
- See the [Changelog](https://github.com/hunkweave/hunkweave/blob/main/CHANGELOG.md) for full details.

## Building Locally

```bash
pnpm --dir ../../web build
./gradlew buildPlugin   # or `gradle buildPlugin` with JDK 21 + Gradle 8.13
```

## Author

Created and maintained by **Mohamed Samir** ([@MohamedSamir245](https://github.com/MohamedSamir245)).
