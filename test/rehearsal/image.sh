#!/usr/bin/env bash
# Run a locally built candidate, without any bot credentials or external services.
set -euo pipefail
image=${1:?Supply one local image ID}
[[ $# == 1 && $image =~ ^sha256:[a-f0-9]{64}$ ]]
timeout 90 .github/scripts/check-image-credentials.sh "$image"
timeout 60 docker run --rm -i --pull=never --network none --read-only \
    --cap-drop ALL --security-opt no-new-privileges:true \
    --tmpfs /config:uid=1000,gid=1000,size=64m --tmpfs /tmp:size=16m \
    "$image" node --input-type=module <test/rehearsal/image.mjs
