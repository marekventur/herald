#!/usr/bin/env bash
set -euo pipefail

# Install, typecheck and test. deploy.sh runs this first so a broken server is
# never shipped.

cd "$(dirname "${BASH_SOURCE[0]}")"
echo "=== Verify ==="
npm ci
npm run typecheck
npm test
echo "=== Verify OK ==="
