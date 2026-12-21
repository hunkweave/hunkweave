# Hunkweave for JetBrains IDEs

Story-driven local code review inside IntelliJ IDEA, RustRover, WebStorm, PyCharm, GoLand, CLion, and Android Studio.

## Features

- **Cockpit-in-a-Tab (JCEF)**: Opens the full Hunkweave cockpit inside an IDE editor tab, with a separate tab for each review session, plus a shared Start tab. Includes Focused Review Mode, 5 diff modes (Connected Ribbon, 3-Way Diff, Split, Unified, Word-level), IDE File Minimap, System Map, Workflow DAG, File Summary, Explain Selection, and Ask chat.
- **Quick Start Tool Window**: Start Working Tree, Staged, Branch Range, or PR reviews directly for the open project, resume saved reviews, inspect, start, stop, or restart the local sidecar server, view live sidecar logs (**Show Logs** / **Logs** tab), and check for or apply CLI updates (**Check Updates**). Search, rename, and delete saved reviews from the Start Screen.
- **Native VCS Entry Point**: Launch an optional review of staged Git changes from the Local Changes context menu, including the Git staging tree's staged-changes menu. Hunkweave does not intercept or block commits.
- **Curated Context**: Use editor/project-view context actions to add a file or selected lines to either a new review or an existing open review. For files open in an editor, choose saved contents or the current buffer; selected lines always use the current buffer, including unsaved edits. Existing reviews use the previewed **Context version** flow, creating a separate review from the exact snapshot without changing the original. Context drafts persist across IDE/server restarts, and context-only reviews are supported.
- **Native IDE Jumps & Status Bar**:
  - **Open in Editor** jumps directly to the exact file and line inside your JetBrains editor.
  - Unresolved review notes appear as native editor gutter markers with note text on hover; notes whose code changed since the last run are labeled.
  - **IDE Hover** and **Go to Definition** in Explain Selection invoke the IDE's Quick Documentation and Go to Declaration actions at the reviewed location.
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
