# Feature Guide

Modern AI tools generate code faster than ever — the bottleneck is now **reading, understanding, and trusting every change**. **hunkweave** helps developers review diffs thoroughly, understand unfamiliar code without getting lost, and stay aware of how their codebase evolves — all locally on your machine.

> **Looking for setup flags or config keys?** See [Configuration & CLI Reference](./CONFIGURATION.md).
> **Want to see what changed in each version?** See the [Changelog](../CHANGELOG.md).

**Watch the full 3-minute walkthrough:** [Hunkweave v0.3.0 Tour on YouTube](https://youtu.be/q1IPtE_tTWU)

---

## 1. Reviewing Diffs Faster & Deeper

- **Story Chapters with 100% Hunk Coverage**: Large diffs are organized into ordered chapters by purpose instead of a flat alphabetical file list. Every non-excluded hunk is deterministically indexed and verified — nothing is silently skipped.
- **5 Diff View Modes**: Switch instantly using toolbar icons between **Unified**, **Split**, **Connected Ribbon** (with symmetrical folding of unchanged regions), **Clean Reading**, and **3-Way Diff** (`Base | Result | HEAD`).
- **Focused Review Mode**: Step through large reviews one file at a time (`Start Review` / `Continue Review` / `Pause Review`) with separated all-files and unreviewed-only navigation, auto-advance on file approval, inline verification checkpoints, and quick file-tree jumping.
- **Sticky Real-Code File Minimap & Overview Ruler**: Keep your place in long files with a sticky per-file minimap showing real code alongside a compact overview ruler across all diff modes.
- **Automatic Noise Folding**: Lockfiles, generated files, and oversized bulk diffs are folded automatically so you stay focused on meaningful logic.
- **Include / Exclude Filters & Ignore Whitespace (`-w`)**: Filter files interactively inside a review (including `!negation` rules and per-file `Only` / `Exclude` controls), and toggle whitespace-only diff filtering on demand.
- **Live Working-Tree Change Detection**: Hunkweave watches disk changes and shows a subtle refresh banner whenever reviewed files are updated while you work.

### Demo: The Story First (System Map, Decisions, Drift Alerts & Checkpoints)

https://github.com/user-attachments/assets/1a139e38-a617-40b9-86d2-addf17654f8e

### Demo: Through the Diff (5 Modes, Connected Ribbon & Focus Mode)

https://github.com/user-attachments/assets/decb1ca6-f308-48a7-a141-96a1f5e0508f

---

## 2. Native IDE Code Intelligence

Inside VS Code and JetBrains IDEs, Hunkweave bridges directly into your IDE's language analyzer so reviewing diffs feels native:

- **Hover Documentation**: Hover over any symbol in any diff mode to view formatted documentation, type signatures, clickable external docs links, and direct source links.
- **Syntax-Highlighted Peek Definition**: Inspect definitions inline without losing your place in the diff.
- **Usages & Go to Definition**: Jump straight to symbol usages or declarations — including standard library and dependency sources.
- **Collapsible Code Blocks**: Expand and collapse functions, classes, and control-flow blocks (`if`, `for`, `match`, etc.) directly inside the diff viewer.

### Demo: Inside the IDE (Hover Docs, Peek Def, Usages & Go to Def)

https://github.com/user-attachments/assets/a359c860-dbb8-418c-9b3c-abbea5775e51

---

## 3. AI Understanding & Explanations (Optional)

Everything in Sections 1 and 2 works **100% offline with zero AI setup** (`--strategy none`). When you want deeper help, connect any local AI CLI (`claude`, `codex`, `agy`, or GitHub `copilot`):

- **Adaptive Slides Explainer**: Turn complex functions or selected code chunks into interactive, slide-by-slide visual explanations so you can grasp intent, inputs, outputs, and edge cases quickly.
- **Line-Mapped Full-File Walkthrough**: Open a syntax-highlighted walkthrough synced side by side with code lines — useful for understanding entire files, not just diffs.
- **Unified Resizable AI Dock**: One docked, resizable panel for **File Summary**, **Walkthrough**, **Explain Selection** (Markdown, Mermaid diagrams, and sandboxed interactive visuals), and context-aware **Ask** chat powered by warm CLI sessions.
- **Customizable Built-in Prompts**: View, override, or reset any built-in AI prompt directly from **Settings** (or via `[prompts]` in `config.toml`) to match your team's style and depth preference.
- **Fail-Fast CLI Login Detection**: If an AI CLI needs authentication, Hunkweave stops immediately and shows an actionable banner with a copyable login command, provider switch, and retry.

### Demo: When Code Gets Dense (AI Dock, Walkthrough, Slides & Built-in Prompts)

https://github.com/user-attachments/assets/10852df9-4427-48a6-9baa-0dd6518217c9

---

## 4. Staying Aware of Your Codebase

As projects grow and multiple AI changes land, it's easy to lose the big picture. Hunkweave helps you keep mental models up to date:

- **Multi-View System Map & Live Workflow DAG**: Explore changes across **Story Flow**, **Architecture Graph** (with Focus Selected filtering), **Swimlanes**, and **Dependency Table**, while tracking analysis progress stage by stage in an interactive workflow graph.
- **Living Codebase Map**: Visualize module heat and dependency relationships across your repository.
- **Context Health**: Spot stale project guidance files (such as `AGENTS.md`, `CLAUDE.md`, and `docs/`) so AI assistants stay aligned with the actual codebase.
- **Curated Editor Context & Context-Only Reviews**: Right-click files (saved or unsaved buffer) or selected lines in VS Code or JetBrains to attach them as review context — or start a review purely from curated context with persistent drafts and snapshot-preserving **Context version** forks.
- **Multi-Repository & PR Reviews**: Combine multiple local repositories (`./api:main..HEAD ./web:main..HEAD`) or GitHub/GitLab pull requests into one cohesive review story.

### Demo: Starting a Review (Multi-Repo, PRs, Secret Guard & Live Workflow)

https://github.com/user-attachments/assets/7ca1b9d9-84b3-4b18-b4a9-ecef17b619c2

### Demo: The Bigger Picture (Codebase Map, Context Health & Editor Context)

https://github.com/user-attachments/assets/f86b284c-b45a-47c7-87a6-cbda6592ca41

---

## 5. Fixing, Verifying & Exporting

- **Persistent Review Notes & Native Gutter Markers**: Leave inline notes persisted locally in SQLite. Unresolved notes appear directly in your VS Code or JetBrains editor gutter with hover text and click-to-focus.
- **Fix Verification Reviews & Version Comparison**: Copy a focused fix prompt for any unresolved note, let your agent apply fixes, then start a separate verification review without mutating the original snapshot. Compare original and updated hunks/notes side by side, mark notes verified, and jump across linked versions.
- **PR Review Digest & Markdown Export**: Export review notes to Markdown, structured AI agent prompts, or a 1-click paste-ready **PR Review Digest**.

### Demo: Catch, Fix, Verify (Gutter Notes, Verification Review & PR Digest)

https://github.com/user-attachments/assets/2c2c538f-aa3d-4030-8b94-bd1dc5bcc782

---

## 6. Productivity, Themes & Privacy

- **1-Click Demo Review**: Explore a full interactive sample review instantly with zero setup or repository selection.
- **Command Palette (`Cmd/Ctrl+K`)**: Jump to files, chapters, views, and actions from the keyboard.
- **Setup & Environment Doctor**: Check installed CLI version, Git, and AI provider readiness in one panel.
- **Light, Dark & 5 Accent Palettes**: Switch between `Auto`, `Light`, and `Dark` themes with 5 high-contrast accent palettes and `github-dark` syntax highlighting. Automatically tracks VS Code and JetBrains themes.
- **Local-Only Privacy & Secret Guard**: Runs strictly on `127.0.0.1`. Sensitive files (`.env*`, private keys, credentials, and your `custom_sensitive_globs`) are automatically excluded from AI prompts, Explain, and exports.

### Demo: Ready Locally (Command-K, Setup Doctor, Dark Mode & Accents)

https://github.com/user-attachments/assets/0573fd68-aaee-40da-98e5-ce9e20fea5f1

---

## Further Reading

- [Configuration & CLI Reference](./CONFIGURATION.md) — `config.toml`, `.hunkweaveignore`, Secret Guard, editor URIs, and CLI subcommands.
- [Architecture Overview](./ARCHITECTURE.md) — Workspace crate layout, data flow, 100% hunk coverage verifier, and local HTTP/SSE API.
- [Changelog](../CHANGELOG.md) — Release-by-release history of what's new.
- [Security Policy](../SECURITY.md) — Threat model, sandboxing, and reporting vulnerabilities.
