# Hunkweave Design System

Hunkweave is a precision editorial code-review workbench. Every screen should feel calm, crisp, and IDE-native in both Light and Dark themes across all 5 accent palettes (`cobalt`, `teal`, `royal`, `copper`, `graphite`).

## 1. Surface & Border Tokens (`web/src/index.css`)

Always style chrome, cards, popovers, inputs, and status states with semantic `--hw-*` tokens rather than hardcoded `bg-white`, `border-slate-*`, or `text-slate-*`:

| Token | Role |
| --- | --- |
| `--hw-canvas` | App background behind panels and review cards |
| `--hw-chrome` | Top header, drawers, modal headers, sticky bars |
| `--hw-sidebar` | Navigation sidebar background |
| `--hw-card` | Primary elevated card, popover, menu, and dialog surface |
| `--hw-subtle` | Secondary recessed surface, segmented control track, hover fill |
| `--hw-input-bg` | Form input, textarea, checkbox box, and select surface |
| `--hw-border` | Default 1px hairline border |
| `--hw-border-strong` | Stronger 1px border for inputs, menus, buttons, and modal frames |
| `--hw-text` | Primary text |
| `--hw-text-secondary` | Secondary labels and inactive toolbar icon text |
| `--hw-muted` | Supporting metadata, hints, and placeholders |
| `--hw-success-*` / `--hw-warning-*` / `--hw-danger-*` / `--hw-info-*` | Semantic `-bg`, `-border`, and `-text` triads |
| `--hw-card-shadow` / `--hw-popover-shadow` | Restrained surface and floating overlay shadows |

Use uniform **1px hairline borders** (`border border-[var(--hw-border)]`) for cards and sections. Use monospace (`font-mono tabular-nums`) for paths, SHAs, line numbers, hunk counts, and keyboard shortcuts.

## 2. Custom Component Kit Mandate (`web/src/components/ui/`)

Feature components must **not** render raw native `<select>`, `<details>`, `<input>`, or `<textarea>` elements. Use the shared primitives exported from `web/src/components/ui/`:

- **Navigation & Actions:** `Button`, `SegmentedControl`, `Tabs`, `PanelHeader`, `GlobalTooltip`
- **Form Controls:** `Select` (in-DOM accessible combobox/listbox — eliminates JetBrains JCEF native popup offset bugs), `Input`, `Textarea`, `Checkbox` (supports `indeterminate`), `Switch`, `RadioGroup`
- **Feedback & Layout:** `Spinner`, `LoadingState`, `HairlineProgress`, `Badge`, `InlineAlert`, `EmptyState`, `Disclosure`, `Dialog`

`Select` portals into `trigger.closest("dialog") ?? document.body` so floating menus always render above both scrollable drawers and native top-layer `<dialog open>` modals. `Disclosure` keeps collapsed children mounted inside a CSS `0fr` grid wrapper for smooth transitions and full DOM accessibility parity with `<details>`.

The automated guardrail test `web/src/components/ui/designSystemGuard.test.ts` enforces zero raw `<select>`, `<details>`, `<input>`, or `<textarea>` elements in feature code.

## 3. Button Density & Tooltip UX

- **Icon-only + instant `GlobalTooltip` (with `shortcut` `<kbd>` hint):** Compact toolbars, diff-layout switchers, sidebar/map toggles, per-file header actions, and modal close buttons.
- **Icon + Text:** Primary CTAs (`Start review`, `Continue review`, `Approve`, `Draft update`), destructive actions (`Delete`, `Discard`), and key contextual actions (`Explain`, `Flag as Note`).
- **Text / Ghost:** Secondary inline dialog actions (`Cancel`, `Close`, `Reset`).

Always provide `aria-label` on icon-only buttons and pass `title` + `data-hw-shortcut` (via `Button`'s `shortcut` prop) so `GlobalTooltip` displays styled tooltips inside JetBrains JCEF and VS Code webviews.

## 4. Loading & Progress States

Use **one** unified loading vocabulary across the entire app:

- `<Spinner size="xs" | "sm" | "md" />` for inline button/badge/toolbar progress.
- `<LoadingState label="..." />` for panel, dialog, and section loading states.
- `<HairlineProgress />` (2px top hairline bar) for long-running background banners/analyses.

Never mix pulsing colored dots, pulsing domain icons, spinning refresh icons, bare `"Loading…"` strings, or gradient shimmer sweeps.

## 5. "No AI Slop" Rules

- **No colored left-border stripes on cards or panels.** Replace `border-l-2`/`3`/`4` accent/status stripes on cards with uniform 1px hairline borders plus clean header titles or semantic `Badge` pills. *(Functional line-level active indicators inside diff/code rows and Markdown blockquotes remain allowed.)*
- **No shimmering linear-gradient bars.** `.hw-shimmer-bar` is retired in favor of the crisp 2px `<HairlineProgress />` indicator.
- **No decorative `IconSparkles` clichés.** Use crisp technical IDE icons (`IconLayers` for story/chapters, `IconCpu` / `IconCode` for explanations, `IconFileSummary` for file summaries, `IconComment` for Ask chat, `IconBook` for docs/context, `IconRefresh` for sync/rescan).
- **No noisy pill-soup headers or gratuitous tint boxes.** Reserve semantic tints (`--hw-warning-*`, `--hw-danger-*`, `--hw-success-*`, `--hw-info-*`) for real status meaning.
