# Contributing to revbook

Thank you for your interest in contributing to `revbook`!

## Contribute Using RevBook

The fastest way to get oriented in this repository is with RevBook itself:

1. **Explore the architecture:** Run `revbook` (or open this repo in VS Code / JetBrains with the RevBook extension) and switch to the **Explore** tab to inspect auto-detected entry points, architectural tours, and module dependencies.
2. **Make your change and run checks:** Keep edits focused and run the targeted checks for the crate or package you touch.
3. **Self-review your PR:** Run `revbook --working-tree` (with `--strategy none` for instant offline AST grouping) to double-check every changed hunk, blast radius, and doc drift before opening a pull request.

## Good First Contribution Areas

| Area | What Lives Here | Good Starter Tasks |
| --- | --- | --- |
| `crates/revbook-ast/src/` | Tree-sitter & structural symbol/import extractors | Adding full Tree-sitter extractors (Python, Go, Java/Kotlin, etc.) |
| `crates/revbook-ai/src/prompts.rs` | Built-in AI prompt catalog & overrides | Adding reusable prompt presets (Security Audit, Performance Review) |
| `web/src/styles/` & `web/src/components/` | Wave 3 design system, filters & cockpit UI | Accent themes, quick filter presets & keyboard shortcut polish |
| `crates/revbook-cli/` & `editors/` | CLI flags, VS Code & JetBrains bridge | Ergonomics, small UX refinements & docs improvements |

## Development Setup

1. Install **Rust** (`>= 1.88`) and **Node.js** (`>= 20`) + **pnpm**.
2. Install web dependencies and build the embedded UI bundle:
   ```bash
   pnpm --dir web install --frozen-lockfile
   pnpm --dir web build
   ```
3. Run the Rust, Web, and IDE plugin checks:
   ```bash
   pnpm --dir web check
   pnpm --dir web test
   pnpm --dir editors/vscode run check
   pnpm --dir editors/vscode run test
   gradle -p editors/jetbrains test
   cargo clippy --workspace --all-targets -- -D warnings
   cargo test --workspace
   cargo test -p revbook-server --features schemars --test schema
   ```

## Headless IDE / Server Work

If you are working only on the Rust server or CLI API without rebuilding `web/dist`, you can check the headless server build with:

```bash
cargo check -p revbook-server --no-default-features
```

## Pull Request Checklist

- All existing tests pass (`cargo test --workspace` and `pnpm --dir web test`), and new behavior includes targeted tests.
- `cargo clippy --workspace --all-targets -- -D warnings` passes cleanly.
- `pnpm --dir web check` and `pnpm --dir web build` pass cleanly.
- Do not introduce new runtime dependencies or disable any Secret Guard, Host/CSRF, or iframe sandbox invariants.

## Releasing

1. Update documentation:
   - Update [`docs/FEATURES.md`](./docs/FEATURES.md) if user-facing features were added or changed, and [`docs/CONFIGURATION.md`](./docs/CONFIGURATION.md) if CLI flags or `config.toml` keys changed.
   - Add a user-facing `## [X.Y.Z]` section (no internal milestone IDs or code jargon; flat `- ` bullets and absolute GitHub URLs) to root [`CHANGELOG.md`](./CHANGELOG.md). It feeds GitHub Release notes, JetBrains `changeNotes`, and `editors/vscode/CHANGELOG.md` (copied automatically by `editors/vscode/scripts/sync-web.mjs`).
   - Refresh **What's New in X.Y.Z** in [`editors/vscode/README.md`](./editors/vscode/README.md) and [`editors/jetbrains/README.md`](./editors/jetbrains/README.md) (and `<description>` in `editors/jetbrains/src/main/resources/META-INF/plugin.xml` when major features are added).
2. Bump `X.Y.Z` across `Cargo.toml` (run `cargo check` to update `Cargo.lock`), `web/package.json`, `editors/vscode/package.json`, and `editors/jetbrains/gradle.properties`.
3. Regenerate the API schema if wire types changed:
   `cargo run -p revbook-cli -- schema --out schemas/revbook-api.schema.json`.
4. Merge to `main`, then tag and push: `git tag vX.Y.Z && git push origin vX.Y.Z`.
5. `.github/workflows/release.yml` builds all platform CLI binaries with SHA-256 checksums, publishes the GitHub Release, and publishes the VS Code / Open VSX `.vsix` packages and JetBrains Marketplace `.zip`.
   Run the workflow manually (`workflow_dispatch`) to dry-run the builds without releasing.

## License

By contributing, you agree that your contributions will be dual-licensed under `MIT OR Apache-2.0`.
