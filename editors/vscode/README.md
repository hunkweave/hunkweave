# Hunkweave for VS Code, Cursor & Windsurf

Story-driven local code review inside your IDE — across single or multi-repository diffs, pull requests, and design specs.

[![Watch the Hunkweave 0.3.0 Tour](https://img.youtube.com/vi/q1IPtE_tTWU/maxresdefault.jpg)](https://youtu.be/q1IPtE_tTWU)

*Watch the [3-minute walkthrough on YouTube](https://youtu.be/q1IPtE_tTWU).*

## Features

See the full [Feature Guide](https://github.com/hunkweave/hunkweave/blob/main/docs/FEATURES.md) for everything inside the cockpit (Focused Review Mode, 5 diff modes, sticky real-code minimap, Adaptive Slides Explainer, Full-File Walkthrough, Living Codebase Map, Context Health, Built-in Prompts, Demo Review, Command Palette, Setup Doctor, and PR Review Digest).

VS Code, Cursor & Windsurf integration:

- **Cockpit-in-a-Tab**: Opens a dedicated tab per review session plus a shared Start tab, with **Auto / Light / Dark** live theme sync and **5 high-contrast accent palettes**.
- **Native IDE Code Intelligence**: Powered by VS Code's language servers — hover docs with links, syntax-highlighted **Peek Definition**, **Usages**, **Go to Definition** (including standard library and dependency sources), and collapsible code blocks across all diff modes.
- **Quick Start Sidebar & Review Picker**: Start Working Tree, Staged, Branch Range, or PR reviews across multi-root workspaces, resume saved reviews, or pick any open review from the Command Palette.
- **Native Source Control Entry Point**: Launch an optional review of staged Git changes directly from the Source Control view (never intercepts or blocks commits).
- **Sidecar Controls**: Start, stop, and restart the local server from the Hunkweave Server view; manually stopped servers stay stopped until restarted.
- **Curated Editor Context**: Right-click files (saved or current buffer) or selections (including unsaved edits) in the editor or Explorer to add context to a new review or fork an existing one via **Context version**.
- **Native Editor Integration**: **Open in Editor**, **Open Native Diff**, unresolved review notes as editor gutter markers with hover text and click-to-focus, and live `Hunkweave: X/Y hunks` status bar progress.
- **Remote-SSH Ready**: Runs directly on remote Linux hosts without manual SSH port forwarding.

## What's New in 0.3.0

- **Native IDE Code Intelligence**: Hover docs with links, syntax-highlighted **Peek Definition**, **Usages**, **Go to Definition** (including library sources), and collapsible code blocks across all diff modes.
- **Adaptive Slides Explainer & Full-File Walkthrough**: Interactive slide-by-slide explanations for functions and selections, plus a syntax-highlighted walkthrough synced side by side with code.
- **Living Codebase Map, Context Health & Built-in Prompts**: Visualize project structure, keep codebase context organized, and customize or reset built-in AI prompts in Settings.
- **Demo Review, Command Palette & Diagnostics**: Try Hunkweave with zero setup, jump anywhere with `Cmd/Ctrl+K`, copy a PR Review Digest, and run Setup Doctor in one panel.
- **Redesigned UI, Performance & Security**: Editorial themes with 5 accent palettes, vector icons, unified resizable **AI Dock**, sticky real-code minimap, faster large-repo loading, Windows compatibility fixes, and hardened webview/file security.
- See the [Changelog](./CHANGELOG.md) for full details.

## Settings

- `hunkweave.binaryPath`: Optional path to a custom `hunkweave` executable (leave empty to use the bundled binary or `hunkweave` on `PATH`).
- `hunkweave.defaultStrategy`: Strategy used by Quick Start actions (`default`, `digest-ai`, `ast-hybrid`, or `none`).

## Author

Created and maintained by **Mohamed Samir** ([@MohamedSamir245](https://github.com/MohamedSamir245)).
