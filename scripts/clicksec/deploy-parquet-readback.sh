#!/usr/bin/env bash
# DEPLOY-05: bounded ClickHouse -> RustFS Parquet export and read-back, run
# ON a reference deployment (not in an isolated harness). Run it on the host
# that owns the `clicksec` compose project:
#
#   ssh <deployment> 'bash -s' < scripts/clicksec/deploy-parquet-readback.sh
#
# It creates two scratch tables in `default` and drops them on exit, and writes
# one object under `exports/` in the lake bucket. It does not modify otel_logs.
#
# The cohort is real ingested telemetry. These rows carry no
# `clicksec.event_id` (they are the app's own OTLP self-telemetry, which does
# not pass through a managed pipeline transform), so the archive identity key
# here is `__clicksec_content_hash`, which the schema derives from the row
# itself. `__clicksec_event_id` is exported as-is and is empty for this data.
set -euo pipefail

access=$(docker exec clicksec-rustfs-1 printenv RUSTFS_ACCESS_KEY)
secret=$(docker exec clicksec-rustfs-1 printenv RUSTFS_SECRET_KEY)
bucket='clicksec-reference-lake'
s3_local="http://127.0.0.1:29010"
run_id="deploy05-$(date -u +%Y%m%dT%H%M%SZ)"
key="exports/${run_id}/part-000.parquet"
url="http://rustfs:9000/${bucket}/${key}"
cohort="clicksec_export_cohort"
restore="clicksec_export_restore"

ch() { docker exec clicksec-ch-server-1 clickhouse-client --multiquery --query "$1"; }
ch1() { docker exec clicksec-ch-server-1 clickhouse-client --query "$1"; }
cleanup() {
  ch1 "DROP TABLE IF EXISTS default.${cohort}" >/dev/null 2>&1 || true
  ch1 "DROP TABLE IF EXISTS default.${restore}" >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "== 1. create bucket (authenticated, SigV4) =="
code=$(curl -sS -o /tmp/bkt.out -w '%{http_code}' --aws-sigv4 'aws:amz:us-east-1:s3' \
  --user "${access}:${secret}" -X PUT "${s3_local}/${bucket}")
echo "PUT bucket -> ${code}"
[ "${code}" = "200" ] || [ "${code}" = "409" ] || { cat /tmp/bkt.out; exit 1; }

echo "== 2. materialise a bounded, write-closed cohort from real telemetry =="
cleanup
ch "CREATE TABLE default.${cohort} ENGINE=MergeTree ORDER BY __clicksec_content_hash AS
    SELECT __clicksec_content_hash, __clicksec_event_id, __clicksec_team_id,
           Timestamp, ServiceName, SeverityText, Body, ResourceAttributes, LogAttributes
    FROM default.otel_logs
    ORDER BY Timestamp
    LIMIT 500;"
selected=$(ch1 "SELECT count() FROM default.${cohort}")
uniq_keys=$(ch1 "SELECT uniqExact(__clicksec_content_hash) FROM default.${cohort}")
echo "cohort rows: ${selected} (distinct content hashes: ${uniq_keys})"
[ "${selected}" -gt 0 ] || { echo "FAIL: cohort empty"; exit 1; }

id_hash=$(ch1 "SELECT lower(hex(SHA256(arrayStringConcat(arraySort(groupArray(__clicksec_content_hash)),'\0')))) FROM default.${cohort}")
content_hash=$(ch1 "SELECT lower(hex(SHA256(arrayStringConcat(arraySort(groupArray(concat(__clicksec_content_hash,'\0',Body,'\0',toString(Timestamp)))),'\0')))) FROM default.${cohort}")
echo "idHash=${id_hash}"
echo "contentHash=${content_hash}"

echo "== 3. export to RustFS as Parquet =="
ch1 "INSERT INTO FUNCTION s3('${url}','${access}','${secret}','Parquet')
     SELECT * FROM default.${cohort} ORDER BY __clicksec_content_hash"
size=$(curl -sS -o /dev/null -w '%{size_download}' --aws-sigv4 'aws:amz:us-east-1:s3' \
  --user "${access}:${secret}" "${s3_local}/${bucket}/${key}")
echo "object bytes in RustFS: ${size}"
[ "${size}" -gt 0 ] || { echo "FAIL: object empty or absent"; exit 1; }

echo "== 4. read it back THROUGH the object store =="
read_back=$(ch1 "SELECT count() FROM s3('${url}','${access}','${secret}','Parquet')")
echo "read back rows: ${read_back}"
[ "${read_back}" = "${selected}" ] || { echo "FAIL: read-back count mismatch"; exit 1; }
rb_id_hash=$(ch1 "SELECT lower(hex(SHA256(arrayStringConcat(arraySort(groupArray(__clicksec_content_hash)),'\0')))) FROM s3('${url}','${access}','${secret}','Parquet')")
rb_content_hash=$(ch1 "SELECT lower(hex(SHA256(arrayStringConcat(arraySort(groupArray(concat(__clicksec_content_hash,'\0',Body,'\0',toString(Timestamp)))),'\0')))) FROM s3('${url}','${access}','${secret}','Parquet')")
[ "${rb_id_hash}" = "${id_hash}" ] || { echo "FAIL: id hash mismatch ${rb_id_hash}"; exit 1; }
[ "${rb_content_hash}" = "${content_hash}" ] || { echo "FAIL: content hash mismatch ${rb_content_hash}"; exit 1; }
echo "read-back hashes match the cohort byte-for-byte"

echo "== 5. restore twice; identity dedups rather than doubling =="
ch "CREATE TABLE default.${restore} ENGINE=ReplacingMergeTree ORDER BY __clicksec_content_hash AS SELECT * FROM default.${cohort} WHERE 0;
    INSERT INTO default.${restore} SELECT * FROM s3('${url}','${access}','${secret}','Parquet');
    INSERT INTO default.${restore} SELECT * FROM s3('${url}','${access}','${secret}','Parquet');
    OPTIMIZE TABLE default.${restore} FINAL;"
restored=$(ch1 "SELECT count() FROM default.${restore} FINAL")
echo "after two restores: ${restored} (expected ${uniq_keys} distinct)"
[ "${restored}" = "${uniq_keys}" ] || { echo "FAIL: repeat restore not idempotent"; exit 1; }

echo "== 6. an unauthenticated read must fail =="
if ch1 "SELECT count() FROM s3('${url}','Parquet')" >/dev/null 2>&1; then
  echo "FAIL: anonymous read of the archive succeeded"; exit 1
fi
echo "anonymous read rejected"

echo
echo "PASS DEPLOY-05 parquet-readback selected=${selected} exported=${selected} read=${read_back} restored=${restored}"
echo "PASS object=s3://${bucket}/${key} bytes=${size} idHash=${id_hash} contentHash=${content_hash}"
