#!/usr/bin/env bash
# Check examples offline with a cached image and a read-only rules directory.
set -euo pipefail
readonly image=prom/prometheus:v3.5.0@sha256:63805ebb8d2b3920190daf1cb14a60871b16fd38bed42b857a3182bc621f4996
# Stage only public examples so the non-root image can read a private checkout.
work=$(mktemp -d)
trap 'rm -r -- "$work"' EXIT
install -d -m 0755 "$work/rules"
install -m 0444 docs/examples/bananafederation.{rules,test}.yml "$work/rules/"
check_rules() {
    timeout 40 docker run --rm --pull=never --network none --read-only \
        --tmpfs /tmp:rw,size=64m -v "$work/rules:/rules:ro" -w /rules \
        --entrypoint /bin/promtool "$image" "$1" rules "$2"
}
check_rules check bananafederation.rules.yml
check_rules test bananafederation.test.yml
