# Worker Build Scripts (`worker/scripts`)

## Overview
Build-time utility script run before Vite bundling to stage vendored third-party browser SDK assets into `worker/public/vendor/` so they are served as static assets alongside the worker SDK page.

## Interface
- `[assets.mjs]`: Standalone ESM script invoked by `npm --prefix worker run build` (`node scripts/assets.mjs`). Copies the UMD bundle of the Webex Meetings SDK into the public static directory.

## Invariants
- `[assets.mjs]`: Requires `node_modules/webex/umd/meetings.min.js` to be installed and must be executed with the `worker/` directory as current working directory before `vite build`.

## Side Effects
- `[assets.mjs]`: Creates `public/vendor` recursively (`mkdir('public/vendor', {recursive: true})`) and overwrites `public/vendor/meetings.min.js` from `node_modules/webex/umd/meetings.min.js`.

## Verification
- Run: `npm --prefix worker run build && npm --prefix worker run typecheck && npm --prefix worker run lint`
