#!/usr/bin/env bash
set -euo pipefail
umask 077
root=$PWD
proof=$root/.github/proofs/191857
export TMPDIR="$HOME/tmp" OPENCLAW_NO_RESPAWN=1
mkdir -p "$TMPDIR"
cd source
test "$(git rev-parse HEAD)" = 3d421216fa494555f17019bb634d1083cdec8ee5
test "$(git rev-parse 'HEAD^{tree}')" = 878d1030a3db47aca0770586066057984ac71728
node --test "$proof"/harness/*.test.mjs > "$HOME/fixture.log" 2>&1 || { grep -E '^not ok|^✖|^ℹ (tests|pass|fail)' "$HOME/fixture.log" | head -12; exit 1; }
tail -9 "$HOME/fixture.log"
export PROOF_MODEL_BASE_URL=http://127.0.0.1:18081/v1 PROOF_MODEL_ID=qwen3-4b
LD_LIBRARY_PATH="$root/engine" "$root/engine/llama-server" -m "$root/engine/qwen.gguf" -a "$PROOF_MODEL_ID" --host 127.0.0.1 --port 18081 -c 32768 -np 1 -t 3 --jinja --reasoning off --temp 0 --no-webui > "$HOME/inference.log" 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT
for _ in {1..90}; do
  kill -0 "$pid" || { echo 'Inference process exited before readiness'; exit 1; }
  if curl -fs http://127.0.0.1:18081/health > /dev/null; then break; fi
  sleep 1
done
node "$proof/preflight.mjs"
node "$proof/harness/driver.mjs"
