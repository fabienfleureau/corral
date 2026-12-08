# Cool slate dark theme mapped onto omnigent's dark tokens

Status: Proposed

## Context

[ADR 0038](0038-warm-paper-design-language.md) gave Corral a warm charcoal dark
theme and dropped omnigent's dark palette on purpose. In use, the warm brown
greys read muddy next to the cool, near-black surfaces of omnigent, the app a
human deep-links into from every task. The human asked for a dark scheme closer
to omnigent's. Corral's light theme ("Warm Paper") and the tactile tiers are not
in question.

## Decision

The dark theme becomes "Slate": Corral's role tokens map onto the default tokens
of omnigent's dark theme, with the warm hues removed.

- **Grounds.** `--bg-canvas` `#0e1013` (omnigent's background), `--bg` `#181f25`
  (its solid card), `--bg-sheet` `#1b232a` (its popover), `--bg-hover` `#232c34`,
  `--chip-bg` `#1f272d` (its secondary), borders from `#2a323a` to `#46525d`.
- **Text.** Bone `#f2f4f5` foreground, steel `#92a4b3` for muted text (omnigent's
  muted foreground), `#6d7c89` for the faint tier.
- **Primary and accent.** `--primary` becomes the near-white `#e8ecf0` with
  `#11171c` ink, so primary CTAs and the active nav item read the way omnigent's
  light-on-dark primary button does. The accent turns blue: `--accent` `#4d9ff0`
  for lines, focus rings and charts, `--accent-soft` `#14314a` with
  `--accent-ink` `#8cc4f5` for accent chips.
- **Signals.** Green, amber, red, blue and violet come from omnigent's status
  hues (`#3fb968`, `#d9a93c`, `#f04858`, `#3b8ff5`, `#ab8cf0`), each checked
  at 4.5:1 or better as text on the `#181f25` card and the `#0e1013` canvas.
- **Brand.** The mark's tile becomes cool graphite and its latch takes omnigent's
  brand pink `#df3c85`, the one piece of the palette shared with the parent app.
- The browser `theme-color` follows the canvas (`#0e1013`), in `web/index.html`
  and `web/src/theme.ts` alike.

Everything else in ADR 0038 stands: the light palette, the primary/accent split,
tactile tiers, JetBrains Mono and the theme boot script.

## Alternatives and trade-offs

- **Keep warm charcoal (ADR 0038):** one coherent paper metaphor across both
  themes, but the dark theme keeps fighting the omnigent surfaces it is read
  beside.
- **Warm the light theme too, or cool it:** the human only complained about dark
  mode, and the cream light theme is the one the design language is built on.
- **Copy omnigent's translucent card and gradient shell tokens verbatim:**
  stronger resemblance, but Corral's surfaces sit in a dense list where
  translucency costs legibility, and the shell gradients are omnigent-specific
  decoration rather than palette. Only opaque equivalents are adopted.
