#!/bin/sh
set -eu
umask 077
: "${LLAMA:?required}" "${PEN:?required}" "${OUT:?new absolute output path required}"
case "$OUT" in /*) ;; *) exit 2;; esac
test "$(bun --version)" = 1.4.3
# Stamp only when the source tree is its own git top level; mark dirty trees.
root=$(pwd)
top=$(git rev-parse --show-toplevel 2>/dev/null || true)
commit=unknown
if [ -n "$top" ] && [ "$top" = "$root" ]; then
  commit=$(git rev-parse HEAD 2>/dev/null || echo unknown)
  if [ "$commit" != unknown ] && [ -n "$(git status --porcelain 2>/dev/null || true)" ]; then
    commit="$commit-dirty"
  fi
fi
mkdir "$OUT"
f=docs/contracts/managed-inference/v1
cp "$f/disabled.yaml" "$f/offline/events.ts" "$f/offline/loopback.ts" "$f"/offline/mini/*.ts "$OUT"
cp "$f"/offline/fixtures/agentic-*.json "$OUT"
cp "$PEN"/docs/included-inference/*.json "$PEN"/docs/included-inference/launch.sh "$OUT"
bundle() {
  bun build "$1" --target bun --outfile "$2" --define 'process.env.NODE_ENV="production"' --define "SIRIUS_BUILD_COMMIT='$commit'" \
    --external '@fastify/static' --external '@fastify/view' --external '@nestjs/microservices' \
    --external '@nestjs/microservices/*' --external '@nestjs/platform-express' \
    --external '@nestjs/websockets/*' --external class-validator --external class-transformer
}
bundle apps/sirius-api/src/main.ts "$OUT/sirius.js"
bundle apps/sirius-api/src/included/admin.ts "$OUT/admin.js"
(cd "$LLAMA" && bun build packages/remote/src/server/included-relay.ts --target bun --outfile "$OUT/relay.js")
(cd "$PEN" && bun build packages/agentchat/src/adapters/registry.ts packages/agentchat/src/config/types.ts --target bun --outdir "$OUT/core/src" &&
 bun build packages/config/src/files/agents.ts --target bun --outfile "$OUT/agents.js" &&
 bun build packages/config/src/files/operator-paths.ts --target bun --outfile "$OUT/config/src/files/operator-paths.js")
(cd "$OUT" && shasum -a 256 *.js *.json *.ts *.yaml launch.sh core/src/adapters/* core/src/config/* core/src/*.node config/src/files/* > SHA256SUMS)
