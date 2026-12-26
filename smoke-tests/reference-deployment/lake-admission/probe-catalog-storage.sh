#!/usr/bin/env bash
set -euo pipefail

network="clicksec-p8-admission-lake-net"
postgres="clicksec-p8-admission-postgres"
rustfs="clicksec-p8-admission-rustfs"
migrate="clicksec-p8-admission-lakekeeper-migrate"
catalog="clicksec-p8-admission-lakekeeper"
bucket="clicksec-p8-admission"
access_key="clicksec-admission-access"
secret_key="clicksec-admission-not-a-secret"
pg_password="clicksec-admission-not-a-secret"
master_key="$(openssl rand -base64 32 | tr -d '\n')"

cleanup() {
    docker rm -f "${catalog}" "${migrate}" "${rustfs}" "${postgres}" >/dev/null 2>&1 || true
    docker network rm "${network}" >/dev/null 2>&1 || true
}
trap cleanup EXIT

for name in "${catalog}" "${migrate}" "${rustfs}" "${postgres}"; do
    if docker container inspect "${name}" >/dev/null 2>&1; then
        echo "BLOCKED scratch container already exists: ${name}" >&2
        exit 1
    fi
done
if docker network inspect "${network}" >/dev/null 2>&1; then
    echo "BLOCKED scratch network already exists: ${network}" >&2
    exit 1
fi

docker network create "${network}" >/dev/null
docker run -d --name "${postgres}" --hostname "${postgres}" --network "${network}" \
    -e POSTGRES_PASSWORD="${pg_password}" postgres:17.11-alpine@sha256:5d61573b31c206ae538c85893edeb6e320e1a9ffd838c0f9dca927fb6f765fa4 >/dev/null
docker run -d --name "${rustfs}" --hostname "${rustfs}" --network "${network}" \
    -e RUSTFS_ACCESS_KEY="${access_key}" -e RUSTFS_SECRET_KEY="${secret_key}" \
    -e RUSTFS_SSE_S3_MASTER_KEY="${master_key}" \
    -e RUSTFS_VOLUMES=/data rustfs/rustfs:1.0.0-rc.1@sha256:f53d700fc16809070326f6ab3fb565d48e722364a7bd5a12e47d0a5abe079ce6 >/dev/null

ready=0
for _ in $(seq 1 60); do
    if docker exec "${postgres}" pg_isready -U postgres -d postgres >/dev/null 2>&1 &&
        docker exec "${rustfs}" curl -fsS http://127.0.0.1:9000/health >/dev/null 2>&1; then
        ready=1
        break
    fi
    sleep 1
done
[ "${ready}" -eq 1 ] || {
    echo "BLOCKED PostgreSQL or RustFS did not become ready" >&2
    exit 1
}

docker run --rm --network "${network}" \
    -e AWS_ACCESS_KEY_ID="${access_key}" -e AWS_SECRET_ACCESS_KEY="${secret_key}" \
    -e AWS_DEFAULT_REGION=us-east-1 amazon/aws-cli:2.27.41@sha256:bc6b7bba44ce38f9604ede49c584824af919047ea03fbcc7c7610671fdef95d8 \
    --endpoint-url "http://${rustfs}:9000" s3api create-bucket --bucket "${bucket}" >/dev/null

database_url="postgresql://postgres:${pg_password}@${postgres}:5432/postgres"
docker run --name "${migrate}" --network "${network}" \
    -e LAKEKEEPER__PG_ENCRYPTION_KEY="${pg_password}" \
    -e LAKEKEEPER__PG_DATABASE_URL_READ="${database_url}" \
    -e LAKEKEEPER__PG_DATABASE_URL_WRITE="${database_url}" \
    quay.io/lakekeeper/catalog:v0.13.1@sha256:4749ee267a4524502f9786e3f7eb8d34c8fe2a7b316d232bab80ca47563d7c68 migrate >/dev/null

docker run -d --name "${catalog}" --hostname "${catalog}" --network "${network}" \
    -e LAKEKEEPER__PG_ENCRYPTION_KEY="${pg_password}" \
    -e LAKEKEEPER__PG_DATABASE_URL_READ="${database_url}" \
    -e LAKEKEEPER__PG_DATABASE_URL_WRITE="${database_url}" \
    quay.io/lakekeeper/catalog:v0.13.1@sha256:4749ee267a4524502f9786e3f7eb8d34c8fe2a7b316d232bab80ca47563d7c68 serve >/dev/null

