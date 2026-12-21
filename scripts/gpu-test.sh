#!/usr/bin/env bash
# Sets up one Linux machine with an NVIDIA GPU as a peer-llm node: Node.js,
# peer-llm (from npm, or from a tarball made with `npm pack` when
# PEER_LLM_TGZ names one) and llama.cpp's own CUDA build of the release
# peer-llm pins. Every download is checked against its SHA-256 before use.
#
# Run as root on Ubuntu 22.04 or 24.04 (a cloud GPU container is fine):
#
#   bash gpu-test.sh install                 Node.js, peer-llm, llama.cpp (CUDA)
#   bash gpu-test.sh build                   the release with rpc-hash-hints.patch
#                                         in its RPC backend, on every machine
#   bash gpu-test.sh create                  a new private mesh; prints its code
#   bash gpu-test.sh join <code>             join the mesh with that code
#   bash gpu-test.sh pull <repo> <quant>     download a model from Hugging Face
#   NAME=Prague MEMORY=64 bash gpu-test.sh serve
#                                         start the node in the background
#   bash gpu-test.sh stop                    stop it (SIGKILL: no clean goodbye)
#
# docs/benchmarks.md has what this measured on rented GPUs, and what it
# cost ($12.16 for the third run there, $29.02 for all three).
#
# NAME is how the machine shows in the mesh. MEMORY caps the GB it lends
# (left out: what the GPU can spare). NO_GUESSES=1 turns guessing ahead off.
# build reads rpc-hash-hints.patch from beside this script, so copy both.
# serve uses the build from `build` when there is one. Logs go to
# $DATA/serve.log.
set -euo pipefail

NODE_VERSION=22.24.0
NODE_SHA256=d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2
PEER_LLM_VERSION=1.1.1
LLAMA_BUILD=b12063
LLAMA_BASE=https://github.com/ggml-org/llama.cpp/releases/download/$LLAMA_BUILD
LLAMA_TAR=llama-$LLAMA_BUILD-bin-ubuntu-cuda-12.8-x64.tar.gz
LLAMA_SHA256=ae079baa6b9707fca197641080d365d6b5022218c8ea84b3edf726dcf89bff57
CUDART_TAR=cudart-llama-$LLAMA_BUILD-bin-ubuntu-cuda-12.8-x64.tar.gz
CUDART_SHA256=2d6e5c5c2e9f20ebd030e1d1b7dd7deace25a849b4b601d3d5cf5fdfe19d11c1

# The commit the release was built from, which `build` checks out.
LLAMA_COMMIT=2cbca389f515df455412dafa07e2b1359cc72a6d

DATA=${DATA:-/root/peer-llm}
OPT=/opt/peer-llm
LLAMA_DIR=$OPT/llama-$LLAMA_BUILD-cuda
PATCHED_DIR=$OPT/llama-$LLAMA_BUILD-hashes
HERE=$(cd "$(dirname "$0")" && pwd)
export PATH=$OPT/node/bin:$PATH

say () { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

fetch () { # url file sha256
  if [ -f "$2" ] && echo "$3  $2" | sha256sum -c --status; then return; fi
  curl -fL --retry 3 --retry-delay 2 -o "$2.part" "$1"
  echo "$3  $2.part" | sha256sum -c --status || { echo "checksum mismatch: $1" >&2; rm -f "$2.part"; exit 1; }
  mv "$2.part" "$2"
}

# The folder that holds llama-server, and the ones its libraries are in.
llama_bin () { dirname "$(find "$LLAMA_DIR" -type f -name llama-server | head -n 1)"; }
llama_libs () { find "$LLAMA_DIR" -name 'lib*.so*' -printf '%h\n' | sort -u | paste -sd: -; }

install () {
  if command -v apt-get > /dev/null; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq
    apt-get install -y -qq --no-install-recommends ca-certificates curl xz-utils procps libgomp1 > /dev/null
  fi
  mkdir -p "$OPT/dl" "$DATA"
  say "Node.js $NODE_VERSION"
  fetch "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-x64.tar.xz" "$OPT/dl/node.tar.xz" "$NODE_SHA256"
  rm -rf "$OPT/node" && mkdir -p "$OPT/node"
  tar -xJf "$OPT/dl/node.tar.xz" -C "$OPT/node" --strip-components=1
  if [ -n "${PEER_LLM_TGZ:-}" ]; then
    say "peer-llm from $(basename "$PEER_LLM_TGZ") ($(sha256sum "$PEER_LLM_TGZ" | cut -c1-16))"
    npm install -g --no-audit --no-fund "$PEER_LLM_TGZ" > /dev/null
  else
    say "peer-llm $PEER_LLM_VERSION"
    npm install -g --no-audit --no-fund "@p2plabs/peer-llm@$PEER_LLM_VERSION" > /dev/null
  fi
  say "llama.cpp $LLAMA_BUILD (CUDA 12.8)"
  fetch "$LLAMA_BASE/$LLAMA_TAR" "$OPT/dl/$LLAMA_TAR" "$LLAMA_SHA256"
  fetch "$LLAMA_BASE/$CUDART_TAR" "$OPT/dl/$CUDART_TAR" "$CUDART_SHA256"
  rm -rf "$LLAMA_DIR" && mkdir -p "$LLAMA_DIR"
  tar -xzf "$OPT/dl/$LLAMA_TAR" -C "$LLAMA_DIR"
  tar -xzf "$OPT/dl/$CUDART_TAR" -C "$LLAMA_DIR"
  local bin
  bin=$(llama_bin)
  [ -x "$bin/ggml-rpc-server" ] || { echo "no ggml-rpc-server in the llama.cpp build" >&2; exit 1; }
  # The CUDA libraries go next to the programs, where they look first.
  find "$LLAMA_DIR" -name 'lib*.so*' ! -path "$bin/*" -exec cp -an {} "$bin/" \;
  local devices
  devices=$(LD_LIBRARY_PATH="$(llama_libs)" "$bin/llama-server" --list-devices 2>&1 || true)
  echo "$devices" | grep -q 'CUDA0' || { echo "llama.cpp found no CUDA GPU:" >&2; echo "$devices" >&2; exit 1; }
  echo "$devices" | grep 'CUDA'
  nvidia-smi --query-gpu=name,driver_version,memory.total --format=csv,noheader || true
  say "ready: peer-llm $(peer-llm --version), llama.cpp in $bin"
}

# A copy of the release with llama.cpp's RPC backend built again at the
# release's commit, with rpc-hash-hints.patch. On a pipeline head,
# llama-server takes the weight hashes peer-llm made ahead instead of
# hashing every tensor it sends a stage, on one core, as it loads. On a
# stage, the RPC server reads its cached tensors mapped. The patch changes only
# libggml-rpc.so, a module of its own in this release (GGML_BACKEND_DL), so
# that is all this builds: CUDA and the rest stay the release's own files.
build () {
  local rel src out devices missing
  rel=$(llama_bin)
  ls "$rel"/libggml-rpc.so* > /dev/null 2>&1 || { echo "the release has no libggml-rpc.so" >&2; exit 1; }
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends git cmake ninja-build g++ > /dev/null
  src=$OPT/llama-src
  rm -rf "$src"
  say "llama.cpp $LLAMA_BUILD source"
  git clone --quiet --depth 1 --branch "$LLAMA_BUILD" https://github.com/ggml-org/llama.cpp "$src"
  [ "$(git -C "$src" rev-parse HEAD)" = "$LLAMA_COMMIT" ] || { echo "llama.cpp $LLAMA_BUILD is not commit $LLAMA_COMMIT" >&2; exit 1; }
  git -C "$src" apply "$HERE/rpc-hash-hints.patch"
  say "building its RPC backend"
  cmake -S "$src" -B "$src/build" -G Ninja -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=ON \
    -DGGML_BACKEND_DL=ON -DGGML_NATIVE=OFF -DGGML_CPU=OFF -DGGML_RPC=ON -DGGML_RPC_RDMA=OFF \
    -DLLAMA_BUILD_COMMON=OFF -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_TOOLS=OFF -DLLAMA_BUILD_EXAMPLES=OFF \
    -DLLAMA_BUILD_SERVER=OFF -DLLAMA_BUILD_APP=OFF -DLLAMA_USE_PREBUILT_UI=OFF -DLLAMA_OPENSSL=OFF > "$DATA/build.log" 2>&1
  cmake --build "$src/build" --target ggml-rpc >> "$DATA/build.log" 2>&1
  out=$(dirname "$(find "$src/build" -name 'libggml-rpc.so*' -type f | head -n 1)")
  rm -rf "$PATCHED_DIR"
  cp -a "$rel" "$PATCHED_DIR"
  rm -f "$PATCHED_DIR"/libggml-rpc.so*
  cp -a "$out"/libggml-rpc.so* "$PATCHED_DIR/"
  grep -q GGML_RPC_HASHES "$PATCHED_DIR/libggml-rpc.so" || { echo "the build does not read GGML_RPC_HASHES" >&2; exit 1; }
  devices=$(LD_LIBRARY_PATH="$PATCHED_DIR" "$PATCHED_DIR/llama-server" --list-devices 2>&1 || true)
  echo "$devices" | grep -q 'CUDA0' || { echo "the patched copy found no CUDA GPU:" >&2; echo "$devices" >&2; exit 1; }
  missing=$(LD_LIBRARY_PATH="$PATCHED_DIR" ldd "$PATCHED_DIR/libggml-rpc.so" | grep 'not found' || true)
  [ -z "$missing" ] || { echo "libggml-rpc.so misses: $missing" >&2; exit 1; }
  say "built: $PATCHED_DIR (libggml-rpc.so $(sha256sum "$PATCHED_DIR/libggml-rpc.so" | cut -c1-16))"
}

serve () {
  local bin libs args
  if [ -x "$PATCHED_DIR/llama-server" ]; then
    bin=$PATCHED_DIR
    libs=$PATCHED_DIR
  else
    bin=$(llama_bin)
    libs=$(llama_libs)
  fi
  args=(serve --dir "$DATA" --name "${NAME:-$(hostname)}" --llama "$bin" --no-lan --verbose)
  [ -n "${MEMORY:-}" ] && args+=(--memory "$MEMORY")
  [ -n "${NO_GUESSES:-}" ] && args+=(--no-guesses)
  stop_node
  # Each line of the log starts with the time (UTC), to the millisecond.
  nohup setsid bash -c 'LD_LIBRARY_PATH="$0" NO_COLOR=1 peer-llm "$@" 2>&1 | while IFS= read -r line; do printf "%s %s\n" "$(date -u +%H:%M:%S.%3N)" "$line"; done' \
    "$libs" "${args[@]}" >> "$DATA/serve.log" 2>&1 < /dev/null &
  say "serving as ${NAME:-$(hostname)} with llama.cpp in $bin, log in $DATA/serve.log"
}

stop_node () {
  pkill -9 -f 'peer-llm serve' 2> /dev/null || true
  pkill -9 -f 'ggml-rpc-server' 2> /dev/null || true
  pkill -9 -f 'llama-server' 2> /dev/null || true
  # Gone before anything starts again: a GPU's memory is free only then.
  for _ in $(seq 1 150); do
    pgrep -f 'peer-llm serve|ggml-rpc-server|llama-server' > /dev/null || return 0
    sleep 0.2
  done
}

case "${1:-}" in
  install) install ;;
  build) build ;;
  create) peer-llm create "GPU test" --dir "$DATA" | tee "$DATA/create.txt" ;;
  join) peer-llm join "$2" "GPU test" --dir "$DATA" ;;
  pull) NO_COLOR=1 peer-llm models pull "$2" "$3" --dir "$DATA" ;;
  serve) serve ;;
  stop) stop_node; say "stopped" ;;
  *) sed -n '2,22p' "$0"; exit 1 ;;
esac
