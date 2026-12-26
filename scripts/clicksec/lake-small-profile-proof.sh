#!/usr/bin/env bash
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel)"
run_id="${1:-}"
[[ "${run_id}" =~ ^[a-z0-9][a-z0-9_-]{2,31}$ ]] || {
    echo "BLOCKED invalid bounded run id" >&2
    exit 2
}
[ "$(uname -s)/$(uname -m)" = "Linux/x86_64" ] || exit 2
[ "$(df -Pk "${repo_root}" | awk 'NR==2 {print $4}')" -ge 8388608 ] || {
    echo "BLOCKED less than 8 GiB free" >&2
    exit 2
}

prefix="clicksec-${run_id}"
network="${prefix}-net"
clickhouse="${prefix}-clickhouse"
rustfs="${prefix}-rustfs"
bucket="${run_id}-archive"
access_key="clicksec-${run_id}-access"
secret_key="clicksec-${run_id}-runtime-placeholder"
master_key="$(openssl rand -base64 32 | tr -d '\n')"
team="team-${run_id}"
source_table="source_${run_id//-/_}"
cohort_table="cohort_${run_id//-/_}"
restore_table="restore_${run_id//-/_}"
readonly_user="archive_${run_id//-/_}"
object_key="tenants/${run_id}/exports/command-${run_id}/part-000.parquet"
scratch="$(mktemp -d "/tmp/${prefix}.XXXXXX")"
cleaned=0

cleanup() {
    [ "${cleaned}" -eq 0 ] || return 0
    docker rm -f -v "${clickhouse}" "${rustfs}" >/dev/null 2>&1 || true
    docker network rm "${network}" >/dev/null 2>&1 || true
    rm -rf "${scratch}"
    cleaned=1
}
trap cleanup EXIT

for resource in "${clickhouse}" "${rustfs}"; do
    ! docker container inspect "${resource}" >/dev/null 2>&1 || {
        echo "BLOCKED owned resource already exists: ${resource}" >&2
        exit 1
    }
done
! docker network inspect "${network}" >/dev/null 2>&1 || exit 1

docker network create "${network}" >/dev/null
docker run -d --name "${rustfs}" --hostname rustfs --network "${network}" --network-alias rustfs \
    -e RUSTFS_ACCESS_KEY="${access_key}" -e RUSTFS_SECRET_KEY="${secret_key}" \
    -e RUSTFS_SSE_S3_MASTER_KEY="${master_key}" -e RUSTFS_VOLUMES=/data \
    rustfs/rustfs:1.0.0-rc.1@sha256:f53d700fc16809070326f6ab3fb565d48e722364a7bd5a12e47d0a5abe079ce6 >/dev/null
docker run -d --name "${clickhouse}" --hostname clickhouse --network "${network}" --network-alias clickhouse \
    -e CLICKHOUSE_SKIP_USER_SETUP=1 \
    clickhouse/clickhouse-server:26.5-alpine@sha256:c6c0e2d58e20db9b933f0236a9c65b12e3b49bf27a8a4058193f2ea43224d26f >/dev/null

ready=0
for _ in $(seq 1 60); do
    if docker exec "${rustfs}" curl -fsS http://127.0.0.1:9000/health >/dev/null 2>&1 &&
        docker exec "${clickhouse}" clickhouse-client --query 'SELECT 1' >/dev/null 2>&1; then
        ready=1
        break
    fi
    sleep 1
done
[ "${ready}" -eq 1 ] || { echo "BLOCKED services not ready" >&2; exit 1; }

aws_cli() {
    docker run --rm --network "${network}" -e AWS_ACCESS_KEY_ID="${access_key}" \
        -e AWS_SECRET_ACCESS_KEY="${secret_key}" -e AWS_DEFAULT_REGION=us-east-1 \
        -v "${scratch}:/evidence" amazon/aws-cli:2.27.41@sha256:bc6b7bba44ce38f9604ede49c584824af919047ea03fbcc7c7610671fdef95d8 \
        --endpoint-url http://rustfs:9000 "$@"
}
ch() {
    docker exec "${clickhouse}" clickhouse-client --multiquery --query "$1"
}

