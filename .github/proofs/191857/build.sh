#!/usr/bin/env bash
set -euo pipefail
umask 077
export PATH="$HOME/bin:$PATH" TMPDIR="$HOME/tmp" OPENCLAW_NO_RESPAWN=1
mkdir -p "$TMPDIR"
npm install --prefix "$HOME" -g --ignore-scripts --no-audit --no-fund pnpm@12.15.0
node --version
pnpm --version
cd source
test "$(git rev-parse HEAD)" = 3d421216fa494555f17019bb634d1083cdec8ee5
test "$(node -p 'require("./package.json").packageManager.split("+")[0]')" = pnpm@12.15.0
export NODE_OPTIONS=--max-old-space-size=6656
pnpm install --frozen-lockfile --reporter=append-only > "$HOME/install.log" 2>&1 || { grep -E 'ERR_PNPM_[A-Z_]+' -o "$HOME/install.log" | sort -u; exit 1; }
echo 'Dependencies installed from the frozen lockfile.'
pnpm build:runtime > "$HOME/build.log" 2>&1 || { grep -E 'ERR_[A-Z_]+|[A-Za-z0-9]+Error|ELIFECYCLE' -o "$HOME/build.log" | sort -u; exit 1; }
test -f dist/entry.js
git diff --exit-code --quiet HEAD
sha256sum dist/entry.*js
echo 'Gateway runtime built from unchanged sources.'
