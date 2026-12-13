#!/bin/sh
# Matrix Query unified MCP launcher for DSH.
# Resolves the shared runtime home: MATRIX_UNIFIED_RUNTIME / MATRIX_HOME, then
# ~/.matrix-query, then the legacy ~/.codex/matrix-query-shared. Profiles and
# credentials keep a single source of truth inside the resolved home.
# Covers seven targets: yh / hbos / fygs / td / zy / wz / hnxk.
set -eu

NODE_BIN="${MATRIX_NODE_BIN:-/opt/homebrew/bin/node}"
if [ ! -x "$NODE_BIN" ]; then
  NODE_BIN=$(command -v node || true)
fi
if [ -z "$NODE_BIN" ]; then
  echo "matrix-query-unified: node executable not found" >&2
  exit 127
fi

if [ -n "${MATRIX_UNIFIED_RUNTIME:-}" ]; then
  CANDIDATES="$MATRIX_UNIFIED_RUNTIME"
elif [ -n "${MATRIX_HOME:-}" ]; then
  CANDIDATES="$MATRIX_HOME"
else
  CANDIDATES="$HOME/.matrix-query $HOME/.codex/matrix-query-shared"
fi

ENGINE=
RUNTIME_HOME=
RUNTIME_DIR=
for CANDIDATE in $CANDIDATES; do
  if [ -f "$CANDIDATE/runtime/scripts/matrix-unified-server.mjs" ]; then
    RUNTIME_HOME="$CANDIDATE"; RUNTIME_DIR="$CANDIDATE/runtime"
    ENGINE="$RUNTIME_DIR/scripts/matrix-unified-server.mjs"; break
  fi
  if [ -f "$CANDIDATE/scripts/matrix-unified-server.mjs" ]; then
    RUNTIME_HOME="$CANDIDATE"; RUNTIME_DIR="$CANDIDATE"
    ENGINE="$RUNTIME_DIR/scripts/matrix-unified-server.mjs"; break
  fi
done

# DSH starts this server with failOnStartupError:false, so an unresolved engine
# would otherwise surface as a swallowed module-not-found. Fail loudly.
if [ -z "$ENGINE" ]; then
  echo "matrix-query-unified: runtime not found under: $CANDIDATES" >&2
  echo "  install it with: sh <release>/install.sh --runtime-only, or set MATRIX_HOME" >&2
  exit 127
fi

export MATRIX_HOME="$RUNTIME_HOME"
# Validate the session in the background right after matrix_capabilities, so the
# first data call does not pay the login/validation round trip (~800ms cold).
MATRIX_PREWARM="${MATRIX_PREWARM:-true}"
export MATRIX_PREWARM

cd "$RUNTIME_DIR"
exec "$NODE_BIN" "$ENGINE"
