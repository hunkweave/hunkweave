# Hunkweave for VS Code, Cursor & Windsurf

Story-driven local code review inside your IDE — across single or multi-repository diffs, pull requests, and design specs.

## Features

- **Cockpit-in-a-Tab**: Opens the full Hunkweave cockpit inside an editor tab, with a separate tab for each review session, plus a shared Start tab. Includes Focused Review Mode, 5 diff modes (including Connected Ribbon and 3-Way Diff), IDE File Minimap, System Map, Workflow DAG, File Summary, Explain Selection, Ask chat, and Mermaid rendering inside Markdown previews.
- **Dark Mode & Live VS Code Theme Sync**: Automatically matches your active VS Code color theme (plus manual `Auto / Light / Dark` override in Settings), with Shiki `github-dark` syntax highlighting.
- **Ignore Whitespace & Live Change Detection**: Toggle whitespace-only diff filtering (`-w`) anytime and get notified immediately when working-tree files change on disk.
- **Quick Start Sidebar**: Launch reviews directly for your open workspace folder(s) (`Working Tree`, `Staged Changes`, `Branch Range`, `Pull Request`, or the `Start Screen`) and resume saved reviews. Search, rename, and delete saved reviews from the Start Screen.
- **Native Source Control Entry Point**: Start an optional review of staged Git changes from the Source Control view. It opens a normal Hunkweave review; it never intercepts or blocks commits.
- **Sidecar Controls**: Start, stop, and restart the local server from the Hunkweave Server view. A manually stopped server stays stopped until explicitly started or restarted.
- **Curated Context**: Use editor/explorer context actions to add a saved file, current buffer, or selected lines to either a new review or an existing open review. File actions ask whether to use saved contents or the current buffer; selections include unsaved editor text. Existing reviews use the previewed **Context version** flow, creating a separate review from the exact snapshot without changing the original. Context drafts persist across IDE/server restarts, are previewed before analysis, and can start a context-only review.
- **Native Editor Integration**:
  - **Open in Editor** jumps directly to the exact file and line inside VS Code.
  - Unresolved review notes appear as native editor gutter markers with note text on hover; notes whose code changed since the last run are labeled.
  - **IDE Hover** and **Go to Definition** in Explain Selection open the reviewed location and invoke VS Code's native language features.
  - **Open Native Diff** opens VS Code's native diff editor side-by-side for live editing and LSP diagnostics.
  - **Status Bar Progress** shows `Hunkweave: X/Y hunks` for the active review.
- **Remote-SSH Ready**: Runs directly on remote Linux hosts (including AlmaLinux via static `musl` binaries) without manual SSH port forwarding.

## What's New in 0.2.0

- **GitHub Copilot CLI Provider**: Choose `copilot` alongside `claude`, `codex`, and `agy`.
- **Fix Verification & Version Comparison**: Copy single-note fix prompts, preview/start separate verification reviews, compare hunks/notes side by side, and jump directly across linked versions.
- **Curated Editor Context & Context-Only Reviews**: Add saved files, unsaved buffers, or selections to new or existing reviews with persistent drafts and snapshot-preserving context forks.
- **Multi-Tab Cockpit, Sidecar Controls & Native Editor Integration**: Dedicated tab per review, Start/Stop/Restart server controls, SCM **Review Staged Changes** entry point, editor gutter note markers, and Explain Selection **IDE Hover** / **Go to Definition**.
- **Fail-Fast CLI Auth Handling & Upgrade Checks**: Immediately detects unauthenticated AI CLIs with actionable login commands and surfaces clear errors for older CLIs lacking `upgrade --json`.
- See the [Changelog](./CHANGELOG.md) for full details.

## Settings

- `hunkweave.binaryPath`: Optional path to a custom `hunkweave` executable (leave empty to use the bundled binary or `hunkweave` on `PATH`).
- `hunkweave.defaultStrategy`: Strategy used by Quick Start actions (`default`, `digest-ai`, `ast-hybrid`, or `none`).

## Author

Created and maintained by **Mohamed Samir** ([@MohamedSamir245](https://github.com/MohamedSamir245)).
