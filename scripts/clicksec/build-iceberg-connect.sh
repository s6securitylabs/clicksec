#!/usr/bin/env bash
set -euo pipefail

# The release ZIP is built from apache-iceberg-1.11.0, with version.txt=1.11.0.
artifact="${1:?pass the admitted source-built Iceberg 1.11.0 release ZIP}"
image="${2:?pass a uniquely named local image}"
[[ "${image}" =~ ^clicksec/[a-z0-9][a-z0-9_.-]{2,80}:iceberg-1\.11\.0$ ]] || exit 2
expected=01cece11fc34030b7ca8d0ef1a3caf7487c82dac93916c8929195aba05cc7360
[[ -s "${artifact}" ]] || exit 2
[[ "$(sha256sum "${artifact}" | awk '{print $1}')" == "${expected}" ]] || {
  echo 'The Iceberg release ZIP does not match the admitted source build.' >&2
  exit 2
}
! docker image inspect "${image}" >/dev/null 2>&1 || {
  echo 'The requested image already exists; use a new owned name.' >&2
  exit 2
}
repo_root="$(git rev-parse --show-toplevel)"
context="$(mktemp -d /tmp/clicksec-connect-build.XXXXXXXX)"
trap 'rm -rf "${context}"' EXIT
unzip -q "${artifact}" -d "${context}"
[[ -s "${context}/iceberg-kafka-connect-runtime-1.11.0/lib/iceberg-kafka-connect-1.11.0.jar" ]]
docker build --label io.clicksec.fixture=owned-native-firehose \
  --tag "${image}" --file "${repo_root}/docker/iceberg-connect/Dockerfile" "${context}"
docker run --rm --entrypoint sh "${image}" -c \
  'test -s /opt/kafka/licenses/iceberg/LICENSE && test -s /opt/kafka/licenses/iceberg/NOTICE && test -s /opt/kafka/plugins/iceberg/iceberg-kafka-connect-1.11.0.jar'
