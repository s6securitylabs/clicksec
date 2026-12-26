#!/usr/bin/env bash
set -euo pipefail

container="clicksec-p8-admission-clickhouse"
database="clicksec_p8_admission"

cleanup() {
    docker rm -f "${container}" >/dev/null 2>&1 || true
}
trap cleanup EXIT

if docker container inspect "${container}" >/dev/null 2>&1; then
    echo "BLOCKED scratch container already exists: ${container}" >&2
    exit 1
fi

docker run -d --name "${container}" \
    -e CLICKHOUSE_SKIP_USER_SETUP=1 \
    clickhouse/clickhouse-server:26.5-alpine@sha256:c6c0e2d58e20db9b933f0236a9c65b12e3b49bf27a8a4058193f2ea43224d26f >/dev/null

ready=0
for _ in $(seq 1 60); do
    if docker exec "${container}" clickhouse-client --query 'SELECT 1' \
        >/dev/null 2>&1; then
        ready=1
        break
    fi
    sleep 1
done
[ "${ready}" -eq 1 ] || {
    echo "BLOCKED ClickHouse did not become ready" >&2
    exit 1
}

docker exec "${container}" clickhouse-client --multiquery --query "
CREATE DATABASE ${database};
CREATE TABLE ${database}.source_logs
(
    team_id String,
    event_id String,
    version UInt64,
    body String
)
ENGINE = ReplacingMergeTree(version)
ORDER BY (team_id, event_id);
INSERT INTO ${database}.source_logs VALUES
    ('team-a','event-1',1,'old'),
    ('team-a','event-1',2,'current'),
    ('team-a','event-2',1,'second'),
    ('team-a','event-3',1,'third'),
    ('team-b','foreign-1',1,'foreign');
CREATE TABLE ${database}.cohort_run_0001
(
    team_id String,
    event_id String,
    version UInt64,
    body String
)
ENGINE = MergeTree
ORDER BY (team_id, event_id);
INSERT INTO ${database}.cohort_run_0001
SELECT team_id, event_id, version, body
FROM ${database}.source_logs FINAL
WHERE team_id = 'team-a';
CREATE USER cohort_reader IDENTIFIED WITH no_password HOST ANY;
GRANT SELECT ON ${database}.cohort_run_0001 TO cohort_reader;
"

fingerprint_query="
SELECT
  (SELECT toString(uuid) FROM system.tables WHERE database='${database}' AND name='cohort_run_0001'),
  count(),
  hex(SHA256(arrayStringConcat(arraySort(groupArray(concat(event_id, ':', toString(version)))), '\\n')))
FROM ${database}.cohort_run_0001
FORMAT TSVRaw"
before="$(docker exec "${container}" clickhouse-client --query "${fingerprint_query}")"

IFS=$'\t' read -r cohort_uuid cohort_count cohort_hash <<<"${before}"
[[ "${cohort_uuid}" =~ ^[0-9a-f-]{36}$ ]] || {
    echo "BLOCKED cohort has no stable table UUID: ${cohort_uuid}" >&2
    exit 1
}
[ "${cohort_count}" -eq 3 ] || {
    echo "BLOCKED tenant cohort expected 3 rows, got ${cohort_count}" >&2
    exit 1
}

set +e
write_denial="$(docker exec "${container}" clickhouse-client --user cohort_reader \
    --query "INSERT INTO ${database}.cohort_run_0001 VALUES ('team-a','forbidden',1,'forbidden')" 2>&1)"
write_status=$?
set -e
[ "${write_status}" -ne 0 ] && [[ "${write_denial,,}" == *"not enough privileges"* ]] || {
    echo "BLOCKED cohort runner identity was not write closed (status=${write_status}): ${write_denial}" >&2
    exit 1
}

docker exec "${container}" clickhouse-client --multiquery --query "
SET mutations_sync=2;
ALTER TABLE ${database}.source_logs DELETE WHERE team_id='team-a' AND event_id='event-2';
INSERT INTO ${database}.source_logs VALUES
    ('team-a','event-1',3,'replacement'),
    ('team-a','event-4',1,'later');
OPTIMIZE TABLE ${database}.source_logs FINAL;
"

after="$(docker exec "${container}" clickhouse-client --query "${fingerprint_query}")"
[ "${after}" = "${before}" ] || {
    echo "BLOCKED cohort UUID/count/hash changed after source merge and mutation" >&2
    echo "before=${before}" >&2
    echo "after=${after}" >&2
    exit 1
}

source_ids="$(docker exec "${container}" clickhouse-client --query \
    "SELECT arrayStringConcat(arraySort(groupArray(event_id)), ',') FROM ${database}.source_logs FINAL WHERE team_id='team-a'")"
[ "${source_ids}" = "event-1,event-3,event-4" ] || {
    echo "BLOCKED source fault did not change the resolved source set: ${source_ids}" >&2
    exit 1
}

echo "PASS immutable cohort uuid=${cohort_uuid} count=${cohort_count} idHash=${cohort_hash}"
echo "PASS write-closed runner denied mutation; source replacement/delete/merge left cohort invariant"
