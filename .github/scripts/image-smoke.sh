#!/usr/bin/env bash
# Boots the NestJS + Angular server image against the job's Postgres and Valkey services,
# checks liveness, localized pages, i18n redirect, and API 404 isolation, then stops it with
# SIGTERM and expects a clean exit.
#
#   .github/scripts/image-smoke.sh <image reference>
set -euo pipefail

IMAGE="${1:?usage: image-smoke.sh <image reference>}"
PORT="${SMOKE_PORT:-3000}"
BASE="http://localhost:${PORT}"
NAME=chat-rsa-smoke

# The server's own output is the first thing to read when a check fails.
trap 'docker logs "$NAME" || true; docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT

docker run -d --name "$NAME" --network host \
  -e PORT="$PORT" \
  -e DATABASE_URL=postgres://chat:chat@localhost:5432/chat \
  -e VALKEY_URL=redis://localhost:6379 \
  -e JWT_SECRET="$(openssl rand -base64 48)" \
  -e APP_ORIGINS="$BASE" \
  "$IMAGE"
curl --silent --fail --retry 30 --retry-delay 1 --retry-all-errors -o /dev/null "$BASE/api/health"

# expect <what> <actual> <expected>
expect() {
  echo "$1: $2"
  test "$2" = "$3"
}
status() { curl --silent --output /dev/null --write-out '%{http_code}' "$@"; }

expect "GET /api/health" "$(status "$BASE/api/health")" 200
expect "GET /api/does-not-exist returns 404" "$(status "$BASE/api/does-not-exist")" 404
expect "GET /robots.txt" "$(status "$BASE/robots.txt")" 200
expect "GET /es/" "$(status "$BASE/es/")" 200
expect "GET /en/chat" "$(status "$BASE/en/chat")" 200
expect "GET / redirects to a locale" "$(status "$BASE/")" 302
expect "runs without root" "$(docker exec "$NAME" id -u)" 1000

docker stop --time 10 "$NAME" >/dev/null
expect "exit code after SIGTERM" "$(docker inspect --format '{{.State.ExitCode}}' "$NAME")" 0
