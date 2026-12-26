# Local Pre-Release Testing Guide

Run through this checklist before pushing tags or publishing a new release of the Hunkweave CLI, VS Code extension, or JetBrains plugin.

> **Important:** Both IDE plugins embed `web/dist` at build time and will fall back to an older `hunkweave` binary on `PATH` (or in the plugin cache) unless you explicitly point them at your locally built binary.

All commands below assume your working directory is the repository root (`hunkweave/`).

---

## 1. Automated Pre-Flight Checks

```bash
# Rust workspace + clippy + API schema freshness
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo test -p hunkweave-server --features schemars --test schema

# Web frontend
pnpm --dir web exec tsc --noEmit
pnpm --dir web test -- --run

# VS Code extension
pnpm --dir editors/vscode check
pnpm --dir editors/vscode test

# JetBrains plugin
gradle -p editors/jetbrains test verifyPluginProjectConfiguration compileKotlin
gradle -p editors/jetbrains verifyPlugin
```

*(Note: if `gradle` cannot resolve dependencies offline, run without `--offline` when connected.)*

---

## 2. Build the Web UI and Local CLI Binary

Build in this order because Cargo embeds `web/dist` and both IDE plugins copy from it:

```bash
# 1. Build the cockpit web bundle
pnpm --dir web build

# 2. Build the local CLI/server binary
cargo build --release -p hunkweave-cli
```

Your local binary is at:

```text
<repo-root>/target/release/hunkweave
```

### Isolate Test State (Optional)

To avoid modifying your real `~/.local/share/hunkweave/state.db`, set a temporary data directory when running the CLI standalone:

```bash
export XDG_DATA_HOME=/tmp/hunkweave-test-data
```

---

## 3. Create a Disposable Test Repo & Test the CLI

Run the helper script to create (or reset) a clean test git repository at `/tmp/hunkweave-test-repo`:

```bash
./scripts/setup-test-repo.sh
```

It sets up:
- **Staged edit:** `src/auth.ts` (for testing **Review Staged Changes**)
- **Unstaged edit:** `src/math.ts` (for Working Tree review, notes, IDE Hover / Go to Definition, and fix verification)
- **Untracked sensitive file:** `.env` (for confirming sensitive-file rejection)
- **Committed files:** `README.md`, `notes.md`

Now run the CLI against `/tmp/hunkweave-test-repo`:

```bash
# Interactive browser session
XDG_DATA_HOME=/tmp/hunkweave-test-data ./target/release/hunkweave /tmp/hunkweave-test-repo

# Verify headless IDE handshake JSON
printf '\n' | XDG_DATA_HOME=/tmp/hunkweave-test-data ./target/release/hunkweave serve --headless --json --exit-on-stdin-eof
```

Verify the headless command prints a single JSON handshake line containing `base_url`, `token`, `server_version`, and `api_version: 1`, then exits cleanly when stdin closes.

---

## 4. Test the VS Code Extension

Build the extension (syncs `web/dist` → `editors/vscode/media/web` and bundles `dist/extension.js`):

```bash
pnpm --dir editors/vscode build
```

### Option A: Extension Development Host (Recommended for Iterating)

1. Open `editors/vscode/` in VS Code and press **F5**, or run:
   ```bash
   code --extensionDevelopmentPath="$(pwd)/editors/vscode" /tmp/hunkweave-test-repo
   ```
2. In the Extension Development Host window, set:
   ```json
   "hunkweave.binaryPath": "<repo-root>/target/release/hunkweave"
   ```
3. Reload the window (or click **Restart Sidecar Server** in the Hunkweave Server view).
4. Check **Output → Hunkweave** to confirm it logs `[sidecar] starting .../target/release/hunkweave`.

### Option B: Pre-Publish VSIX Install (Run Once Before Publishing)

```bash
pnpm --dir editors/vscode package
code --install-extension editors/vscode/*.vsix --force
```

---

## 5. Test the JetBrains Plugin

### Option A: Sandboxed `runIde` (Recommended for Iterating)

```bash
# Syncs web/dist -> src/main/resources/web and launches a sandboxed IntelliJ 2024.3
gradle -p editors/jetbrains runIde
```

In the sandboxed IntelliJ window:

1. Open `/tmp/hunkweave-test-repo`.
2. Go to **Settings → Tools → Hunkweave** and set **Binary path** to `<repo-root>/target/release/hunkweave`.
3. Click **Restart** in the Hunkweave Tool Window and confirm the status bar/tool window shows the local server running.

