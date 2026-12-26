#!/bin/sh

set -eu

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
proof_suffix="$(date +%s)-$$"
proof_project="clicksec-journald-proof-$proof_suffix"
proof_network="clicksec-journald-proof-$proof_suffix"
proof_sink="clicksec-journald-proof-sink-$proof_suffix"
proof_journal_volume="clicksec-journald-proof-journal-$proof_suffix"
proof_fixture_image="clicksec/journald-proof-fixture:$proof_suffix"
proof_unit=clicksec-proof.service
proof_agent_image='clicksec/linux-agent-journald:collector0.167.0-systemd255.4-1ubuntu8.17-r2'

export CLICKSEC_ENVIRONMENT=runtime-proof
export CLICKSEC_HOST_NAME=clicksec-journald-proof
export CLICKSEC_INGESTION_TOKEN=test-only-token
export CLICKSEC_JOURNALD_IMAGE="$proof_agent_image"
export CLICKSEC_JOURNAL_PATH=/var/log/journal
export CLICKSEC_JOURNAL_UNITS=$proof_unit
export CLICKSEC_OTLP_ENDPOINT="http://$proof_sink:4318"
export CLICKSEC_PROOF_JOURNAL_VOLUME="$proof_journal_volume"
export CLICKSEC_PROOF_NETWORK="$proof_network"
export CLICKSEC_PROOF_AGENT_IMAGE="$proof_agent_image"

compose() {
  docker compose \
    --project-name "$proof_project" \
    -f "$script_dir/docker-compose.journald.yml" \
    -f "$script_dir/runtime-proof.compose.yml" \
    "$@"
}

cleanup() {
  set +e
  compose down --volumes --remove-orphans >/dev/null 2>&1
  docker rm --force --volumes "$proof_sink" >/dev/null 2>&1
  docker network rm "$proof_network" >/dev/null 2>&1
  docker volume rm "$proof_journal_volume" >/dev/null 2>&1
  docker image rm "$proof_fixture_image" >/dev/null 2>&1
}

handle_signal() {
  signal_status=$1
  trap - EXIT HUP INT TERM
  cleanup
  exit "$signal_status"
}

trap cleanup EXIT
trap 'handle_signal 129' HUP
trap 'handle_signal 130' INT
trap 'handle_signal 143' TERM

fail() {
  printf 'journald runtime proof failed: %s\n' "$1" >&2
  exit 1
}

inspect_candidate_image() {
  inspected_id=$(
    docker image inspect "$proof_agent_image" --format '{{.Id}}'
  ) || fail 'prebuilt proof image is unavailable'
  printf '%s\n' "$inspected_id" \
    | grep -Eq '^sha256:[a-f0-9]{64}$' \
    || fail 'prebuilt proof image ID is malformed'
  printf '%s\n' "$inspected_id"
}

wait_for_agent() {
  attempt=0
  while [ "$attempt" -lt 60 ]; do
    if compose logs clicksec-linux-agent 2>&1 \
      | grep -q 'Everything is ready'; then
      return 0
    fi
    attempt=$((attempt + 1))
    sleep 1
  done
  compose logs --tail 100 clicksec-linux-agent >&2 || true
  fail 'agent did not become ready'
}

wait_for_sink() {
  attempt=0
  while [ "$attempt" -lt 30 ]; do
    if docker logs "$proof_sink" 2>&1 | grep -q 'Everything is ready'; then
      return 0
    fi
    attempt=$((attempt + 1))
    sleep 1
  done
  docker logs "$proof_sink" >&2 || true
  fail 'disposable OTLP sink did not become ready'
}

marker_count() {
  docker logs "$proof_sink" 2>&1 \
    | awk -v marker="$1" 'index($0, marker) { count++ } END { print count + 0 }'
}

assert_source_marker() {
  marker=$1
  docker run --rm \
    --volume "$proof_journal_volume:/journal:ro" \
    --entrypoint /usr/bin/journalctl \
    "$proof_agent_image" \
    --directory=/journal \
    --unit="$proof_unit" \
    --output=cat \
    --no-pager \
    | grep -Fq "$marker" \
    || fail "fixture does not contain marker for $proof_unit"
}

assert_runtime_notices() {
  docker run --rm \
    --entrypoint /bin/sh \
    "$proof_agent_image" \
    -eu -c '
      test -s /licenses/clicksec/LICENSE
      test -s /licenses/opentelemetry-collector/LICENSE
      test -s /licenses/opentelemetry-collector/NOTICE
      test -s /licenses/opentelemetry-collector/otel-collector-licenses.csv
      test -s /licenses/go/LICENSE
      test -s /usr/share/doc/systemd/copyright
    '
}