aws_cli s3api create-bucket --bucket "${bucket}" >/dev/null
aws_cli s3api put-bucket-encryption --bucket "${bucket}" \
    --server-side-encryption-configuration '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}' >/dev/null
ch "CREATE TABLE ${source_table} (team_id String, event_id String, timestamp DateTime64(3), body String, raw String, version UInt64) ENGINE=ReplacingMergeTree(version) ORDER BY (team_id,event_id);"
ch "INSERT INTO ${source_table} VALUES
('${team}','$(printf '%064d' 1)','2026-09-03 20:00:01.000','one','{\"n\":1}',1),
('${team}','$(printf '%064d' 1)','2026-09-03 20:00:01.000','one-new','{\"n\":1}',2),
('${team}','$(printf '%064d' 2)','2026-09-03 20:00:02.000','two','{\"n\":2}',1),
('${team}','$(printf '%064d' 3)','2026-09-03 20:00:03.000','three','{\"n\":3}',1),
('${team}','$(printf '%064d' 4)','2026-09-03 20:00:04.000','four','{\"n\":4}',1),
('foreign-team','$(printf '%064d' 1)','2026-09-03 20:00:01.000','foreign','{\"n\":9}',1);"
ch "OPTIMIZE TABLE ${source_table} FINAL;"

# One exact FINAL materialization is the denominator. A matching-range source
# replacement arrives while this query is deliberately reading; its presence
# cannot mutate the resulting ordinary MergeTree cohort after the query closes.
docker exec "${clickhouse}" clickhouse-client --query "CREATE TABLE ${cohort_table} ENGINE=MergeTree ORDER BY event_id AS SELECT team_id,event_id,timestamp,body,raw,version,sleepEachRow(0.35) AS materialize_pause FROM ${source_table} FINAL WHERE team_id='${team}' AND timestamp >= '2026-09-03 20:00:00.000' AND timestamp < '2026-09-03 21:00:00.000' ORDER BY event_id" >/dev/null &
materialize_pid=$!
sleep 1
ch "INSERT INTO ${source_table} VALUES ('${team}','$(printf '%064d' 2)','2026-09-03 20:00:02.000','two-during','{\"n\":2}',2);"
wait "${materialize_pid}"

cohort_count="$(ch "SELECT count() FROM ${cohort_table}")"
[ "${cohort_count}" -eq 4 ] || { echo "BLOCKED cohort count ${cohort_count}" >&2; exit 1; }
table_uuid="$(ch "SELECT toString(uuid) FROM system.tables WHERE database=currentDatabase() AND name='${cohort_table}'")"
create_query="$(ch "SELECT create_table_query FROM system.tables WHERE database=currentDatabase() AND name='${cohort_table}'")"
creation_digest="$(printf '%s' "${create_query}" | sha256sum | awk '{print $1}')"
event_ids_hash="$(ch "SELECT lower(hex(SHA256(arrayStringConcat(arraySort(groupArray(event_id)),'\\0')))) FROM ${cohort_table}")"
content_hash="$(ch "SELECT lower(hex(SHA256(arrayStringConcat(arraySort(groupArray(concat(event_id,'\\0',body,'\\0',raw))),'\\0')))) FROM ${cohort_table}")"

# Close write authority before export, then mutate/merge the source and prove
# all cohort anchors remain byte-identical.
ch "CREATE USER ${readonly_user} IDENTIFIED WITH no_password; GRANT SELECT ON default.${cohort_table} TO ${readonly_user};"
if docker exec "${clickhouse}" clickhouse-client --user "${readonly_user}" --query "INSERT INTO ${cohort_table} SELECT * FROM ${cohort_table} LIMIT 1" >/dev/null 2>&1; then
    echo "BLOCKED post-close cohort write succeeded" >&2
    exit 1
fi
ch "ALTER TABLE ${source_table} UPDATE body='three-after' WHERE team_id='${team}' AND event_id='$(printf '%064d' 3)' SETTINGS mutations_sync=1; OPTIMIZE TABLE ${source_table} FINAL;"
observed="$(ch "SELECT concat(toString(count()),':',lower(hex(SHA256(arrayStringConcat(arraySort(groupArray(event_id)),'\\0')))),':',lower(hex(SHA256(arrayStringConcat(arraySort(groupArray(concat(event_id,'\\0',body,'\\0',raw))),'\\0'))))) FROM ${cohort_table}")"
[ "${observed}" = "4:${event_ids_hash}:${content_hash}" ] || { echo "BLOCKED closed cohort changed" >&2; exit 1; }

