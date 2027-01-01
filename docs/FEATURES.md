# Feature Guide

Modern AI tools generate code faster than ever — the bottleneck is now **reading, understanding, and trusting every change**. **revbook** helps developers review diffs thoroughly, understand unfamiliar code without getting lost, and stay aware of how their codebase evolves — all locally on your machine.

> **Looking for setup flags or config keys?** See [Configuration & CLI Reference](./CONFIGURATION.md).
> **Want to see what changed in each version?** See the [Changelog](../CHANGELOG.md).

**Watch the walkthrough:** [RevBook Walkthrough on YouTube](https://youtu.be/q1IPtE_tTWU)

---

## 1. Reviewing Diffs Faster & Deeper

- **Story Chapters with 100% Hunk Coverage**: Large diffs are organized into ordered chapters by purpose instead of a flat alphabetical file list. Every non-excluded hunk is deterministically indexed and verified — nothing is silently skipped.
- **5 Diff View Modes**: Switch instantly using toolbar icons between **Unified**, **Split**, **Connected Ribbon** (with symmetrical folding of unchanged regions), **Clean Reading**, and **3-Way Diff** (`Base | Result | HEAD`).
- **Focused Review Mode**: Step through large reviews one file at a time (`Start Review` / `Continue Review` / `Pause Review`) with separated all-files and double-arrow unreviewed-only navigation, auto-advance on file approval, inline verification checkpoints, reset-progress & close-and-delete review controls, and quick file-tree jumping.
- **Commit Range Picker & Mid-Review Context**: Browse and select commit ranges dynamically (alongside direct custom input), and add additional files or context mid-review without starting over.
- **Sticky Real-Code File Minimap & Overview Ruler**: Keep your place in long files with a sticky per-file minimap showing real code alongside a compact overview ruler across all diff modes.
- **Automatic Noise Folding**: Lockfiles, generated files, and oversized bulk diffs are folded automatically so you stay focused on meaningful logic.
- **Include / Exclude Filters & Ignore Whitespace (`-w`)**: Filter files interactively inside a review (including `!negation` rules and per-file `Only` / `Exclude` controls), and toggle whitespace-only diff filtering on demand.
- **Live Working-Tree Change Detection**: RevBook watches disk changes and shows a subtle refresh banner whenever reviewed files are updated while you work.

### Demo: The Story First (System Map, Decisions, Drift Alerts & Checkpoints)

https://github.com/user-attachments/assets/1a139e38-a617-40b9-86d2-addf17654f8e

### Demo: Through the Diff (5 Modes, Connected Ribbon & Focus Mode)

https://github.com/user-attachments/assets/decb1ca6-f308-48a7-a141-96a1f5e0508f

---

## 2. Native IDE Code Intelligence

Inside VS Code and JetBrains IDEs, RevBook bridges directly into your IDE's language analyzer so reviewing diffs feels native:

- **Live Diagnostics & Unused-Symbol Dimming**: Syntax and semantic diagnostics (including unopened files via JetBrains PSI and lazy VS Code LSP wake-up) plus unused-symbol dimming render directly inside RevBook diffs alongside wavy underlines.
- **Smart Hover Documentation**: Contextual hover popovers over any symbol in any diff mode with formatted documentation, type signatures, clickable external docs links, direct source links, and type-aware actions (e.g., skipping `Peek Def` when already on a definition).
- **Full-Struct Syntax-Highlighted Peek Definition**: Inspect complete definitions (including Rust attributes/macros and long structs) inline with height toggles and truncation footers without losing your place.
- **Hybrid Usages & Go to Definition**: Explore references in an inline peek that pops cleanly into a bottom drawer or right-side dock, and jump straight to declarations — including standard library and dependency sources.
- **Collapsible Code Blocks**: Expand and collapse functions, classes, and control-flow blocks (`if`, `for`, `match`, etc.) directly inside the diff viewer.

### Demo: Inside the IDE (Hover Docs, Peek Def, Usages & Go to Def)

https://github.com/user-attachments/assets/a359c860-dbb8-418c-9b3c-abbea5775e51

---

## 3. AI Understanding & Explanations (Optional)

Everything in Sections 1 and 2 works **100% offline with zero AI setup** (`--strategy none`). When you want deeper help, connect any local AI CLI (`claude`, `codex`, `agy`, or GitHub `copilot`):

- **Cross-File Context Hydration (`Context Pills`)**: Before `Explain` or `Ask` runs, RevBook combines IDE LSP/PSI definitions with the local SQLite/AST index and automatically attaches referenced external signatures and docstrings as compact Context Pills — reducing out-of-context AI guesses while respecting Secret Guard exclusions.
- **Adaptive Slides Explainer**: Turn complex functions or selected code chunks into interactive, slide-by-slide visual explanations so you can grasp intent, inputs, outputs, and edge cases quickly.
- **Line-Mapped Full-File Walkthrough & Cross-File Trace Flow**: Open a syntax-highlighted walkthrough synced side by side with code lines, or run **Trace flow** to generate a multi-file Mermaid sequence diagram tracing execution across the codebase.
- **Compact Auto-Syncing AI Dock**: One docked, resizable panel with consistent tabs for **File Summary**, **Walkthrough**, **Explain Selection** (Markdown, Mermaid diagrams, and sandboxed interactive visuals), and context-aware **Ask** chat powered by warm streaming CLI sessions. Automatically follows the active file in Focus Mode and prioritizes reading space over chrome.
- **Dynamic Model Discovery & Stepped Effort Switch**: Live model discovery across `claude`, `codex`, `copilot`, and `agy` with zero hardcoded lists, paired with a separate multi-step **Effort** switch across Start, Settings, and AI Dock.
- **Customizable Built-in Prompts**: View, override, or reset any built-in AI prompt directly from **Settings** (or via `[prompts]` in `config.toml`) to match your team's style and depth preference.
- **Fail-Fast CLI Login Detection**: If an AI CLI needs authentication, RevBook stops immediately and shows an actionable banner with a copyable login command, provider switch, and retry.

### Demo: When Code Gets Dense (AI Dock, Walkthrough, Slides & Built-in Prompts)

https://github.com/user-attachments/assets/10852df9-4427-48a6-9baa-0dd6518217c9

---

## 4. Staying Aware of Your Codebase

As projects grow and multiple AI changes land, it's easy to lose the big picture. RevBook helps you keep mental models up to date:

- **Multi-View System Map & Live Workflow DAG**: Explore changes across **Story Flow**, **Architecture Graph** (with Focus Selected filtering), **Swimlanes**, and **Dependency Table**, while tracking analysis progress stage by stage in an interactive workflow graph.
- **Persistent Incremental Codebase Index (SQLite + Tree-sitter + FTS5)**: Content-addressed (`blake3`) local indexing across up to 10,000 files (Rust/TS/JS via Tree-sitter plus Python/Go/Java/Kotlin/C/C++ structural extraction) powers fast offline lookup, Context Pills, blast radius, and exploration.
- **Explore Codebase Mode (Onboarding & Beyond Diffs)**: Switch to the **Explore** tab on the Start Screen to auto-detect entry points, generate guided **Architectural Tours**, locate relevant files for any task with **Task Locator**, and export **Copy Mentor Questions**.
- **External Blast Radius**: See `External Callers Outside This Diff` inline inside chapter briefs so you spot downstream impact before approving changes.
- **Living Codebase Map**: Visualize module heat, SQLite index status, and dependency relationships across your repository (with 1-click **Re-index**).
- **0-Token Doc Drift & Context Health**: Detect stale project guidance files (`AGENTS.md`, `CLAUDE.md`, `docs/`) deterministically without spending LLM tokens, and keep team docs aligned with your code.
- **Curated Editor Context & Context-Only Reviews**: Right-click files (saved or unsaved buffer) or selected lines in VS Code or JetBrains to attach them as review context — or start a review purely from curated context with persistent drafts and snapshot-preserving **Context version** forks.
- **Multi-Repository & PR Reviews**: Combine multiple local repositories (`./api:main..HEAD ./web:main..HEAD`) or GitHub/GitLab pull requests into one cohesive review story.

### Demo: Starting a Review (Multi-Repo, PRs, Secret Guard & Live Workflow)

https://github.com/user-attachments/assets/7ca1b9d9-84b3-4b18-b4a9-ecef17b619c2

### Demo: The Bigger Picture (Codebase Map, Context Health & Editor Context)

https://github.com/user-attachments/assets/f86b284c-b45a-47c7-87a6-cbda6592ca41

---

## 5. Fixing, Verifying & Exporting

- **Per-Session Review Notes & Native Gutter Markers**: Leave rich rendered inline notes persisted locally in SQLite and strictly isolated per review session (cloned cleanly on verification/context forks). Unresolved notes appear directly in your VS Code or JetBrains editor gutter with hover text and click-to-focus.
- **Tab Persistence & Bidirectional OS Clipboard**: Consistent dedicated review tabs across Start screen and sidebar navigation, automatic tab restoration on IDE restart, and full OS clipboard copy/cut/paste across Web, VS Code, and JetBrains JCEF.
- **Fix Verification Reviews & Version Comparison**: Copy a focused fix prompt for any unresolved note, let your agent apply fixes, then start a separate verification review without mutating the original snapshot. Review delta summaries and compare original/updated hunks and notes side by side via `origin_note_id`.
- **PR Review Digest & Markdown Export**: Export review notes to Markdown, structured AI agent prompts, or a 1-click paste-ready **PR Review Digest**.

### Demo: Catch, Fix, Verify (Gutter Notes, Verification Review & PR Digest)

https://github.com/user-attachments/assets/2c2c538f-aa3d-4030-8b94-bd1dc5bcc782

---

## 6. Productivity, Themes & Privacy

- **1-Click Demo Review**: Explore a full interactive sample review instantly with zero setup or repository selection.
- **Command Palette (`Cmd/Ctrl+K`)**: Jump to files, chapters, views, and actions from the keyboard.
- **Setup & Environment Doctor**: Check installed CLI version, Git, and AI provider readiness in one panel.
- **Open Source (MIT / Apache-2.0) & Local-Only Privacy**: Fully auditable open source, runs strictly on `127.0.0.1`, uses only your own local AI CLIs (no RevBook cloud or extra API keys), and automatically excludes sensitive files (`.env*`, private keys, credentials, and `custom_sensitive_globs`) from AI prompts, Explain, Context Hydration, and exports.
- **Editorial Hairline Design System**: Light, Dark, and `Auto` themes with 5 high-contrast accent palettes, custom in-DOM component kit (zero raw HTML controls or generic AI shimmer), and crisp context-aware actions (including Markdown render toggles).

### Demo: Ready Locally (Command-K, Setup Doctor, Dark Mode & Accents)

https://github.com/user-attachments/assets/0573fd68-aaee-40da-98e5-ce9e20fea5f1

---

## Further Reading

- [Configuration & CLI Reference](./CONFIGURATION.md) — `config.toml`, `.revbookignore`, Secret Guard, editor URIs, and CLI subcommands.
- [Architecture Overview](./ARCHITECTURE.md) — Workspace crate layout, data flow, 100% hunk coverage verifier, and local HTTP/SSE API.
- [Changelog](../CHANGELOG.md) — Release-by-release history of what's new.
- [Security Policy](../SECURITY.md) — Threat model, sandboxing, and reporting vulnerabilities.
