## Summary

<!-- Briefly describe what this PR changes and why. -->

## Linked Issue

<!-- e.g. Fixes #123 -->

## How Tested

<!-- Describe the manual checks or test scenarios you ran. -->

## Checklist

- [ ] `pnpm --dir web check` passes
- [ ] `pnpm --dir web test` passes
- [ ] `pnpm --dir web build` passes (required when `web/` changed since the UI is embedded)
- [ ] `cargo clippy --workspace --all-targets -- -D warnings` passes
- [ ] `cargo test --workspace` passes
- [ ] Secret Guard, Host/Origin/CSRF checks, and iframe sandbox invariants are preserved
- [ ] New behavior includes targeted tests and updated docs/schema (`schemas/hunkweave-api.schema.json`) if applicable
