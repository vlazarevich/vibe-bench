#!/bin/sh
# Checks the compose deployment end to end: PostgreSQL, migrations, password login, the container health check, the
# reported version, persistence across a restart, and the documented backup and restore. Removes everything after.
# By default it builds the image from this checkout. Set VIBE_SMOKE_IMAGE=name:tag to test an already built image, or
# VIBE_SMOKE_RELEASE=<directory> to test a release's own compose.yml with the image it names.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
version=$(sed -n 's/^  "version": "\(.*\)",*$/\1/p' "$root/package.json")
VIBE_COMMIT=$(git -C "$root" rev-parse HEAD)
export VIBE_COMMIT COMPOSE_PROJECT_NAME=vibe-bench-smoke
build=--no-build
if [ -n "${VIBE_SMOKE_RELEASE:-}" ]; then
  cd "$VIBE_SMOKE_RELEASE"
  unset VIBE_IMAGE VIBE_VERSION
else
  cd "$root/deploy/docker"
  if [ -n "${VIBE_SMOKE_IMAGE:-}" ]; then
    export VIBE_IMAGE="${VIBE_SMOKE_IMAGE%:*}" VIBE_VERSION="${VIBE_SMOKE_IMAGE##*:}"
  else
    export VIBE_IMAGE=vibe-bench-smoke VIBE_VERSION=local
    build=--build
  fi
fi
export POSTGRES_PASSWORD="smoke-$(od -An -N8 -tx8 /dev/urandom | tr -d ' ')" VIBE_APP_PASSWORD=' smoke password '
export VIBE_HTTP_PORT="${VIBE_SMOKE_PORT:-18080}" VIBE_DOCKER_SUBNET=172.31.251.0/24 VIBE_CADDY_ADDRESS=172.31.251.10
base="http://127.0.0.1:$VIBE_HTTP_PORT"
temporary=$(mktemp -d)
cleanup() { docker compose down --volumes --remove-orphans >/dev/null 2>&1 || true; rm -rf "$temporary"; }
trap cleanup EXIT INT TERM
fail() { printf 'smoke: %s\n' "$*" >&2; docker compose logs --no-color dashboard >&2 || true; exit 1; }
docker compose up --detach $build --wait --wait-timeout 240 || fail 'services did not become healthy'
[ "$(curl -fsS "$base/api/health")" = '{"ok":true}' ] || fail 'health check failed'
running=$(curl -fsS "$base/api/version")
[ "$running" = "{\"version\":\"$version\",\"commit\":\"$VIBE_COMMIT\"}" ] || fail "unexpected version: $running"
curl -fsS "$base/api/access/session" | grep -q '"passwordRequired":true' || fail 'password mode is not active'
login() { curl -sS -c "$temporary/cookies" -o /dev/null -w '%{http_code}' -H "Origin: $base" -H 'content-type: application/json' --data "{\"password\":\"$1\"}" "$base/api/access/login"; }
suites() { curl -fsS -b "$temporary/cookies" "$base/api/suites"; }
[ "$(login 'wrong')" = 401 ] || fail 'a wrong password was accepted'
[ "$(login 'smoke password')" = 200 ] || fail 'the trimmed password was rejected'
[ "$(docker inspect --format '{{.State.Health.Status}}' "$(docker compose ps -q dashboard)")" = healthy ] || fail 'container health is not healthy'
applied=$(docker compose exec -T postgres psql -U vibe -d vibe -tAc 'SELECT count(*) FROM schema_migrations')
[ "$applied" = "$(find "$root/db/migrations" -name '*.sql' | wc -l | tr -d ' ')" ] || fail 'migrations are incomplete'
curl -fsS -o /dev/null -b "$temporary/cookies" -H "Origin: $base" -H 'content-type: application/json' \
  --data '{"definition":{"title":"Kept through restore","description":"","categories":[],"evaluation":{"conversion":"rating-control-v1","criteria":[],"rankingRules":[]},"materials":{"kind":"none"}}}' \
  "$base/api/suites" || fail 'a suite could not be created'
docker compose restart dashboard >/dev/null
docker compose up --detach $build --wait --wait-timeout 120 dashboard || fail 'dashboard did not recover after restart'
[ "$(login 'smoke password')" = 200 ] || fail 'login failed after restart'
saved=$(suites)
printf '%s' "$saved" | grep -q 'Kept through restore' || fail 'saved data was lost in a restart'

# The commands in docs/deployment.md, with the database volume lost in between.
docker compose exec -T postgres pg_dump -U vibe vibe > "$temporary/backup.sql" || fail 'backup failed'
docker compose down --volumes >/dev/null 2>&1
docker compose up --detach --wait --wait-timeout 120 postgres || fail 'an empty database did not start'
docker compose exec -T postgres dropdb -U vibe --force vibe || fail 'the database could not be replaced'
docker compose exec -T postgres createdb -U vibe vibe || fail 'the database could not be replaced'
docker compose exec -T postgres psql -U vibe -d vibe -q -v ON_ERROR_STOP=1 --single-transaction < "$temporary/backup.sql" >/dev/null || fail 'restore failed'
docker compose up --detach $build --wait --wait-timeout 120 || fail 'dashboard did not start on the restored database'
[ "$(login 'smoke password')" = 200 ] || fail 'login failed after restore'
[ "$(suites)" = "$saved" ] || fail 'the restored suites differ'
printf 'smoke: compose deployment passed\n'
