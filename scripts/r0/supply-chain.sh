#!/usr/bin/env bash
# Run on a clean Linux x86-64 agent. Never print findings containing source text.
set -euo pipefail
umask 077
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
case "${1:-}" in
  source) [[ $# == 1 ]] ;;
  pilot) [[ $# == 2 && $2 =~ ^sha256:[a-f0-9]{64}$ ]] ;;
  image) [[ $# == 2 && $2 =~ ^ghcr\.io/[a-z0-9._-]+/phoenix-erp-v3/(api|web|pilot)@sha256:[a-f0-9]{64}$ ]] ;;
  *) echo 'Usage: supply-chain.sh source | image <immutable OCI reference> | pilot <local image digest>' >&2; exit 2 ;;
esac
[[ $(uname -sm) == 'Linux x86_64' ]]
version=0.77.0
digest=c9504e6ff8184b91e8e7266c84ad8538f76347f1e5488e07cb083855883cd9a6
mkdir -p tmp/r0
scratch=$(mktemp -d "$PWD/tmp/r0/scan.XXXXXXXX")
archive="$scratch/trivy.tar.gz"
if [[ -n ${R0_SCANNER_ARCHIVE:-} ]]; then
  cp "$R0_SCANNER_ARCHIVE" "$archive"
else
  curl -fLsS --retry 3 --max-time 180 --proto '=https' --proto-redir '=https' \
    "https://github.com/aquasecurity/trivy/releases/download/v$version/trivy_${version}_Linux-64bit.tar.gz" -o "$archive"
fi
echo "$digest  $archive" | sha256sum --check --status
tar -xzf "$archive" -C "$scratch" trivy
# Populate or refresh the advisory DB on a new runner. Never skip DB freshness checks.
"$scratch/trivy" image --download-db-only --no-progress --timeout 5m
kind=$1
if [[ $1 == pilot ]];then
  kind=image
  docker save -o "$scratch/pilot.tar" "$2"
  "$scratch/trivy" image --input "$scratch/pilot.tar" --offline-scan --no-progress --format cyclonedx --output "$scratch/pilot.cdx.json"
  node -e 'const report=require(process.argv[1]);if(!report.components?.length)process.exit(1)' "$scratch/pilot.cdx.json"
  echo "PILOT_SBOM=$(sha256sum "$scratch/pilot.cdx.json" | cut -d' ' -f1)"
  args=(image --input "$scratch/pilot.tar" --scanners vuln,secret)
elif [[ $1 == source ]]; then
  mkdir "$scratch/input"
  # Scan tracked delivery inputs only, never the operator's local environment.
  git archive HEAD -- .github/workflows apps scripts nginx deploy docker-compose.yml docker-compose.staging.yml \
    package.json pnpm-lock.yaml pnpm-workspace.yaml migrations | tar -xf - -C "$scratch/input"
  args=(fs --scanners vuln,secret,misconfig --include-dev-deps "$scratch/input")
else
  args=(image --image-src docker --scanners vuln,secret "$2")
fi
# A tool/database failure must not look like a clean report. Keep only counts in CI logs.
"$scratch/trivy" "${args[@]:0:1}" --list-all-pkgs --offline-scan --format json --severity HIGH,CRITICAL --no-progress --timeout 12m \
  "${args[@]:1}" | node scripts/r0/scan-result.mjs "$kind"
if [[ $1 == pilot && ${R0_CAPTURE_CANDIDATE:-0} == 1 ]]; then
  # Retain precisely the bytes Trivy consumed. Existing evidence must never be overwritten.
  mkdir -m 700 tmp/r0/candidate
  mv "$scratch/pilot.tar" "$scratch/pilot.cdx.json" tmp/r0/candidate/
fi
