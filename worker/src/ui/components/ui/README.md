# Shared UI Primitives (`worker/src/ui/components/ui`)

## Overview
Foundational visual primitives, theme context, provider/status indicators, and error boundary shared across all Wortlaut Web-UI workspaces and tabs. Built on top of `@astryxdesign/core` components, `lucide-react` icons, and Tailwind class merging.

## Interface
- `[primitives.tsx:cn]`: Merges conditional class names via `twMerge(clsx(inputs))`.
- `[primitives.tsx:ThemeMode]`, `[primitives.tsx:ThemeModeContextValue]`, `[primitives.tsx:ThemeModeContext]`, `[primitives.tsx:useThemeMode]`: React context and hook exposing the `'light' | 'dark' | 'system'` theme state (default `'dark'`).
- `[primitives.tsx:LiveWaveform]`: Renders either a 4-bar animated CSS waveform (`wl-waveform` / `wl-wave-bar`) when `active` is `true` or static bars when `active` is `false`.
- `[primitives.tsx:ProviderIcon]`, `[primitives.tsx:ProviderBadge]`: Renders provider brand SVGs and `@astryxdesign/core/Token` badges for `google_meet` (green), `teams` (purple), `webex` (blue), and `zoom` (cyan) using `PROVIDER_LABELS` from `../../api`.
- `[primitives.tsx:StatusIndicator]`, `[primitives.tsx:StatusBadge]`: Maps `ParticipationState`, `processing`, `hasError`, and `hasSpeech` onto localized status labels (via `useI18n` and `localizeParticipation`) with `@astryxdesign/core/StatusDot` or `LiveWaveform`.
- `[primitives.tsx:UiErrorBoundary]`: React class error boundary capturing render errors, auto-resetting when `resetKey` changes, and offering a localized recovery UI (`EmptyState`) with retry (`onResetView`) and full page reload actions.

## Invariants
- `[primitives.tsx:StatusBadge]`: `capturing` always displays the live waveform (`showWaveform = true`, `variant = 'success'`); `ended` differentiates between `hasError || processing === 'failed'` (`error`), `processing === 'completed'` with `hasSpeech === false` (`neutral`) vs speech present (`success`), and still-transcribing (`accent`, pulsing).
- `[primitives.tsx:UiErrorBoundary]`: Clears `state.error` automatically in `componentDidUpdate` whenever `props.resetKey` changes; reads `getCurrentLang()` directly rather than hooks since it is a class component.
- `[primitives.tsx:ProviderIcon]`: Falls through to the Zoom icon for any `provider` value other than `'google_meet'`, `'teams'`, or `'webex'`.

## Side Effects
- `[primitives.tsx:UiErrorBoundary]`: Clicking the reload action invokes `window.location.reload()`.

## Verification
- Run: `npm --prefix worker test`
- Run: `npm --prefix worker run build && npm --prefix worker run typecheck && npm --prefix worker run lint`
