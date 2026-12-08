# Warm paper and charcoal design language with self-hosted JetBrains Mono

Status: Proposed (dark palette superseded by
[ADR 0039](0039-cool-slate-dark-theme.md))

## Context

Corral's light theme was a neutral grey-and-blue mail UI, and its dark theme
mirrored omnigent's GitHub dark palette. The two apps already have different
jobs: omnigent is where an agent's session is inspected, Corral is the inbox a
human works through all day. The UI refresh (three PRs) gives Corral its own
calmer, more physical look, inspired by designed-to-scale.vercel.app.

## Decision

- **Palette.** Light becomes "Warm Paper" (cream canvas `#f4ebe0`, taupe
  borders, espresso ink) and dark becomes "Warm Charcoal" (`#211e1a` canvas,
  bone ink). The Light / Dark / System setting and the light default stay.
  Corral's dark theme no longer tracks omnigent's GitHub dark palette; a
  Corral deep link into omnigent will switch look, which is accepted.
- **Accent split.** Pale botanical sage (`--primary`) fills primary CTAs and
  the active nav item, with ink text. A stronger olive (`--accent`) draws
  lines, focus rings and charts, because pale sage on paper falls under the
  3:1 non-text contrast minimum. Semantic signals stay separate from the
  accent: leaf green for PR-ready and healthy, orange for a fresh PR, red,
  amber and violet tuned to the warm grounds.
- **Tactile tiers.** Tier 1 (primary CTAs, active nav, popovers, dialogs,
  toasts): ink border, hard offset drop shadow, press-down on `:active`.
  Tier 2 (secondary buttons): soft ink border and a 1.5px lip. Tier 3 (dense
  row buttons): flat until hover. Depth comes from offset ink, not blur.
- **Type.** System sans stays for prose, inbox bodies and titles. JetBrains
  Mono marks machine facts: counts, metrics, timestamps, PR numbers, keycaps,
  eyebrows and code. It is self-hosted as one latin variable `.woff2` (~40 KB,
  OFL licence shipped beside it) in `web/public/fonts/`, so the UI keeps
  working offline and as a PWA with no runtime dependency or font CDN. The
  file name carries the font version because the service worker serves
  `/fonts` cache-first.
- **Theme boot.** An inline script in `web/index.html` applies the saved theme
  and `theme-color` before first paint; `web/src/theme.ts` is the single
  store shared by Settings and the sidebar's one-click toggle.

## Alternatives and trade-offs

- **Keep mirroring omnigent's palette:** visual continuity across the deep
  link, but Corral stays a cold, generic dashboard and every omnigent theme
  change forces a Corral change.
- **Load the font from a CDN or an npm font package:** less to commit, but a
  CDN breaks offline use and leaks page loads to a third party, and a package
  adds a dependency for one file.
- **Use system monospace only:** no download, but metrics and timestamps
  render differently on every OS and lose the shared voice of the design.

## Supersession

The dark palette described above was replaced by the cool slate palette of
[ADR 0039](0039-cool-slate-dark-theme.md); the light palette, accent split,
tactile tiers, type and theme boot stay as decided here.