### Option B: Pre-Publish `.zip` Install (Run Once Before Publishing)

```bash
gradle -p editors/jetbrains buildPlugin
```

In your regular IntelliJ instance: **Settings → Plugins → ⚙️ → Install Plugin from Disk…** and select `editors/jetbrains/build/distributions/hunkweave-jetbrains-*.zip`.

---

## 6. End-to-End Smoke-Test Checklist

Run this checklist in **both** VS Code and IntelliJ against a disposable git repo:

- [ ] **Sidecar lifecycle**: Stop → confirm actions fail cleanly (no crash/unhandled exception) and recent list updates → Start → Restart (no unexpected-exit error flash).
- [ ] **Multi-tab cockpit**: Open the Start Screen, start two distinct reviews, confirm each opens in its own tab, and verify switching tabs updates status-bar progress and gutter note markers.
- [ ] **Native VCS staged changes**: Stage a file → trigger **Review Staged Changes** (VS Code SCM title bar / JetBrains Local Changes or Git Staging menu) → confirm it opens a review without blocking commits.
- [ ] **Curated context & context forking**:
  - [ ] Right-click a file with unsaved edits → **Add File to Hunkweave Context** → test both buffer and saved choices → send to **New review** → reload tab to verify draft persistence → start a context-only review.
  - [ ] Confirm folder items cannot be added as file context in Explorer/Project View.
  - [ ] Select lines in an editor → **Add Selection to Hunkweave Context** → send to **Existing review** → verify the preview dialog opens, lists files/context items, and creates a separate review without mutating the source review.
  - [ ] Confirm sensitive files (e.g., `.env`) are rejected.
- [ ] **Review notes, gutter markers & fix verification**:
  - [ ] Add a note on a line → confirm the gutter marker and hover text appear in the native editor → click the marker to open and focus the note in the cockpit.
  - [ ] Open **Notes & Export** → copy a single-note fix prompt → edit the file on disk → **Preview verification** → **Start verification version**.
  - [ ] Use **View original**, **Compare original**, and **Compare** → verify hunk diff, single-line note matching, **Mark verified**, cross-review hunk jump, and `Escape` closing the modal without triggering cockpit shortcuts behind it.
- [ ] **Explain Selection → IDE Code Actions**: Trigger **Explain Selection** on a symbol → click **IDE Hover** and **Go to Definition** → verify the IDE jumps to the right file/line and triggers native hover/declaration.
- [ ] **Recent reviews management**: Search (confirm raw JSON keys like `repos` don't match), inline rename (`Escape` cancels), re-start the renamed review (confirm custom title survives), and delete via the inline two-step **Confirm delete** button.
- [ ] **Native IDE code intelligence**: Verify hover docs with links, syntax-highlighted **Peek Definition**, **Usages**, **Go to Definition** (including standard library/dependency sources), and collapsible code blocks across all 5 diff modes (Unified, Split, Connected Ribbon, Clean Reading, 3-Way).
- [ ] **AI Dock, Slides & Walkthrough**: Open the resizable **AI Dock** manually without auto-starting a run, generate an **Adaptive Slides Explainer** on a function or selection, and verify the Shiki-highlighted line-mapped **Full-File Walkthrough**.
- [ ] **Codebase awareness & prompts**: Open **Living Codebase Map**, **Context Health**, and **Built-in Prompts** (test overriding a prompt and resetting it to default).
- [ ] **Launch UX & themes**: Open the **1-Click Demo Review**, test the **`Cmd/Ctrl+K` Command Palette**, **Setup & Environment Doctor**, **PR Review Digest** export, and switching `Auto / Light / Dark` + accent palettes.

---

## 7. Cleanup Before Pushing / Publishing

- Clear any temporary `hunkweave.binaryPath` / JetBrains **Binary path** override in your personal IDE settings once the new CLI release is published.
- Uninstall any temporary local `.vsix` / `.zip` install if switching back to the marketplace build.
- Remove the disposable test repo and isolated test data:
  ```bash
  rm -rf /tmp/hunkweave-test-repo /tmp/hunkweave-test-data
  ```
- Run `git status` and `git diff --stat` to confirm no build outputs (`web/dist`, `editors/vscode/*.vsix`, `editors/jetbrains/build/`) or local IDE files (`.run/`, `.intellijPlatform/`) are untracked or committed.
