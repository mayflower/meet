---
name: mAIstack meet
description: Self-hosted, speaker-isolated meeting transcription and protocol workspace (mAIstack family)
colors:
  meet-blue-deep: "#12264A"
  meet-blue-base: "#112C5C"
  meet-blue-ink-light: "#1B4183"
  meet-blue-accent-light: "#205EA5"
  meet-blue-accent-dark: "#2A7FD6"
  meet-blue-signal-dark: "#5AB4FF"
  meet-blue-surface-tint: "#BFE0F7"
  amber-notice: "#d97706"
  amber-signal-dark: "#fbbf24"
  stone-ground-dark: "#111113"
  stone-surface-dark: "#181920"
  stone-muted-dark: "#23252f"
  stone-border-dark: "#2b2d38"
  stone-ink-dark: "#fafaf9"
  stone-secondary-dark: "#a8a29e"
  stone-tertiary-dark: "#78716c"
  stone-ground-light: "#fafaf9"
  stone-surface-light: "#ffffff"
  stone-border-light: "#e7e5e4"
  stone-ink-light: "#1c1917"
typography:
  display:
    fontFamily: "'Montserrat', system-ui, -apple-system, 'Liberation Sans', sans-serif"
    fontSize: "1.75rem"
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: "-0.02em"
  headline:
    fontFamily: "'Montserrat', system-ui, -apple-system, 'Liberation Sans', sans-serif"
    fontSize: "1.3125rem"
    fontWeight: 600
    lineHeight: 1.25
  title:
    fontFamily: "'Montserrat', system-ui, -apple-system, 'Liberation Sans', sans-serif"
    fontSize: "1rem"
    fontWeight: 600
    lineHeight: 1.35
  body:
    fontFamily: "'Figtree', system-ui, -apple-system, 'Liberation Sans', sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.6
  label:
    fontFamily: "'JetBrains Mono', 'Liberation Mono', 'DejaVu Sans Mono', ui-monospace, monospace"
    fontSize: "0.8125rem"
    fontWeight: 500
    lineHeight: 1.35
rounded:
  sm: "6px"
  md: "8px"
  lg: "12px"
  pill: "999px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "16px"
  lg: "24px"
  xl: "32px"
components:
  button-primary:
    backgroundColor: "{colors.stone-ink-light}"
    textColor: "{colors.stone-surface-light}"
    rounded: "{rounded.pill}"
    padding: "6px 14px"
  chip-speaker:
    backgroundColor: "{colors.stone-surface-dark}"
    textColor: "{colors.stone-ink-dark}"
    rounded: "{rounded.pill}"
    padding: "5px 11px"
  chip-speaker-active:
    backgroundColor: "{colors.meet-blue-accent-light}"
    textColor: "{colors.stone-ink-dark}"
    rounded: "{rounded.pill}"
    padding: "5px 11px"
  card-dispatch:
    backgroundColor: "{colors.stone-surface-dark}"
    textColor: "{colors.stone-ink-dark}"
    rounded: "{rounded.lg}"
    padding: "14px 16px"
  keycap-command:
    backgroundColor: "{colors.stone-muted-dark}"
    textColor: "{colors.stone-ink-dark}"
    rounded: "{rounded.sm}"
    padding: "6px 12px"
---

# Design System: Meet

<!-- impeccable:design-map -->
Name: Meet
Colors: primary: meet-blue-accent-light #205EA5 / meet-blue-accent-dark #2A7FD6 / meet-blue-signal-dark #5AB4FF; secondary: amber-notice #d97706; neutral: stone-ground-dark #111113
Fonts: Montserrat (display, headline, title); Figtree (body); JetBrains Mono (label)
Spacing: xs 4px, sm 8px, md 16px, lg 24px, xl 32px
Radius: sm 6px, md 8px, lg 12px, pill 999px
North Star: "The Quiet Acoustic Ledger"
Rules:
- The State-Only Chroma Rule. Saturated Meet Blue (`#205EA5`/`#2A7FD6`/`#5AB4FF`) and amber (`#D97706`/`#FBBF24`) appear only when proving live capture state, active speech, focus, decisions, or Off-the-Record pause—never as decorative card fills or per-speaker rainbow stripes.
- The Gallery-Distance Rule. On the `1280×720` conference video tile, primary status pills and chat command keycaps never drop below `21px` (`~7px` inside a `3×3` grid cell), and headings carry no uppercase eyebrows or kickers.
- The No-Nested-Card Rule. Never place a bordered card inside another bordered card; group subsections with spacing and `1px` horizontal rules.
- Official Logo Mark (M2 "Protokoll"). Use the transparent isometric SVG masters in `docs/assets/brand/` (`meet-icon-small-*.svg` for 16–64px icons, `meet-logo-horizontal-*.svg` for full lockups), preserving proportional scaling and at least 1/8 mark width of clear space.
Elevation:
- Dispatch Bar Rest: 0 2px 10px -4px rgba(15, 23, 42, 0.08)
Don't:
- Don't render colored `border-left` stripes (`> 1px`), nested card-in-card wrappers, or uppercase kicker/eyebrow labels above headings.
- Don't expose internal model names (`Qwen3-ASR`) in everyday operator subtitles where plain domain language ("Spracherkennung") suffices.
- Don't crowd the `1280×720` conference video tile with multi-paragraph transcript walls that become illegible inside a `3×3` gallery grid.
Do:
- Do use `dir="auto"` and `.wl-break-anywhere` on user-authored titles, speaker names, transcript turns, and glossary terms/aliases.
- Do guard async form submissions with a synchronous `useRef` lock alongside loading state, and provide Undo or restore paths for 1-click deletions.
- Do keep bottom-left safe-area clearance (`x < 520, y > 620`) on the `1280×720` conference video tile so provider nameplates never obscure content.
Map: worker/src/ui/
Map: worker/runtime/video-tile.ts
Map: worker/package.json
