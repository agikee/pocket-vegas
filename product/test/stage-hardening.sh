#!/bin/sh
# Run inside the private Linux VM from the same product source used for the image.
set -eu
root=$(CDPATH='' cd -- "$(dirname "$0")/.." && pwd)
candidate=${PV_PRODUCT_IMAGE:?Set PV_PRODUCT_IMAGE to an already built local candidate}
image_id=$(docker image inspect --format '{{.Id}}' "$candidate")
runner=pocketvegas-hardening:${image_id#sha256:}
docker build --build-arg "PV_PRODUCT_IMAGE=$candidate" -t "$runner" - < "$root/test/hardening.Dockerfile"
# All database state is created under /tmp by the unprivileged test user.
docker run --rm --init --read-only --network none --cap-drop ALL --security-opt no-new-privileges \
  --tmpfs /tmp:rw,nosuid,nodev,mode=1777,size=768m --shm-size 128m \
  --mount "type=bind,src=$root/test,dst=/app/test,readonly" \
  --mount "type=bind,src=$root/bin/local-db.py,dst=/app/bin/local-db.py,readonly" \
  "$runner" --test --test-concurrency=1 test/dinner.test.js test/server-hardening.test.js test/room-capacity.js
