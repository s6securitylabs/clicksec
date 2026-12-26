#!/usr/bin/env bash
set -euo pipefail

manifest="$(dirname "$0")/manifest.json"

while IFS=$'\t' read -r image_ref expected_digest; do
    inspected="$({ docker image inspect "${image_ref}" --format \
        '{{.Os}}|{{.Architecture}}|{{join .RepoDigests " "}}'; } 2>&1)" || {
        echo "BLOCKED image inspection for ${image_ref}: ${inspected}" >&2
        exit 1
    }

    IFS='|' read -r image_os image_arch repo_digests <<<"${inspected}"
    if [[ "${image_os}/${image_arch}" != "linux/amd64" ]]; then
        echo "BLOCKED ${image_ref}: expected linux/amd64, got ${image_os}/${image_arch}" >&2
        exit 1
    fi
    if [[ " ${repo_digests} " != *"@${expected_digest} "* ]]; then
        echo "BLOCKED ${image_ref}: repository digest does not contain ${expected_digest}" >&2
        exit 1
    fi
done < <(jq -r '.components[] | select(has("imageRef")) | [.imageRef, .digest] | @tsv' "${manifest}")

echo "PASS exact Phase 8 component images are linux/amd64 and digest locked"
