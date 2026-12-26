#!/usr/bin/env bash
set -euo pipefail

fail() {
  printf 'clicksec journald start: %s\n' "$1" >&2
  exit 1
}

if [[ $# -ne 2 ]]; then
  fail 'usage: start-journald.sh RELEASE_BUNDLE EXPECTED_SHA256SUMS_SHA256'
fi

release_bundle=$1
expected_release_checksums_sha256=$2
if [[ ! $expected_release_checksums_sha256 =~ ^[0-9a-f]{64}$ ]]; then
  fail 'expected checksum must be the 64-character lowercase SHA-256 from the separately authenticated release record'
fi
if [[ ! -d $release_bundle ]]; then
  fail 'release bundle directory is missing'
fi
release_bundle=$(CDPATH='' cd -- "$release_bundle" && pwd)

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
compose_file=$script_dir/docker-compose.journald.yml
checksums_file=$release_bundle/SHA256SUMS
release_environment=$release_bundle/release.env
release_loader=$release_bundle/release_bundle.py

for required_file in .env "$compose_file" "$checksums_file" \
  "$release_environment" "$release_loader"; do
  if [[ ! -f $required_file || -L $required_file ]]; then
    fail "required regular file is missing or unsafe: $required_file"
  fi
done

if grep -Eq '^[[:space:]]*(export[[:space:]]+)?CLICKSEC_JOURNALD_IMAGE[[:space:]]*=' .env; then
  fail 'operator .env must not contain CLICKSEC_JOURNALD_IMAGE'
fi

actual_release_checksums_sha256=$(sha256sum -- "$checksums_file")
actual_release_checksums_sha256=${actual_release_checksums_sha256%% *}
if [[ $actual_release_checksums_sha256 != "$expected_release_checksums_sha256" ]]; then
  fail 'SHA256SUMS does not match the separately authenticated release record'
fi

(cd -- "$release_bundle" && sha256sum --strict -c SHA256SUMS)

image_lock_count=$(awk '/^CLICKSEC_JOURNALD_IMAGE=[^[:space:]]+$/ { count++ } END { print count + 0 }' "$release_environment")
if [[ $image_lock_count -ne 1 ]]; then
  fail 'checked release.env must contain exactly one CLICKSEC_JOURNALD_IMAGE lock'
fi

umask 077
python3 "$release_loader" load "$release_bundle"
chmod 600 .env "$release_environment"

compose=(
  env -u CLICKSEC_JOURNALD_IMAGE
  docker compose
  --env-file .env
  --env-file "$release_environment"
  -f "$compose_file"
)
"${compose[@]}" config --quiet
"${compose[@]}" up -d
