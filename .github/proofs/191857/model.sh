#!/usr/bin/env bash
set -euo pipefail
mkdir -p engine
cd engine
curl -fsSL --retry 2 --max-time 150 https://github.com/ggml-org/llama.cpp/releases/download/b13810/llama-b13810-bin-ubuntu-x64.tar.gz -o cpu.tar.gz
echo 'b706b790b13ab9320bcfe9e1c6ea9c7d0bd67b9f29d6859cb7fa708b3fa6438d  cpu.tar.gz' | sha256sum --check
tar -xzf cpu.tar.gz --strip-components=1
test -x ./llama-server
LD_LIBRARY_PATH="$PWD" ./llama-server --version
curl -fsSL --retry 2 --max-time 300 'https://huggingface.co/Qwen/Qwen3-4B-GGUF/resolve/bc640142c66e1fdd12af0bd68f40445458f3869b/Qwen3-4B-Q4_K_M.gguf?download=true' -o qwen.gguf
echo '7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5  qwen.gguf' | sha256sum --check