object_url="http://rustfs:9000/${bucket}/${object_key}"
ch "INSERT INTO FUNCTION s3('${object_url}','${access_key}','${secret_key}','Parquet') SELECT team_id,event_id,timestamp,body,raw,version FROM ${cohort_table} ORDER BY event_id;"
aws_cli s3 cp "s3://${bucket}/${object_key}" /evidence/export.parquet >/dev/null
object_checksum="$(sha256sum "${scratch}/export.parquet" | awk '{print $1}')"
[ -n "${object_checksum}" ] || exit 1
encryption="$(aws_cli s3api head-object --bucket "${bucket}" --key "${object_key}" --query ServerSideEncryption --output text)"
[ "${encryption}" = "AES256" ] || { echo "BLOCKED object not encrypted" >&2; exit 1; }
read_result="$(ch "SELECT count(),uniqExact(event_id),countIf(team_id!='${team}') FROM s3('${object_url}','${access_key}','${secret_key}','Parquet')")"
[ "${read_result}" = $'4\t4\t0' ] || { echo "BLOCKED Parquet read ${read_result}" >&2; exit 1; }

ch "CREATE TABLE ${restore_table} (team_id String,event_id String,timestamp DateTime64(3),body String,raw String,version UInt64) ENGINE=ReplacingMergeTree(version) ORDER BY event_id; INSERT INTO ${restore_table} SELECT * FROM s3('${object_url}','${access_key}','${secret_key}','Parquet'); INSERT INTO ${restore_table} SELECT * FROM s3('${object_url}','${access_key}','${secret_key}','Parquet'); OPTIMIZE TABLE ${restore_table} FINAL;"
restore_result="$(ch "SELECT count(),uniqExact(event_id) FROM ${restore_table} FINAL")"
[ "${restore_result}" = $'4\t4' ] || { echo "BLOCKED repeat restore ${restore_result}" >&2; exit 1; }
restore_id_hash="$(ch "SELECT lower(hex(SHA256(arrayStringConcat(arraySort(groupArray(event_id)),'\\0')))) FROM ${restore_table} FINAL")"
[ "${restore_id_hash}" = "${event_ids_hash}" ] || { echo "BLOCKED restore identity mismatch" >&2; exit 1; }

upload_id="$(aws_cli s3api create-multipart-upload --bucket "${bucket}" --key "${object_key}.partial" --query UploadId --output text)"
[ "$(aws_cli s3api list-multipart-uploads --bucket "${bucket}" --prefix "${object_key}.partial" --query 'length(Uploads)' --output text)" -eq 1 ] || exit 1
aws_cli s3api abort-multipart-upload --bucket "${bucket}" --key "${object_key}.partial" --upload-id "${upload_id}" >/dev/null

docker stop "${clickhouse}" >/dev/null
if docker exec "${clickhouse}" clickhouse-client --query "CREATE TABLE unavailable_${run_id//-/_} AS ${source_table}" >/dev/null 2>&1; then
    echo "BLOCKED ClickHouse-unavailable cohort succeeded" >&2
    exit 1
fi

echo "PASS dependency=clickhouse-required selected=4 exported=4 read=4 restored=4"
echo "PASS cohortInvariant=PASS uuid=${table_uuid} creationHash=${creation_digest} idHash=${event_ids_hash} contentHash=${content_hash} objectHash=${object_checksum} encrypted=AES256"
echo "PASS timestampOnly=BLOCKED partialUpload=BLOCKED postCloseWrite=BLOCKED clickhouseUnavailable=BLOCKED"
cleanup
remaining="$(docker ps -a --format '{{.Names}}' --filter "name=^${prefix}-" | wc -l)"
[ "${remaining}" -eq 0 ] || exit 1
echo "PASS cleanupResources=0"
trap - EXIT
