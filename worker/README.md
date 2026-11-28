# Wortlaut Worker & Web-UI Package (`worker`)

## Overview
TypeScript/Playwright/Chromium conference worker package (`wortlaut-worker`) that builds five coordinated artifacts from a single npm workspace:
1. The vendored Webex Meetings UMD SDK (`public/vendor/meetings.min.js`) via `scripts/assets.mjs`.
2. The Webex SDK HTTPS receiver page (`dist/`, base `/sdk/`) via `vite.config.ts` and `index.html`.
3. The standalone IIFE browser capture bundle (`dist/meet/capture.js`, global `WortlautMeet`) via `vite.meet.config.ts` from `src/meet-page.ts`.
4. The embedded React 19 + TanStack Query v5 Web-UI SPA (`dist/ui/app.js`, `dist/ui/app.css`, base `/sdk/ui/`) via `vite.ui.config.ts` from `src/ui/main.tsx`.
5. The compiled Node.js Playwright runtime (`dist-worker/runtime/main.js`) via `tsconfig.worker.json`.

## Interface
- `[package.json:scripts.build]`: Runs `node scripts/assets.mjs && vite build && vite build --config vite.meet.config.ts && vite build --config vite.ui.config.ts && tsc -p tsconfig.worker.json`.
- `[package.json:scripts.start]`: Executes `node dist-worker/runtime/main.js` as the short-lived Kubernetes Job / Docker / local worker process.
- `[package.json:scripts.typecheck]`, `[package.json:scripts.lint]`, `[package.json:scripts.knip]`, `[package.json:scripts.test]`: Dual `tsc` checks (`tsconfig.json` + `tsconfig.worker.json`), Biome linting (`biome.json`), unused-code analysis (`knip.json`), and serial `node --import tsx --test` test runner (plus targeted suites `test:audio`, `test:meet`, `test:live`, and `test:receiver`).
- `[vite.config.ts:defineConfig]`: Builds `index.html` + `src/page.ts` + `public/` static assets with `base: '/sdk/'` and `target: 'es2022'`.
- `[vite.meet.config.ts:defineConfig]`: Bundles `src/meet-page.ts` as an IIFE library into `dist/meet/capture.js` (`publicDir: false`, `target: 'es2022'`).
- `[vite.ui.config.ts:defineConfig]`: Bundles `src/ui/main.tsx` with `@vitejs/plugin-react` and `@tailwindcss/vite` into `dist/ui/` (`app.js`, `chunk-[name].js`, `app.css`, `base: '/sdk/ui/'`, `process.env.NODE_ENV = 'production'`).
- `[index.html]`: Static Webex SDK receiver HTML document loading `/sdk/vendor/meetings.min.js` and `/src/page.ts`.
- Subdirectories:
  - `./public/README.md` — Browser Web Worker (`encoded-audio-observer.js`) and `AudioWorklet` 16 kHz PCM resampler (`pcm-worklet.js`).
  - `./runtime/README.md` — Node.js/Playwright worker entrypoint, Chromium/Xvfb/xdotool launcher, virtual video tile, keyframe uploader, and Google Meet / Teams / Webex / Zoom browser drivers.
  - `./scripts/README.md` — Pre-build script staging `public/vendor/meetings.min.js`.
  - `./src/README.md` — Browser capture engine, PCM chunker, WebSocket audio transport, keyframe sampler, Webex SDK receiver, provider URL allowlists, `meet-page.ts` capture bundle, and embedded Web-UI (`./src/ui/README.md`).

## Invariants
- **Build pipeline ordering (`[package.json:scripts.build]`)**: `scripts/assets.mjs` must run before `vite build` so `public/vendor/meetings.min.js` is copied into `dist/vendor/`; `vite.meet.config.ts` must build `dist/meet/capture.js` before `runtime/meet.ts` can load it at runtime (`new URL('../../dist/meet/', import.meta.url)`).
- **Dual TypeScript module boundaries (`[tsconfig.json]`, `[tsconfig.worker.json]`)**: Browser/UI/test sources compile under `moduleResolution: "Bundler"` with `DOM` + `vite/client` types, while `runtime/**/*.ts` compiles separately under `module: "NodeNext"` with `node` types into `dist-worker/`.
- **Cross-provider capture & privacy contract**: Every supported provider (`google_meet`, `teams`, `webex`, `zoom`) captures pre-mix per-`MediaStreamTrack` 16 kHz mono `pcm_s16le` audio, blocks outbound microphone audio and non-virtual camera tracks fail-closed, validates every `wortlautMeetBridge` frame against strict origin/frame/schema bounds, enforces fail-closed screen-share keyframe ownership (no camera tiles, no opted-out presenters), and confirms `browser.close()` before reporting terminal `ended` status.
- **No credentials in browser conference pages or static bundles**: Conference pages (`dist/meet/capture.js`) receive zero backend URLs or bearer credentials; Web-UI isolates share reader tokens (`sessionStorage`) from operator/OIDC tokens (`localStorage`) and scrubs `#token=` from browser history.

## Side Effects
- **Build outputs**: Writes `public/vendor/meetings.min.js`, `dist/`, `dist/meet/capture.js`, `dist/ui/`, and `dist-worker/`.
- **Runtime execution**: Launches sandboxed Chromium/Xvfb/xdotool subprocesses, opens WebSocket audio ingest and HTTP control/keyframe connections to the Meeting service, and drives live conference web clients.

## Verification
- Run: `npm --prefix worker test`
- Run: `npm --prefix worker run build && npm --prefix worker run typecheck && npm --prefix worker run lint`
