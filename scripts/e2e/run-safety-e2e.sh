#!/usr/bin/env bash
# End-to-end check of the Module 4 (safety) flow against the real Docker Compose stack.
#
#   scripts/e2e/run-safety-e2e.sh            build, start, run the flow, tear down
#   KEEP_STACK=1 scripts/e2e/run-safety-e2e.sh   leave the stack running afterwards
#   NO_BUILD=1   scripts/e2e/run-safety-e2e.sh   reuse the images already built
#
# Uses its own PostGIS volume (shuttle_postgis_e2e), so dev data is never read or wiped.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
COMPOSE=(docker compose -p ecocommute-e2e -f docker-compose.yml -f scripts/e2e/docker-compose.e2e.yml)
SERVICES=(postgis auth booking routing-engine safety-service gateway)

# Container names are fixed in docker-compose.yml, so a running dev stack would collide.
running="$(docker ps --format '{{.Names}}' | grep -E '^shuttle_' || true)"
if [ -n "$running" ]; then
  echo "A shuttle_* stack is already running:"; echo "$running"
  echo "Stop it first (docker compose down, without -v to keep your data)." >&2
  exit 2
fi

[ -d services/safety/node_modules/ws ] || (cd services/safety && npm ci --silent)

cleanup() {
  status=$?
  if [ $status -ne 0 ]; then
    echo "---- last safety/gateway/booking/auth logs ----"
    "${COMPOSE[@]}" logs --no-color --tail 60 safety-service gateway booking auth || true
  fi
  if [ "${KEEP_STACK:-0}" != "1" ]; then
    "${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  fi
  exit $status
}
trap cleanup EXIT

if [ "${NO_BUILD:-0}" = "1" ]; then
  "${COMPOSE[@]}" up -d "${SERVICES[@]}"
else
  "${COMPOSE[@]}" up -d --build "${SERVICES[@]}"
fi

wait_for() { # url, label
  for _ in $(seq 1 90); do
    if curl -fsS "$1" >/dev/null 2>&1; then echo "ready: $2"; return 0; fi
    sleep 2
  done
  echo "timed out waiting for $2 ($1)" >&2; return 1
}
wait_for http://localhost:18080/health gateway
wait_for http://localhost:3001/health auth
wait_for http://localhost:3002/health booking
wait_for http://localhost:14400/healthz safety-service

node scripts/e2e/safety-flow.mjs
