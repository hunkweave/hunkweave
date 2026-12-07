# Hunkweave for VS Code, Cursor & Windsurf

Story-driven local code review inside your IDE — across single or multi-repository diffs, pull requests, and design specs.

## Features

- **Cockpit-in-a-Tab**: Opens the full Hunkweave cockpit inside an editor tab, with Focused Review Mode, 5 diff modes (including Connected Ribbon and 3-Way Diff), IDE File Minimap, System Map, Workflow DAG, File Summary, Explain Selection, and Ask chat.
- **Quick Start Sidebar**: Launch reviews directly for your open workspace folder(s) (`Working Tree`, `Staged Changes`, `Branch Range`, `Pull Request`, or the `Start Screen`) and resume recent reviews.
- **Native Editor Integration**:
  - **Open in Editor** jumps directly to the exact file and line inside VS Code.
  - **Open Native Diff** opens VS Code's native diff editor side-by-side for live editing and LSP diagnostics.
  - **Status Bar Progress** shows `Hunkweave: X/Y hunks` for the active review.
- **Remote-SSH Ready**: Runs directly on remote Linux hosts (including AlmaLinux via static `musl` binaries) without manual SSH port forwarding.

## Settings

- `hunkweave.binaryPath`: Optional path to a custom `hunkweave` executable (leave empty to use the bundled binary or `hunkweave` on `PATH`).
- `hunkweave.defaultStrategy`: Strategy used by Quick Start actions (`default`, `digest-ai`, `ast-hybrid`, or `none`).

## Author

Created and maintained by **Mohamed Samir** ([@MohamedSamir245](https://github.com/MohamedSamir245)).
