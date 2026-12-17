#!/usr/bin/env bash
# Only synthetic data. No existing database, volume, credentials or network.
set -euo pipefail
umask 077
if [[ ! -f dist/tools/archiveVerify.js ]] || ! compgen -G 'dist/core/db/migrations/*.js' >/dev/null; then
    echo 'Build the bridge with corepack pnpm run build before the restore rehearsal.' >&2
    exit 1
fi
root=$(mktemp -d /tmp/bananafederation-restore.XXXXXXXX)
db=bananafederation_test_restore
container=''
image=postgres:16.16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d

cleanup_fixture() {
    if [[ -n $container ]]; then timeout 20 docker stop "$container" >/dev/null; fi
    rm -rf -- "$root"
}
trap cleanup_fixture EXIT

start_fixture() {
    local socket="$root/$1" i
    mkdir "$socket"
    # Only PostgreSQL and this user can reach the socket inside the private parent.
    chmod 777 "$socket"
    container=$(timeout 30 docker run --pull=never -d --rm --network none \
        --mount "type=bind,source=$socket,target=/socket" \
        --tmpfs /var/lib/postgresql/data:rw,size=512m \
        -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB="$db" \
        "$image" -c listen_addresses='' -c unix_socket_directories=/var/run/postgresql,/socket)
    for ((i=0;i<50;i++)); do
        # The entrypoint also opens this socket during initdb. Only the final server runs as PID 1.
        if timeout 3 docker exec "$container" grep -qx postgres /proc/1/comm &&
            timeout 3 docker exec "$container" pg_isready -h /socket -U postgres -d "$db" >/dev/null; then
            return 0
        fi
        sleep 0.2
    done
    echo "PostgreSQL did not finish starting for the $1 fixture." >&2
    return 1
}

fingerprint_fixture() {
    timeout 25 docker exec -i "$container" psql -h /socket -XqAt -v ON_ERROR_STOP=1 -U postgres -d "$1" <<'SQL' | sha256sum
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT row_to_json(t) FROM addon_archive_channels t ORDER BY "channelId";
SELECT row_to_json(t) FROM addon_archive_messages t ORDER BY "messageId";
SELECT row_to_json(t) FROM addon_archive_files t ORDER BY kind,"sourceId";
SELECT row_to_json(t) FROM addon_archive_members t ORDER BY "guildId","userId";
SELECT row_to_json(t) FROM addon_history_optouts t ORDER BY "discordUserId";
SELECT name FROM addon_migrations ORDER BY name;
SELECT name FROM "SequelizeMeta" ORDER BY name;
COMMIT;
SQL
}

capture_fixture() {
    local label=$1
    timeout 30 docker exec "$container" pg_dump -h /socket -U postgres -Fc --no-owner --no-privileges "$db" > "$root/db.dump"
    timeout 20 tar -C "$root" -cf - db.dump volume | timeout 20 age -r "$recipient" -o "$root/$label.age"
    rm "$root/db.dump"
}

restore_fixture() {
    local label=$1 target=$2
    mkdir "$root/$label"
    timeout 20 age -d -i "$root/key" "$root/$label.age" | timeout 20 tar -C "$root/$label" -xf -
    timeout 30 docker exec -i "$container" pg_restore -h /socket -U postgres -d "$target" \
        --single-transaction --exit-on-error < "$root/$label/db.dump"
}

verify_fixture() {
    local label=$1 target=$2 expected=$3 filter=$4 rc=0
    env -u BF_DB_PASS_FILE BF_DB_DIALECT=postgres BF_DB_HOST="$root/check" \
        BF_DB_USER=postgres BF_DB_NAME="$target" BF_DB_PASS=fixture BF_DB_PORT=5432 \
        BF_ARCHIVE_DIR="$root/$label/volume" timeout 25 node dist/tools/archiveVerify.js > "$root/result" || rc=$?
    [[ $rc == "$expected" ]]
    jq -e "$filter" "$root/result" >/dev/null
}

check_faults() {
    local blobs=("$root"/latest/volume/files/*/*) blob
    [[ ${#blobs[@]} == 3 ]]
    blob=${blobs[0]}
    mv "$blob" "$root/saved"
    verify_fixture latest "$db" 2 '.files.missing==1'
    head -c 4096 /dev/zero > "$blob"
    verify_fixture latest "$db" 2 '.files.corrupt==1'
    mv "$root/saved" "$blob"
    verify_fixture older "$db" 2 '.files.missing==1'
    verify_fixture latest older 2 '.files.orphans==1'
}

start_fixture seed
timeout 30 node --import tsx test/rehearsal/archive.ts seed "$root"
age-keygen -o "$root/key" 2>"$root/keygen.log"
recipient=$(age-keygen -y "$root/key")
capture_fixture older
timeout 30 node --import tsx test/rehearsal/archive.ts append "$root"
fingerprint_fixture "$db" > "$root/expected"
capture_fixture latest
timeout 20 docker stop "$container" >/dev/null
container=''
rm -r -- "$root/volume"

start_fixture check
timeout 10 docker exec "$container" createdb -h /socket -U postgres older
restore_fixture older older
restore_fixture latest "$db"
verify_fixture older older 0 '.ok and .messages==4 and .files.verified==2'
fingerprint_fixture older > "$root/previous"
different=0
cmp -s "$root/expected" "$root/previous" || different=$?
[[ $different == 1 ]]
fingerprint_fixture "$db" > "$root/restored"
cmp "$root/expected" "$root/restored"
check_faults
timeout 30 node --import tsx test/rehearsal/archive.ts check "$root"
verify_fixture latest "$db" 0 '.ok and .messages==5 and .stored==4 and .files.verified==3'
echo "Restore passed. Stale pair, mixed snapshots, missing and corrupt bytes detected."
cat "$root/result"
