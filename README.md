# revbook

[![CI](https://github.com/revbook-dev/revbook/actions/workflows/ci.yml/badge.svg)](https://github.com/revbook-dev/revbook/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/revbook-dev/revbook)](https://github.com/revbook-dev/revbook/releases)
[![License: MIT OR Apache-2.0](https://img.shields.io/badge/license-MIT%20OR%20Apache--2.0-blue.svg)](./LICENSE-MIT)
[![VS Code Marketplace](https://img.shields.io/visual-studio-marketplace/v/revbook-dev.revbook?label=VS%20Code)](https://marketplace.visualstudio.com/items?itemName=revbook-dev.revbook)

**Open Source (MIT / Apache-2.0) · 100% Local (`127.0.0.1`) · Uses Your Own AI CLIs (`claude`, `codex`, `copilot`, `agy`) · Works 100% Offline**

Modern AI tools write code faster than ever — the real bottleneck is **reading, understanding, and trusting it**. `revbook` parses every changed hunk deterministically in Rust, automatically folds generated/bulk noise, excludes sensitive files with an automatic Secret Guard, and turns diffs and entire repositories into ordered chapters, cross-file context, native IDE intelligence, and guided architectural tours in a single-binary local cockpit.

[![Watch the RevBook Full Product Tour](https://img.youtube.com/vi/S3nugD8gTJ0/maxresdefault.jpg)](https://youtu.be/S3nugD8gTJ0)

*Watch the [Full Product Tour (2:29)](https://youtu.be/S3nugD8gTJ0), the [Launch Video](https://youtu.be/oRevt6smzsU) ([بالعربي](https://youtu.be/9S9MUkGYgcU)), or explore feature demos in the [Feature Guide](./docs/FEATURES.md).*

> **Try it in 10 seconds with zero setup:** Install the [VS Code extension](https://marketplace.visualstudio.com/items?itemName=revbook-dev.revbook) (or run `revbook`) and click **Try Demo** on the Start screen to explore a full sample review immediately.

## Features

See the full [Feature Guide](./docs/FEATURES.md) for how each feature fits into your review and onboarding workflow.

- **Story Chapters, 100% Hunk Coverage & Focused Review**: Every non-excluded hunk is deterministically indexed and verified, with a one-file-at-a-time focus flow, double-arrow unreviewed navigation, reset-progress & close-and-delete actions, commit range picker, mid-review file/context additions, and auto-advance on approval.
- **5 Diff View Modes + Sticky Real-Code Minimap**: Switch between **Unified**, **Split**, **Connected Ribbon**, **Clean Reading**, and **3-Way Diff**, paired with a sticky real-code minimap and overview ruler.
- **Native IDE Code Intelligence in Diffs**: Live IDE **diagnostics & unused-symbol dimming** (VS Code & JetBrains), contextual hover documentation, full-struct syntax-highlighted **Peek Definition**, **Hybrid Usages** (inline peek ↔ bottom/side dock), **Go to Definition** (including stdlib & dependency sources), and collapsible code blocks across all diff modes.
- **Local Codebase Indexing & Context-Hydrated AI**: Persistent incremental **SQLite + Tree-sitter + FTS5** index (`blake3` content-addressed updates, up to 10,000 files) paired with IDE LSP/PSI definitions to attach external signatures as **Context Pills** before `Explain` and `Ask` — cutting out-of-context guessing. Includes **Adaptive Slides**, **Line-Mapped Walkthrough**, **Cross-File Trace Flow** sequence diagrams, a compact auto-syncing **AI Dock**, customizable built-in prompts, dynamic model discovery, and a separate **stepped Effort switch**.
- **Explore Codebase & Repo Awareness (Beyond Diffs)**: Dedicated **Explore** tab with auto-detected entry points, **Architectural Tours**, **Task Locator**, **Living Codebase Map**, **Copy Mentor Questions**, inline **External Callers Outside This Diff** blast radius, and a **0-Token Doc Drift** checker for `AGENTS.md`, `CLAUDE.md`, and `docs/`.
- **Closed Agent Review Loop & Persistence**: Per-session SQLite-backed inline notes with IDE gutter markers, bidirectional OS clipboard bridge, tab restart recovery, focused AI agent fix prompts, separate verification reviews with side-by-side **Version Comparison** & delta summaries, and 1-click **PR Review Digest** export.
- **Trust, Privacy & Zero-Setup Onboarding**: Open source, runs strictly on `127.0.0.1` with zero telemetry and automatic Secret Guard; **1-Click Demo Review**, **Command Palette (`Cmd/Ctrl+K`)**, **Setup Doctor**, editorial Light/Dark themes with **5 accent palettes**, **Ignore Whitespace (`-w`)**, and live working-tree change detection.
- **Pluggable analysis strategies**:
  - `digest-ai` (default): Language-agnostic diff analysis (single-pass synthesis for compact diffs; parallel map batches for large diffs).
  - `ast-hybrid`: Extracts Rust/TypeScript/JavaScript symbols & imports locally via `tree-sitter` for verified static dependency edges.
  - `none`: Instant zero-token offline grouping by repository and file role.
- **Official IDE extensions & headless mode**: **VS Code / Cursor / Windsurf** extension and **JetBrains IDE** plugin backed by `revbook serve --headless --json --exit-on-stdin-eof` and `/api/v1/health`.

## Prerequisites

- **Rust** `>= 1.88` (2024 edition)
- **Node.js** `>= 20` and **pnpm** (to build the web UI embedded in the binary)
- **Git**
- Optional AI CLI providers (for `digest-ai` / `ast-hybrid` / Explain): `claude`, `codex`, `agy`, or GitHub `copilot`
- Optional PR metadata CLIs (for `revbook pr`): `gh` or `glab`

## Install

Prebuilt binaries (Linux x86_64/aarch64 glibc & static musl, macOS Intel/Apple Silicon, Windows x86_64)
are attached to each [GitHub Release](https://github.com/revbook-dev/revbook/releases) together with `.sha256` checksums.

```bash
# Quick install on Linux & macOS (downloads & verifies the latest GitHub Release)
curl -fsSL https://raw.githubusercontent.com/revbook-dev/revbook/main/scripts/install.sh | sh

# Upgrade an existing installation in place (Linux, macOS & Windows)
revbook upgrade
```

```powershell
# Quick install on Windows (PowerShell)
irm https://raw.githubusercontent.com/revbook-dev/revbook/main/scripts/install.ps1 | iex
```

**IDE Extensions:**
- **VS Code / Cursor / Windsurf**: Install from [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=revbook-dev.revbook) (includes bundled platform binaries where available).
- **JetBrains IDEs**: Install `RevBook` (`dev.revbook.jetbrains`) from JetBrains Marketplace or download the plugin `.zip` from [GitHub Releases](https://github.com/revbook-dev/revbook/releases).

Releases also ship `revbook-api.schema.json`, the JSON Schema for IDE-client wire types
(also available via `revbook schema`).

## Build From Source

```bash
# 1. Build the frontend bundle (embedded into the Rust binary)
pnpm --dir web install --frozen-lockfile
pnpm --dir web build

# 2. Build the release binary
cargo build --release -p revbook-cli

# Binary is ready at ./target/release/revbook
```

## Usage

```bash
# Launch the Start screen (pick repos, PRs, branches, exclude patterns)
revbook

# Review working tree or branch range
revbook --working-tree
revbook main..HEAD --spec ./DESIGN.md

# Multi-repo review with exclusions and offline grouping
revbook ./api:main..HEAD ./web:main..HEAD --exclude '*.snap' --strategy none -y

# Review GitHub PRs or GitLab MRs locally
revbook pr https://github.com/org/repo/pull/42

# Headless JSON handshake mode for IDE extensions
revbook serve --headless --json --exit-on-stdin-eof
```

## Configuration

Optional TOML configuration lives at `$XDG_CONFIG_HOME/revbook/config.toml` (or `~/.config/revbook/config.toml`):

```toml
default_strategy = "digest-ai"
default_provider = "auto"
editor_uri_template = "vscode://file/{abs_path}:{line}"
cli_timeout_secs = 300
bulk_line_threshold = 1500
custom_sensitive_globs = ["**/secrets/**"]
```

You can also place a `.gitignore`-syntax `.revbookignore` file at the root of any repository.

## Workspace Layout

| Crate | Purpose |
| --- | --- |
| `revbook-core` | Git diff collection, secret guard, bulk/generated noise detection, SQLite store, verifier, `lol_html` sanitizer |
| `revbook-ast` | `tree-sitter` symbol, static dependency graph, and code-folding extraction |
| `revbook-ai` | `claude` / `codex` / `agy` / GitHub `copilot` CLI passthrough adapters, `digest-ai` & `ast-hybrid` analyzers, customizable prompt catalog (`prompts.rs`), Explain generator |
| `revbook-server` | Loopback-only Axum HTTP/SSE server, CSRF/auth middleware, embedded UI (`embed-ui` feature) |
| `revbook-cli` | CLI binary (`revbook`, `pr`, `bench`, `serve`, `schema`, `upgrade`) |
| `web/` | React 19 + TypeScript + Vite + Tailwind web cockpit |

## Troubleshooting & FAQ

- **Do I need an AI CLI or API key?** No. Unified, Split, Connected Ribbon, Clean Reading, and 3-Way diffs, Review Notes, Walkthrough UI, the Demo Review sandbox, and Offline AST grouping (`--strategy none`) work locally with zero AI setup.
- **JetBrains says JCEF is unavailable:** RevBook's embedded cockpit requires a JetBrains Boot Runtime (JBR) compiled with JCEF. Run `Help | Find Action | Choose Boot Java Runtime for the IDE`, pick a JBR with JCEF, and restart.
- **IDE warns about CLI version drift:** Run `revbook upgrade` in your terminal (or use the in-app **Upgrade** button in the IDE sidebar/settings). On Windows, stop any running sidecar first — the IDE plugins do this automatically before upgrading.
- **Custom CLI binary path:** If `revbook` is not on your IDE's `PATH`, set `revbook.binaryPath` (VS Code) or `Settings -> Tools -> RevBook -> Binary path` (JetBrains).

## Documentation

- [Feature Guide](./docs/FEATURES.md) — Workflow-by-workflow guide to every RevBook feature and how it helps you review code.
- [Configuration & CLI Reference](./docs/CONFIGURATION.md) — `config.toml`, `.revbookignore`, Secret Guard, editor URI templates, and CLI subcommands.
- [Architecture Overview](./docs/ARCHITECTURE.md) — Workspace crate layout, data flow, 100% hunk coverage verifier, and local HTTP/SSE API.
- [Changelog](./CHANGELOG.md) — Release-by-release history of what's new.

## Contributing

Contributions are welcome! See [CONTRIBUTING.md](./CONTRIBUTING.md) for local setup, test commands, and release instructions, and please follow our [Code of Conduct](./CODE_OF_CONDUCT.md).

## Security

See [SECURITY.md](./SECURITY.md) for the local-only security model, secret-guard guarantees, and how to report vulnerabilities.

## License

Dual-licensed under either [MIT](./LICENSE-MIT) or [Apache-2.0](./LICENSE-APACHE), at your option.
