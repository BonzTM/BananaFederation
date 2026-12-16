#!/usr/bin/env bash
# Check examples offline with a cached image and a read-only rules directory.
set -euo pipefail
readonly image=prom/prometheus:v3.5.0@sha256:63805ebb8d2b3920190daf1cb14a60871b16fd38bed42b857a3182bc621f4996
check_rules() {
    timeout 40 docker run --rm --pull=never --network none --read-only \
        --tmpfs /tmp:rw,size=64m -v "$PWD/docs/examples:/rules:ro" -w /rules \
        --entrypoint /bin/promtool "$image" "$1" rules "$2"
}
check_rules check bananafederation.rules.yml
check_rules test bananafederation.test.yml
