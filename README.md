# hunkweave

[![CI](https://github.com/hunkweave/hunkweave/actions/workflows/ci.yml/badge.svg)](https://github.com/hunkweave/hunkweave/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/hunkweave/hunkweave)](https://github.com/hunkweave/hunkweave/releases)
[![License: MIT OR Apache-2.0](https://img.shields.io/badge/license-MIT%20OR%20Apache--2.0-blue.svg)](./LICENSE-MIT)
[![VS Code Marketplace](https://img.shields.io/visual-studio-marketplace/v/hunkweave.hunkweave?label=VS%20Code)](https://marketplace.visualstudio.com/items?itemName=hunkweave.hunkweave)

Story-driven local code review across single or multi-repository diffs, pull requests, and design specs.

Modern AI tools write code faster than ever — the real bottleneck is **understanding and reviewing it**. `hunkweave` parses every changed hunk deterministically in Rust, automatically folds generated/bulk noise, guards sensitive files from ever leaving your machine, and weaves the review into ordered chapters, native code intelligence, and multi-view dependency maps in a single-binary local cockpit.

[![Watch the Hunkweave 0.3.0 Tour](https://img.youtube.com/vi/q1IPtE_tTWU/maxresdefault.jpg)](https://youtu.be/q1IPtE_tTWU)

*Watch the [3-minute walkthrough on YouTube](https://youtu.be/q1IPtE_tTWU) — or explore individual feature demos in the [Feature Guide](./docs/FEATURES.md).*

## Features

See the full [Feature Guide](./docs/FEATURES.md) for how each feature fits into your review workflow.

- **100% hunk coverage & Focused Review Mode**: Every non-excluded hunk is deterministically indexed and verified, with a one-file-at-a-time focus flow, verification checkpoints, and auto-advance on approval.
- **5 Diff View Modes + Sticky Real-Code Minimap**: Switch between **Unified**, **Split**, **Connected Ribbon**, **Clean Reading**, and **3-Way Diff**, paired with a sticky real-code minimap and overview ruler.
- **Native IDE Code Intelligence**: Hover documentation with external and source links, syntax-highlighted **Peek Definition**, **Usages**, **Go to Definition** (including standard library and dependency sources), and collapsible code blocks across all diff modes.
- **Interactive AI Understanding (Optional)**: **Adaptive Slides Explainer**, line-mapped **Full-File Walkthrough** (Shiki-highlighted), unified resizable **AI Dock** (File Summary, Explain, Ask chat), and **Customizable Built-in Prompts** — or run 100% offline with `--strategy none`.
- **Codebase Awareness & Curated Context**: Multi-view **System Map**, **Living Codebase Map**, **Context Health** (spotting stale `AGENTS.md` / `CLAUDE.md` / `docs/`), **Curated Editor Context & Context-Only Reviews**, plus multi-repo and GitHub/GitLab PR reviews.
- **Review Persistence, Fix Verification & Export**: SQLite-backed inline notes with IDE gutter markers, focused fix prompts, separate verification reviews with side-by-side **Version Comparison**, and 1-click **PR Review Digest** export.
- **Zero-Setup Onboarding & Themes**: **1-Click Demo Review**, **Command Palette (`Cmd/Ctrl+K`)**, **Setup & Environment Doctor**, `Auto / Light / Dark` themes with **5 high-contrast accent palettes**, live IDE theme sync, **Ignore Whitespace (`-w`)**, and live working-tree change detection.
- **Pluggable analysis strategies**:
  - `digest-ai` (default): Language-agnostic diff analysis (single-pass synthesis for compact diffs; parallel map batches for large diffs).
  - `ast-hybrid`: Extracts Rust/TypeScript/JavaScript symbols & imports locally via `tree-sitter` for verified static dependency edges.
  - `none`: Instant zero-token offline grouping by repository and file role.
- **Official IDE extensions & headless mode**: **VS Code / Cursor / Windsurf** extension and **JetBrains IDE** plugin backed by `hunkweave serve --headless --json --exit-on-stdin-eof` and `/api/v1/health`.

## Prerequisites

- **Rust** `>= 1.88` (2024 edition)
- **Node.js** `>= 20` and **pnpm** (to build the web UI embedded in the binary)
- **Git**
- Optional AI CLI providers (for `digest-ai` / `ast-hybrid` / Explain): `claude`, `codex`, `agy`, or GitHub `copilot`
- Optional PR metadata CLIs (for `hunkweave pr`): `gh` or `glab`

## Install

Prebuilt binaries (Linux x86_64/aarch64 glibc & static musl, macOS Intel/Apple Silicon, Windows x86_64)
are attached to each [GitHub Release](https://github.com/hunkweave/hunkweave/releases) together with `.sha256` checksums.

```bash
# Quick install on Linux & macOS (downloads & verifies the latest GitHub Release)
curl -fsSL https://raw.githubusercontent.com/hunkweave/hunkweave/main/scripts/install.sh | sh

# Upgrade an existing installation in place (Linux, macOS & Windows)
hunkweave upgrade
```

```powershell
# Quick install on Windows (PowerShell)
irm https://raw.githubusercontent.com/hunkweave/hunkweave/main/scripts/install.ps1 | iex
```

**IDE Extensions:**
- **VS Code / Cursor / Windsurf**: Install from [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=hunkweave.hunkweave) (includes bundled platform binaries where available).
- **JetBrains IDEs**: Install `Hunkweave` (`dev.hunkweave.jetbrains`) from JetBrains Marketplace or download the plugin `.zip` from [GitHub Releases](https://github.com/hunkweave/hunkweave/releases).

Releases also ship `hunkweave-api.schema.json`, the JSON Schema for IDE-client wire types
(also available via `hunkweave schema`).

## Build From Source

```bash
# 1. Build the frontend bundle (embedded into the Rust binary)
pnpm --dir web install --frozen-lockfile
pnpm --dir web build

# 2. Build the release binary
cargo build --release -p hunkweave-cli

# Binary is ready at ./target/release/hunkweave
```

## Usage

```bash
# Launch the Start screen (pick repos, PRs, branches, exclude patterns)
hunkweave

# Review working tree or branch range
hunkweave --working-tree
hunkweave main..HEAD --spec ./DESIGN.md

# Multi-repo review with exclusions and offline grouping
hunkweave ./api:main..HEAD ./web:main..HEAD --exclude '*.snap' --strategy none -y

# Review GitHub PRs or GitLab MRs locally
hunkweave pr https://github.com/org/repo/pull/42

# Headless JSON handshake mode for IDE extensions
hunkweave serve --headless --json --exit-on-stdin-eof
```

## Configuration

Optional TOML configuration lives at `$XDG_CONFIG_HOME/hunkweave/config.toml` (or `~/.config/hunkweave/config.toml`):

```toml
default_strategy = "digest-ai"
default_provider = "auto"
editor_uri_template = "vscode://file/{abs_path}:{line}"
cli_timeout_secs = 300
bulk_line_threshold = 1500
custom_sensitive_globs = ["**/secrets/**"]
```

You can also place a `.gitignore`-syntax `.hunkweaveignore` file at the root of any repository.

## Workspace Layout

| Crate | Purpose |
| --- | --- |
| `hunkweave-core` | Git diff collection, secret guard, bulk/generated noise detection, SQLite store, verifier, `lol_html` sanitizer |
| `hunkweave-ast` | `tree-sitter` symbol, static dependency graph, and code-folding extraction |
| `hunkweave-ai` | `claude` / `codex` / `agy` / GitHub `copilot` CLI passthrough adapters, `digest-ai` & `ast-hybrid` analyzers, customizable prompt catalog (`prompts.rs`), Explain generator |
| `hunkweave-server` | Loopback-only Axum HTTP/SSE server, CSRF/auth middleware, embedded UI (`embed-ui` feature) |
| `hunkweave-cli` | CLI binary (`hunkweave`, `pr`, `bench`, `serve`, `schema`, `upgrade`) |
| `web/` | React 19 + TypeScript + Vite + Tailwind web cockpit |

## Troubleshooting & FAQ

- **Do I need an AI CLI or API key?** No. Unified, Split, Connected Ribbon, Clean Reading, and 3-Way diffs, Review Notes, Walkthrough UI, the Demo Review sandbox, and Offline AST grouping (`--strategy none`) work locally with zero AI setup.
- **JetBrains says JCEF is unavailable:** Hunkweave's embedded cockpit requires a JetBrains Boot Runtime (JBR) compiled with JCEF. Run `Help | Find Action | Choose Boot Java Runtime for the IDE`, pick a JBR with JCEF, and restart.
- **IDE warns about CLI version drift:** Run `hunkweave upgrade` in your terminal (or use the in-app **Upgrade** button in the IDE sidebar/settings). On Windows, stop any running sidecar first — the IDE plugins do this automatically before upgrading.
- **Custom CLI binary path:** If `hunkweave` is not on your IDE's `PATH`, set `hunkweave.binaryPath` (VS Code) or `Settings -> Tools -> Hunkweave -> Binary path` (JetBrains).

## Documentation

- [Feature Guide](./docs/FEATURES.md) — Workflow-by-workflow guide to every Hunkweave feature and how it helps you review code.
- [Configuration & CLI Reference](./docs/CONFIGURATION.md) — `config.toml`, `.hunkweaveignore`, Secret Guard, editor URI templates, and CLI subcommands.
- [Architecture Overview](./docs/ARCHITECTURE.md) — Workspace crate layout, data flow, 100% hunk coverage verifier, and local HTTP/SSE API.
- [Changelog](./CHANGELOG.md) — Release-by-release history of what's new.

## Contributing

Contributions are welcome! See [CONTRIBUTING.md](./CONTRIBUTING.md) for local setup, test commands, and release instructions, and please follow our [Code of Conduct](./CODE_OF_CONDUCT.md).

## Security

See [SECURITY.md](./SECURITY.md) for the local-only security model, secret-guard guarantees, and how to report vulnerabilities.

## License

Dual-licensed under either [MIT](./LICENSE-MIT) or [Apache-2.0](./LICENSE-APACHE), at your option.
