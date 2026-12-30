#!/bin/sh
# Cargo passes the real rustc as argv[1]. Apply to dependencies as well.
set -eu
exec "$@" --remap-path-prefix="${HOME:?}=/build/user" \
  --remap-path-prefix="${CARGO_HOME:-$HOME/.cargo}=/build/cargo"