dump_diagnostics() {
  printf '%s\n' '--- runtime proof agent diagnostics ---' >&2
  compose logs --tail 100 clicksec-linux-agent >&2 || true
  printf '%s\n' '--- runtime proof sink diagnostics ---' >&2
  docker logs --tail 100 "$proof_sink" >&2 || true
}

wait_for_marker() {
  marker=$1
  attempt=0
  while [ "$attempt" -lt 90 ]; do
    if [ "$(marker_count "$marker")" -ge 1 ]; then
      return 0
    fi
    attempt=$((attempt + 1))
    sleep 1
  done
  dump_diagnostics
  fail "marker did not reach disposable sink: $marker"
}

wait_for_agent_consumption() {
  marker=$1
  attempt=0
  while [ "$attempt" -lt 90 ]; do
    if compose logs clicksec-linux-agent 2>&1 | grep -Fq "$marker"; then
      printf 'queued_marker_consumed=1\n'
      return 0
    fi
    attempt=$((attempt + 1))
    sleep 1
  done
  dump_diagnostics
  fail "agent did not visibly consume queued marker: $marker"
}

write_fixture_record() {
  marker=$1
  timestamp=$(date +%s%6N)
  printf '%s\n' \
    "__REALTIME_TIMESTAMP=$timestamp" \
    '_BOOT_ID=11111111111111111111111111111111' \
    '_MACHINE_ID=22222222222222222222222222222222' \
    '_HOSTNAME=clicksec-journald-fixture' \
    "_SYSTEMD_UNIT=$proof_unit" \
    'SYSLOG_IDENTIFIER=clicksec-journald-proof' \
    'PRIORITY=6' \
    "MESSAGE=$marker" \
    '' \
    | docker run --rm --interactive \
      --volume "$proof_journal_volume:/out" \
      "$proof_fixture_image" \
      --output=/out/proof.journal \
      - \
      >/dev/null
  assert_source_marker "$marker"
}

[ "$(uname -m)" = x86_64 ] || fail 'host is not Linux amd64'
[ -r /etc/machine-id ] || fail '/etc/machine-id is unreadable'
command -v docker >/dev/null 2>&1 || fail 'Docker is unavailable'

if [ "${CLICKSEC_PROOF_USE_EXISTING_IMAGE:-0}" = 1 ]; then
  candidate_image_id=$(inspect_candidate_image)
else
  compose build --pull
  candidate_image_id=$(inspect_candidate_image)
fi
printf 'candidate_image_id=%s\n' "$candidate_image_id"
assert_runtime_notices
docker build \
  --pull \
  --file "$script_dir/Dockerfile.journald-fixture" \
  --tag "$proof_fixture_image" \
  "$script_dir"
docker network create "$proof_network" >/dev/null
docker volume create "$proof_journal_volume" >/dev/null

write_fixture_record "clicksec-journald-proof-$proof_suffix-seed"
compose up -d --force-recreate clicksec-linux-agent
wait_for_agent

queued_marker="clicksec-journald-proof-$proof_suffix-queued"
write_fixture_record "$queued_marker"
wait_for_agent_consumption "$queued_marker"

# The debug branch proves the first process consumed the exact marker before
# recreation. The persistent OTLP branch remains unavailable and queued.
compose up -d --force-recreate clicksec-linux-agent
wait_for_agent

docker run --detach \
  --name "$proof_sink" \
  --network "$proof_network" \
  --volume "$script_dir/runtime-proof-sink.yaml:/etc/otelcol-contrib/config.yaml:ro" \
  --entrypoint /otelcol-contrib \
  "$proof_agent_image" \
  --config=/etc/otelcol-contrib/config.yaml \
  >/dev/null
wait_for_sink
wait_for_marker "$queued_marker"

restart_marker="clicksec-journald-proof-$proof_suffix-restart"
write_fixture_record "$restart_marker"
wait_for_marker "$restart_marker"

# A second recreation must not replay either journal cursor.
compose up -d --force-recreate clicksec-linux-agent
wait_for_agent
sleep 8

queued_count=$(marker_count "$queued_marker")
restart_count=$(marker_count "$restart_marker")
[ "$queued_count" -eq 1 ] || fail "queued marker count was $queued_count"
[ "$restart_count" -eq 1 ] || fail "restart marker count was $restart_count"

final_candidate_image_id=$(inspect_candidate_image)
if [ "$final_candidate_image_id" != "$candidate_image_id" ]; then
  fail 'candidate image ID changed during proof'
fi

printf 'queued_marker_count=1\n'
printf 'restart_marker_count=1\n'
printf 'state_volume=%s_clicksec_agent_state\n' "$proof_project"
printf 'journal_fixture_volume=%s\n' "$proof_journal_volume"
printf 'journal_unit=%s\n' "$proof_unit"
