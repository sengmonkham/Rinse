#!/usr/bin/env bash
# Rebuild the Space package with the private scoring engine and deploy it to
# both RINSE Spaces. Requires a Hugging Face write token and the `hf` CLI:
#
#   HF_TOKEN=hf_... scripts/deploy_spaces.sh
#
# Override the target list or message if needed:
#   RINSE_SPACES="owner/space-a owner/space-b" scripts/deploy_spaces.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

: "${HF_TOKEN:?Set HF_TOKEN to a Hugging Face write token before deploying.}"

if [ -x .venv/bin/python ]; then
  PY=.venv/bin/python
else
  PY=python3
fi

# Make sure the public tree has not accidentally acquired private scoring code.
"$PY" scripts/check_public_tree.py

# Builds deploy/space_stage with private/ overlaid and fails if the scoring
# engine is missing. The private file is the source of truth, not the repo.
"$PY" scripts/build_space_package.py

SPACES="${RINSE_SPACES:-senkmonkham/rinse-detector senkmonkham/rinse-detector-2}"
MSG="${DEPLOY_COMMIT_MESSAGE:-deploy: update RINSE detector}"

for space in $SPACES; do
  echo "=== deploying to $space ==="
  HF_HUB_DISABLE_XET=1 hf upload "$space" deploy/space_stage/. \
    --repo-type space \
    --exclude "**/__pycache__/**" \
    --commit-message "$MSG"
done
