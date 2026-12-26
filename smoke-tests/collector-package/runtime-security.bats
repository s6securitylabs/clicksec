#!/usr/bin/env bats

# Package regression for P8-SUPPLY-CHAIN. These floors come from Alpine's
# v3.23/main security database (verified 2026-10-31), not scanner suppressions.
# Keep them equal to the floors in docker/otel-collector/Dockerfile.
# Pass the immutable image ID of the actual shipping Collector build.
@test "Collector runtime contains the fixed OpenSSL and musl packages" {
  [[ "${CLICKSEC_COLLECTOR_IMAGE:-}" =~ ^sha256:[a-f0-9]{64}$ ]]
  run docker run --rm --network none --read-only \
    --entrypoint /bin/sh "$CLICKSEC_COLLECTOR_IMAGE" -eu -c '
    for requirement in ca-certificates=20261020-r0 libcrypto3=3.5.9-r0 libssl3=3.5.9-r0 musl=1.2.5-r24 musl-utils=1.2.5-r24 zlib=1.3.2-r1; do
      package=${requirement%=*}
      minimum=${requirement#*=}
      installed=$(awk -v package="$package" '\''
        BEGIN { RS=""; FS="\n" }
        { name=""; version="";
          for (i=1; i<=NF; i++) {
            if ($i ~ /^P:/) name=substr($i,3)
            if ($i ~ /^V:/) version=substr($i,3)
          }
          if (name == package) print version
        }'\'' /lib/apk/db/installed)
      test -n "$installed"
      printf "%s installed=%s minimum=%s\n" "$package" "$installed" "$minimum"
      test "$(apk version -t "$installed" "$minimum")" != "<"
    done
  '
  printf '%s\n' "$output"
  [ "$status" -eq 0 ]
}
