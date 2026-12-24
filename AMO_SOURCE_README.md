# RINSE extension — source code build instructions (Firefox AMO)

This archive contains the full source code that builds the submitted add-on
`rinse-extension-v1.0.0.zip`. It does not contain `node_modules/`, `dist/`, or
the built zip.

## Environment requirements

Tested on:

- Operating system: macOS (Apple Silicon), also expected to work on Linux and
  Windows with WSL or Git Bash.
- Node.js: v24.10.0 (any Node.js version supported by Vite 8 should work).
- npm: 11.6.1 (ships with Node.js 24).
- `zip` command: Info-ZIP Zip 3.0. macOS includes it. On Debian/Ubuntu run
  `sudo apt-get install zip`.
- `bash` shell.
- Network access for `npm ci` to download the locked dependencies.

Install Node.js from https://nodejs.org/ or with a version manager such as
nvm (`nvm install 24.10.0 && nvm use 24.10.0`). `npm` is installed with
Node.js. No environment variables or API keys are needed to build.

## Files in this archive

- `src/` — React/TypeScript source for the popup UI (human-written source).
- `public/` — extension scripts and assets copied to the output without
  processing: `manifest.json`, `content.js`, `background.js`,
  `ai-image-detector.js`, icons.
- `index.html` — popup entry HTML.
- `package.json`, `package-lock.json` — dependencies and scripts.
- `tsconfig.json`, `tsconfig.app.json`, `tsconfig.node.json` — TypeScript config.
- `vite.config.ts` — Vite build config.
- `scripts/patch-extension-bundle.mjs` — post-build step that removes the
  `innerHTML` assignments from the generated React popup bundle.
- `scripts/build-store-package.sh` — runs all build steps and creates the zip.

## Build (one command)

From the root of this archive:

```bash
chmod +x scripts/build-store-package.sh
./scripts/build-store-package.sh
```

The script runs these steps:

1. `npm ci` — installs exactly the dependency versions in `package-lock.json`.
2. `npm run build` — runs:
   - `tsc -b` (TypeScript check/build),
   - `vite build` (bundles and minifies the React popup into `dist/` and copies
     `public/` into `dist/`),
   - `node scripts/patch-extension-bundle.mjs` (post-build patch on the
     generated `dist/assets/index-*.js`).
3. Zips the contents of `dist/` into `rinse-extension-v1.0.0.zip` in the root.

## Manual build steps

```bash
npm ci
npm run build
cd dist
zip -qr ../rinse-extension-v1.0.0.zip . -x "*.DS_Store"
cd ..
```

The output file `rinse-extension-v1.0.0.zip` is the add-on package. It contains
`manifest.json` at the root. Zip file timestamps can differ between builds, but
the file names and file contents match the submitted package.

## Expected output files in `dist/`

- `manifest.json`
- `index.html`
- `background.js`
- `content.js`
- `ai-image-detector.js`
- `favicon.svg`, `icon16.png`, `icon32.png`, `icon48.png`, `icon128.png`,
  `icons.svg`
- `assets/index-<hash>.js`
- `assets/index-<hash>.css`

## Tooling note

The popup (`src/`) is TypeScript/React, so it must be compiled and bundled.
The manifest, content script, background script, and on-device detector in
`public/` are plain JavaScript and are not transpiled or minified.