catalog_ready=0
for _ in $(seq 1 60); do
    if docker exec "${catalog}" /home/nonroot/lakekeeper healthcheck >/dev/null 2>&1; then
        catalog_ready=1
        break
    fi
    sleep 1
done
[ "${catalog_ready}" -eq 1 ] || {
    echo "BLOCKED Lakekeeper did not become ready" >&2
    exit 1
}

bootstrap_status="$(docker exec "${rustfs}" curl -sS -o /dev/null -w '%{http_code}' \
    -X POST "http://${catalog}:8181/management/v1/bootstrap" \
    -H 'content-type: application/json' --data '{"accept-terms-of-use":true}')"
[[ "${bootstrap_status}" == "200" || "${bootstrap_status}" == "204" ]] || {
    echo "BLOCKED Lakekeeper bootstrap returned HTTP ${bootstrap_status}" >&2
    exit 1
}

warehouse_payload="$(jq -cn \
    --arg bucket "${bucket}" --arg endpoint "http://${rustfs}:9000" \
    --arg access "${access_key}" --arg secret "${secret_key}" '
    {
      "warehouse-name":"clicksec-admission",
      "delete-profile":{"type":"hard"},
      "storage-profile":{
        "type":"s3","bucket":$bucket,"endpoint":$endpoint,
        "region":"us-east-1","path-style-access":true,
        "key-prefix":"tenants/team-a","flavor":"s3-compat",
        "sts-enabled":false,"remote-signing-enabled":true
      },
      "storage-credential":{
        "type":"s3","credential-type":"access-key",
        "aws-access-key-id":$access,"aws-secret-access-key":$secret
      }
    }')"

warehouse_response="$(docker exec "${rustfs}" curl -fsS \
    -X POST "http://${catalog}:8181/management/v1/warehouse" \
    -H 'content-type: application/json' --data "${warehouse_payload}")"
warehouse_id="$(jq -r '."warehouse-id" // .warehouse_id // .id // empty' <<<"${warehouse_response}")"
[[ "${warehouse_id}" =~ ^[0-9a-f-]{36}$ ]] || {
    echo "BLOCKED Lakekeeper did not return a warehouse identifier" >&2
    exit 1
}

warehouse_record="$(docker exec "${rustfs}" curl -fsS \
    "http://${catalog}:8181/management/v1/warehouse/${warehouse_id}")"
jq -e '
  .["storage-profile"]["remote-signing-enabled"] == true and
  .["storage-profile"]["sts-enabled"] == false and
  .["storage-profile"]["path-style-access"] == true and
  .["storage-profile"]["key-prefix"] == "tenants/team-a"
' <<<"${warehouse_record}" >/dev/null || {
    echo "BLOCKED warehouse did not preserve the tenant signing profile" >&2
    exit 1
}

docker run --rm --network "${network}" \
    -e AWS_ACCESS_KEY_ID="${access_key}" -e AWS_SECRET_ACCESS_KEY="${secret_key}" \
    -e AWS_DEFAULT_REGION=us-east-1 amazon/aws-cli:2.27.41@sha256:bc6b7bba44ce38f9604ede49c584824af919047ea03fbcc7c7610671fdef95d8 \
    --endpoint-url "http://${rustfs}:9000" s3api put-object \
    --bucket "${bucket}" --key tenants/team-a/admission/encrypted.txt \
    --body /etc/os-release --server-side-encryption AES256 >/dev/null

encryption="$(docker run --rm --network "${network}" \
    -e AWS_ACCESS_KEY_ID="${access_key}" -e AWS_SECRET_ACCESS_KEY="${secret_key}" \
    -e AWS_DEFAULT_REGION=us-east-1 amazon/aws-cli:2.27.41@sha256:bc6b7bba44ce38f9604ede49c584824af919047ea03fbcc7c7610671fdef95d8 \
    --endpoint-url "http://${rustfs}:9000" s3api head-object \
    --bucket "${bucket}" --key tenants/team-a/admission/encrypted.txt \
    --query ServerSideEncryption --output text)"
[ "${encryption}" = "AES256" ] || {
    echo "BLOCKED object encryption metadata expected AES256, got ${encryption}" >&2
    exit 1
}

echo "PASS Lakekeeper warehouse=${warehouse_id} validated RustFS credentials with remote signing enabled"
echo "PASS tenant key prefix is fixed and STS is disabled for the single-node S3-compatible store"
echo "PASS RustFS object reports server-side AES256 encryption metadata"
