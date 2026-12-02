#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../apps/api"
container=$(docker run -d --rm -p 127.0.0.1::5432 -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=egg_daily_fixture postgres:18-alpine -c track_commit_timestamp=on)
trap 'docker stop "$container" >/dev/null' EXIT
for attempt in {1..60}; do
  if docker exec "$container" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then break; fi
  sleep 1
done
docker exec "$container" createdb -U postgres egg_daily_posting_fixture
binding=$(docker port "$container" 5432/tcp)
export EGG_DAILY_PG_PORT="${binding##*:}"
export EGG_DAILY_POSTING_PORT="$EGG_DAILY_PG_PORT"
./node_modules/.bin/jest --runInBand --runTestsByPath src/modules/wms/egg-daily.pg.spec.ts src/modules/wms/egg-daily-inbound.pg.spec.ts

docker exec "$container" createdb -U postgres installments_fixture
OFFICIAL_INVENTORY_PG_URL="postgresql://postgres@127.0.0.1:$EGG_DAILY_PG_PORT/installments_fixture" \
  ./node_modules/.bin/jest --runInBand --runTestsByPath src/modules/sales-v2/services/production-inbound-documents.pg.spec.ts \
  -t 'includes committed formal installments'
