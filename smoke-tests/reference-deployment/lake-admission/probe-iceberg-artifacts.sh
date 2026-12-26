#!/usr/bin/env bash
set -euo pipefail

source_dir="${CLICKSEC_PHASE8_ICEBERG_SOURCE:-/tmp/clicksec-phase8-iceberg-1.11.0}"
zip_path="${source_dir}/kafka-connect/kafka-connect-runtime/build/distributions/iceberg-kafka-connect-runtime.zip"
expected_commit="6976e020b894f6a6777704df2b8c4458cb291ae9"
expected_zip="1f735375e7d6ad0e48cffc524160a71ef1c50795c3dede0305854d41d344273f"
jdk_image="eclipse-temurin:21.0.11_10-jdk-jammy"
jdk_digest="sha256:dbfd085220ae632a0830166e443747d1ee89e9038d92e3b48c3e5e9d8292b9a7"
scratch="$(mktemp -d /tmp/clicksec-p8-iceberg.XXXXXX)"
trap 'rm -rf "${scratch}"' EXIT

[ "$(git -C "${source_dir}" rev-parse HEAD)" = "${expected_commit}" ] || {
    echo "BLOCKED exact Iceberg source tag is absent or changed" >&2
    exit 1
}
[ -s "${zip_path}" ] || {
    echo "BLOCKED exact Iceberg distribution has not been built" >&2
    exit 1
}
[ "$(sha256sum "${zip_path}" | awk '{print $1}')" = "${expected_zip}" ] || {
    echo "BLOCKED Iceberg distribution digest changed" >&2
    exit 1
}

image_record="$(docker image inspect "${jdk_image}" --format '{{.Os}}/{{.Architecture}}|{{join .RepoDigests " "}}')"
[[ "${image_record}" == "linux/amd64|"*"@${jdk_digest}"* ]] || {
    echo "BLOCKED exact Linux amd64 JDK image is absent or changed" >&2
    exit 1
}

unzip -q "${zip_path}" -d "${scratch}/dist"
distribution="${scratch}/dist/iceberg-kafka-connect-runtime"
[ -s "${distribution}/doc/LICENSE" ] && [ -s "${distribution}/doc/NOTICE" ] || {
    echo "BLOCKED connector distribution omits LICENSE or NOTICE" >&2
    exit 1
}

jar_count="$(find "${distribution}/lib" -maxdepth 1 -type f -name '*.jar' | wc -l)"
declared_count="$(wc -l < "${source_dir}/kafka-connect/kafka-connect-runtime/runtime-deps.txt")"
[ "${jar_count}" -ge 200 ] && [ "${declared_count}" -eq 237 ] || {
    echo "BLOCKED transitive JAR/notice inventory is incomplete (${jar_count}/${declared_count})" >&2
    exit 1
}

mkdir -p "${scratch}/out"
probe_source="$(dirname "$0")/maintenanceprobe/MaintenanceAdmissionProbe.java"
docker run --rm \
    --user "$(id -u):$(id -g)" \
    -v "${distribution}:/dist:ro" -v "$(dirname "${probe_source}"):/src:ro" \
    -v "${scratch}/out:/out" -w /out "${jdk_image}" sh -c \
    "javac -cp '/dist/lib/*' -d /out /src/*.java && jar --create --date=2026-09-03T00:00:00Z --file /out/clicksec-iceberg-maintenance-admission.jar -C /out io"

docker run --rm -v "${distribution}:/dist:ro" -v "${scratch}/out:/out:ro" \
    "${jdk_image}" java -cp '/out/clicksec-iceberg-maintenance-admission.jar:/dist/lib/*' \
    io.clicksec.lake.admission.MaintenanceAdmissionProbe

if docker run --rm -v "${scratch}/out:/out:ro" "${jdk_image}" \
    jdeps /out/clicksec-iceberg-maintenance-admission.jar | grep -qi kafka; then
    echo "BLOCKED maintenance command artifact has a Kafka dependency" >&2
    exit 1
fi

source_digest="$(sha256sum "$(dirname "${probe_source}")"/*.java | sha256sum | awk '{print $1}')"
artifact_digest="$(sha256sum "${scratch}/out/clicksec-iceberg-maintenance-admission.jar" | awk '{print $1}')"
echo "PASS Iceberg source=${expected_commit} distributionSha256=${expected_zip} JDK=21.0.11+10"
echo "PASS connector LICENSE/NOTICE and ${jar_count} transitive JARs are present (${declared_count} declared dependencies)"
echo "PASS maintenanceSourceSha256=${source_digest} maintenanceJarSha256=${artifact_digest}; no Kafka dependency"
