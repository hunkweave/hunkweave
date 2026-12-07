# Hunkweave for JetBrains IDEs

Story-driven local code review inside IntelliJ IDEA, RustRover, WebStorm, PyCharm, GoLand, CLion, and Android Studio.

## Features

- **Cockpit-in-a-Tab (JCEF)**: Opens the full Hunkweave cockpit inside an IDE editor tab, with Focused Review Mode, 5 diff modes (Connected Ribbon, 3-Way Diff, Split, Unified, Word-level), IDE File Minimap, System Map, Workflow DAG, File Summary, Explain Selection, and Ask chat.
- **Quick Start Tool Window**: Start Working Tree, Staged, Branch Range, or PR reviews directly for the open project, resume recent reviews, and inspect/restart the local sidecar server.
- **Native IDE Jumps & Status Bar**:
  - **Open in Editor** jumps directly to the exact file and line inside your JetBrains editor.
  - **Open Native Diff** opens JetBrains' native Git diff view when local VCS changes are available (with editor fallback).
  - **Status Bar Widget** shows `Hunkweave: X/Y hunks` for the active review.
- **Zero Setup**: Uses a configured `Binary path`, `hunkweave` on `PATH`, or offers 1-click SHA-256-verified download from GitHub Releases (with static `musl` binaries on Linux).

## Building Locally

```bash
pnpm --dir ../../web build
./gradlew buildPlugin   # or `gradle buildPlugin` with JDK 21 + Gradle 8.13
```

## Author

Created and maintained by **Mohamed Samir** ([@MohamedSamir245](https://github.com/MohamedSamir245)).
