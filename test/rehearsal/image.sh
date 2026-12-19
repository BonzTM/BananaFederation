#!/usr/bin/env bash
# Check a local candidate against isolated PostgreSQL without live bot credentials.
set -euo pipefail
image=${1:?Supply one local image ID}
[[ $# == 1 && $image =~ ^sha256:[a-f0-9]{64}$ ]]
timeout 90 .github/scripts/check-image-credentials.sh "$image"
sha256sum deploy/fluxer-bridge.sql deploy/migrate-from-bifrost.sql deploy/fluxer-compatibility.json |
    timeout 30 docker run --rm -i --network none --entrypoint sha256sum "$image" --check -
bash test/rehearsal/compose.sh "$image"
