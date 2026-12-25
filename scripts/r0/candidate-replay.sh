#!/usr/bin/env bash
# No build, tag selection or deployment. Run only against the current run's trusted archive.
set -euo pipefail
[[ $# == 0 ]]
id=$(node scripts/r0/candidate.mjs verify)
[[ $id =~ ^sha256:[0-9a-f]{64}$ ]]
docker load --input tmp/r0/candidate/pilot.tar >/dev/null
actual=$(docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' "$id")
[[ "$actual" == "$id linux/amd64" ]]
bash scripts/r0/image-smoke.sh "$id"
printf 'PILOT_REPLAY=PASS config=%s\n' "$id"
