#!/usr/bin/env bash
# Build the RINSE browser extension and create the store-ready zip.
# Requires: bash, Node.js, npm, zip. Run from any directory.
set -euo pipefail

cd "$(dirname "$0")/.."

echo "==> Installing locked dependencies"
npm ci

echo "==> Building the extension"
npm run build

echo "==> Creating rinse-extension-v1.0.0.zip from dist/"
rm -f rinse-extension-v1.0.0.zip
(
  cd dist
  zip -qr ../rinse-extension-v1.0.0.zip . -x "*.DS_Store"
)

echo "==> Done: rinse-extension-v1.0.0.zip"
