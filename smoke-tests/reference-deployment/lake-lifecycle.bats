#!/usr/bin/env bats

setup_file() {
  export CLICKSEC_LAKE_RUN_ID="${CLICKSEC_LAKE_RUN_ID:-p08p06-life}"
  export CLICKSEC_LAKE_LIFECYCLE_OUTPUT="${BATS_FILE_TMPDIR}/lake-lifecycle.out"
}

@test "maintenance runtime exposes bounded commands and no continuous reader" {
  run rg -n \
    'validateFromSnapshot|expireOlderThan|continuous ingest authority is prohibited' \
    docker/iceberg-maintenance \
    smoke-tests/reference-deployment/lake-admission/maintenanceprobe/MaintenanceAdmissionProbe.java
  [ "$status" -eq 0 ]
  run rg -ni 'kafka.*(consumer|bootstrap)|connect-distributed' docker/iceberg-maintenance
  [ "$status" -eq 1 ]
}

@test "real lake lifecycle preserves rows and compacts exact files" {
  run scripts/clicksec/lake-lifecycle-proof.sh "$CLICKSEC_LAKE_RUN_ID"
  printf '%s\n' "$output" >"$CLICKSEC_LAKE_LIFECYCLE_OUTPUT"
  if [ "$status" -ne 0 ]; then
    printf '%s\n' "$output" >&3
  fi
  printf '%s\n' "$output" | sed -n '/^PASS /p' >&3
  [ "$status" -eq 0 ]
  [[ "$output" == *"PASS lifecycle"* ]]
  [[ "$output" == *"lostResponse=looked-up"* ]]
  [[ "$output" == *"staleBase=blocked"* ]]
  [[ "$output" == *"competingCommit=blocked"* ]]
  [[ "$output" == *"ambiguousOwnership=preserved"* ]]
  [[ "$output" == *"inputFiles=21 outputFiles=1"* ]]
  [[ "$output" == *"queryHash=unchanged"* ]]
  [[ "$output" == *"queryBound=PASS"* ]]
  [[ "$output" == *"cleanup=zero"* ]]
}
