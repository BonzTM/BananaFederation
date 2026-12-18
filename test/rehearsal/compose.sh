#!/usr/bin/env bash
# No live bots or existing volumes. Both fixture networks are internal.
set -euo pipefail
umask 077
image=${1:?image ID expected}
[[ $# == 1 && $image =~ ^sha256:[a-f0-9]{64}$ ]]
unset COMPOSE_FILE COMPOSE_PROJECT_NAME COMPOSE_ENV_FILES
work=$(mktemp -d /tmp/bf-compose.XXXXXXXX)
project="bfcheck-${work##*.}"
project=${project,,}
owns_project=false
cleanup_fixture() {
    local status=0
    if [[ $owns_project == true ]]; then
        fixture down -v --timeout 8 >/dev/null || status=$?
    fi
    rm -rf -- "$work"
    return "$status"
}
trap cleanup_fixture EXIT
cp docker-compose*.yml test/rehearsal/{compose,image}.mjs "$work/"
mkdir "$work/deploy"
install -m 0644 deploy/init-postgres.sql "$work/deploy/"
cd "$work"
for file in admin bridge; do
  openssl rand -hex 24 >"$file"
  chmod 0444 "$file"
done
touch .env
export BF_IMAGE="$image" BF_ADMIN_PASSWORD_PATH="$work/admin" BF_BRIDGE_PASSWORD_PATH="$work/bridge"
for f in docker-compose.yml docker-compose-dev.yml docker-compose-aio.yml; do
   timeout 15 docker compose -f "$f" -p "$project" config -q
   printf 'Valid %s\n' "$f"
done
cat >isolated.yml <<'YAML'
networks:
  default:
    internal: true
services:
  postgres:
    restart: "no"
  bananafederation:
    restart: "no"
YAML
fixture() {
   timeout 100 docker compose -f docker-compose-aio.yml -f isolated.yml -p "$project" "$@"
}
count=$(timeout 10 docker ps -aq --filter "label=com.docker.compose.project=$project")
volumes=$(timeout 10 docker volume ls -q --filter "label=com.docker.compose.project=$project")
networks=$(timeout 10 docker network ls -q --filter "label=com.docker.compose.project=$project")
[[ -z $count && -z $volumes && -z $networks ]]
fixture config --format json | jq -e '.networks | length == 2 and all(.internal == true)' >/dev/null
owns_project=true
fixture up -d --pull never --wait --wait-timeout 55 postgres
fixture run -T --rm --no-deps --pull never bananafederation node --input-type=module <image.mjs
for phase in fresh restart; do
    fixture run -T --rm --no-deps --pull never -e MIGRATION_PHASE="$phase" \
        bananafederation node --input-type=module <compose.mjs
done
