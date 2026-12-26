# Contributing to hunkweave

Thank you for your interest in contributing to `hunkweave`!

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
   cargo test -p hunkweave-server --features schemars --test schema
   ```

## Headless IDE / Server Work

If you are working only on the Rust server or CLI API without rebuilding `web/dist`, you can check the headless server build with:

```bash
cargo check -p hunkweave-server --no-default-features
```

## Pull Request Checklist

- All existing tests pass (`cargo test --workspace` and `pnpm --dir web test`), and new behavior includes targeted tests.
- `cargo clippy --workspace --all-targets -- -D warnings` passes cleanly.
- `pnpm --dir web check` and `pnpm --dir web build` pass cleanly.
- Do not introduce new runtime dependencies or disable any Secret Guard, Host/CSRF, or iframe sandbox invariants.

## Releasing

1. Update `CHANGELOG.md` with a `## [X.Y.Z]` section (used directly as the GitHub Release notes when tagging).
2. Bump `version` in `[workspace.package]` in `Cargo.toml`; run `cargo check` to update `Cargo.lock`.
3. Regenerate the API schema if wire types changed:
   `cargo run -p hunkweave-cli -- schema --out schemas/hunkweave-api.schema.json`.
4. Merge to `main`, then tag and push: `git tag vX.Y.Z && git push origin vX.Y.Z`.
5. `.github/workflows/release.yml` builds all seven targets (including static Linux musl builds), publishes
   the GitHub Release, and on stable tags (no `-` suffix) updates `hunkweave/homebrew-tap` (when `HOMEBREW_TAP_TOKEN`
   is set) and `hunkweave-bin` on the AUR (when `AUR_SSH_PRIVATE_KEY` is set).
   Run the workflow manually (`workflow_dispatch`) to dry-run the builds without releasing.

## License

By contributing, you agree that your contributions will be dual-licensed under `MIT OR Apache-2.0`.
