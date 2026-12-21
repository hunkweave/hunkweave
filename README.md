# hunkweave

Story-driven local code review across single or multi-repository diffs, pull requests, and design specs.

`hunkweave` parses every changed hunk deterministically in Rust, automatically folds generated/bulk noise, guards sensitive files from ever leaving your machine, and weaves the review into ordered chapters and multi-view dependency maps rendered in a single-binary local web cockpit.

## Features

- **100% hunk coverage guarantee**: Every non-excluded hunk is deterministically indexed by stable content hash and verified against the generated review plan — nothing is silently dropped.
- **Focused Review Mode**: Walk through large reviews one file at a time (`Start Review` / `Continue Review` / `Pause Review`) with separated all-files and unreviewed-only navigation, auto-advance on file approval, and quick file-tree jumping.
- **5 Diff View Modes + IDE File Minimap**: Switch between **Unified**, **Split**, **Word-level**, JetBrains-style **Connected Ribbon** (with symmetrical unchanged-region folding), and **3-Way Diff**, paired with a global toggle for an Overview Ruler or Code Minimap across all modes.
- **Multi-repository & PR support**: Review combinations like `./api:main..HEAD ./web:main..HEAD` or GitHub/GitLab PRs (`hunkweave pr ...`) in one unified story.
- **Multi-view System Map & Live Workflow DAG**: Switch between **Story Flow**, **Architecture Graph** (with Focus Selected filtering), **Swimlanes**, and **Dependency Table**, while tracking analysis progress in a GitHub Actions–style interactive DAG with parallel stage visibility and click-to-inspect step logs.
- **Pluggable analysis strategies**:
  - `digest-ai` (default): Language-agnostic diff analysis (single-pass direct synthesis up to 25 files / 120 KB; parallel low-effort map batches + synthesis for massive diffs).
  - `ast-hybrid`: Extracts Rust/TypeScript/JavaScript symbols & imports locally via `tree-sitter` to build verified static dependency edges in a single bounded prompt.
  - `none`: Instant zero-token offline grouping by repository and file role.
- **Interactive AI Assistance**: Use **Explain Selection** to generate Markdown walkthroughs, Mermaid diagrams, or sandboxed interactive widgets; open the on-demand **File Summary** drawer; or ask questions in context-aware **Ask** chat powered by warm CLI sessions.
- **Dark Mode + Live IDE Theme Sync**: Choose `Auto`, `Light`, or `Dark` in Settings (Start page or Cockpit) with `github-dark` syntax highlighting, dark System Map, and automatic theme synchronization in VS Code and JetBrains IDEs.
- **Live Change Detection & Noise Controls**: Toggle **Ignore Whitespace (`-w`)** on the fly, render Mermaid diagrams inside Markdown file previews, and refresh immediately when on-disk working-tree files change.
- **Review persistence & fix verification**: Sticky review checkboxes and inline notes tracked in SQLite (`~/.local/share/hunkweave/state.db`), exportable to Markdown or structured AI agent prompts. Copy a focused prompt for an individual note into your selected CLI, then preview and start a separate verification review when fixes are ready; compare and jump directly to related verification hunks, explicitly mark notes verified, and navigate between linked versions without changing either code snapshot.
- **IDE extensions & headless mode**: Official **VS Code / Cursor / Windsurf** extension and **JetBrains IDE** plugin backed by `hunkweave serve --headless --json --exit-on-stdin-eof` and `/api/v1/health`.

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

# Upgrade an existing installation in place (Linux & macOS)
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
| `hunkweave-ast` | `tree-sitter` symbol & static dependency graph extraction |
| `hunkweave-ai` | `claude` / `codex` / `agy` / GitHub `copilot` CLI passthrough adapters, `digest-ai` & `ast-hybrid` analyzers, Explain generator |
| `hunkweave-server` | Loopback-only Axum HTTP/SSE server, CSRF/auth middleware, embedded UI (`embed-ui` feature) |
| `hunkweave-cli` | CLI binary (`hunkweave`, `pr`, `bench`, `serve`) |
| `web/` | React 19 + TypeScript + Vite + Tailwind web cockpit |

## Documentation

- [Configuration & CLI Reference](./docs/CONFIGURATION.md) — `config.toml`, `.hunkweaveignore`, Secret Guard, editor URI templates, and CLI subcommands.
- [Architecture Overview](./docs/ARCHITECTURE.md) — Workspace crate layout, data flow, 100% hunk coverage verifier, and local HTTP/SSE API.

## Contributing

Contributions are welcome! See [CONTRIBUTING.md](./CONTRIBUTING.md) for local setup, test commands, and release instructions, and please follow our [Code of Conduct](./CODE_OF_CONDUCT.md).

## Security

See [SECURITY.md](./SECURITY.md) for the local-only security model, secret-guard guarantees, and how to report vulnerabilities.

## License

Dual-licensed under either [MIT](./LICENSE-MIT) or [Apache-2.0](./LICENSE-APACHE), at your option.
