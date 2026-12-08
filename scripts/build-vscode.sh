#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VSC_DIR="$REPO_ROOT/editors/vscode"
OUT_VSIX="$VSC_DIR/hunkweave-local.vsix"

echo "[1/3] Building web cockpit bundle..."
pnpm --dir "$REPO_ROOT/web" build

echo "[2/3] Syncing web assets & bundling VS Code extension..."
pnpm --dir "$VSC_DIR" run build

echo "[3/3] Packaging local VSIX..."
pnpm --dir "$VSC_DIR" dlx @vscode/vsce package --no-dependencies -o "$OUT_VSIX" "$@"

echo ""
echo "Built VS Code extension:"
echo "  $OUT_VSIX"
echo "Install with:"
echo "  code --install-extension \"$OUT_VSIX\" --force"
