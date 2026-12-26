#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo 'Usage: clicksec-preview-secret.sh <protected-source> <runtime-destination>' >&2
  exit 64
}

[ "$#" -eq 2 ] || usage

source_path=$1
destination_input=$2
runtime_uid=${CLICKSEC_PREVIEW_RUNTIME_UID:-1000}
runtime_gid=${CLICKSEC_PREVIEW_RUNTIME_GID:-1000}
runtime_image=${CLICKSEC_PREVIEW_RUNTIME_IMAGE:-clicksec-reference/preview-runner:local}

[[ "$runtime_uid" =~ ^[1-9][0-9]*$ ]] || {
  echo 'FAIL: runtime UID must be a positive integer' >&2
  exit 1
}
[[ "$runtime_gid" =~ ^[1-9][0-9]*$ ]] || {
  echo 'FAIL: runtime GID must be a positive integer' >&2
  exit 1
}
if [ -L "$source_path" ] || [ ! -f "$source_path" ]; then
  echo 'FAIL: protected source must be a regular non-symlink file' >&2
  exit 1
fi

destination_parent_input=$(dirname -- "$destination_input")
[ -d "$destination_parent_input" ] || {
  echo 'FAIL: runtime destination directory does not exist' >&2
  exit 1
}
source_path=$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$source_path")
destination_parent=$(
  python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' \
    "$destination_parent_input"
)
destination_name=$(basename -- "$destination_input")
[[ "$destination_name" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ ]] || {
  echo 'FAIL: runtime destination filename is invalid' >&2
  exit 1
}
destination_path="$destination_parent/$destination_name"
[ "$source_path" != "$destination_path" ] || {
  echo 'FAIL: protected source and runtime destination must differ' >&2
  exit 1
}
[[ "$source_path" != *','* && "$destination_parent" != *','* ]] || {
  echo 'FAIL: paths containing commas are unsupported by Docker bind syntax' >&2
  exit 1
}

source_mode=$(stat -c '%a' -- "$source_path")
source_permissions=$((8#$source_mode))
(( (source_permissions & 077) == 0 )) || {
  echo 'FAIL: protected source is accessible by group or other users' >&2
  exit 1
}
[ "$(stat -c '%u' -- "$destination_parent")" = "$(id -u)" ] || {
  echo 'FAIL: runtime destination directory is not owned by the operator' >&2
  exit 1
}
parent_mode=$(stat -c '%a' -- "$destination_parent")
parent_permissions=$((8#$parent_mode))
(( (parent_permissions & 077) == 0 )) || {
  echo 'FAIL: runtime destination directory is accessible by group or other users' >&2
  exit 1
}

docker image inspect "$runtime_image" >/dev/null || {
  echo 'FAIL: preview runtime image is unavailable' >&2
  exit 1
}

docker run --rm \
  --network none \
  --read-only \
  --cap-drop ALL \
  --cap-add DAC_OVERRIDE \
  --cap-add CHOWN \
  --cap-add FOWNER \
  --security-opt no-new-privileges:true \
  --user 0:0 \
  --mount "type=bind,src=$source_path,dst=/input,readonly" \
  --mount "type=bind,src=$destination_parent,dst=/output" \
  --env "TARGET_NAME=$destination_name" \
  --env "TARGET_UID=$runtime_uid" \
  --env "TARGET_GID=$runtime_gid" \
  --entrypoint sh \
  "$runtime_image" \
  -c '
    set -eu
    umask 077
    temporary=$(mktemp "/output/.${TARGET_NAME}.XXXXXX")
    trap '\''rm -f "$temporary"'\'' EXIT
    cat /input > "$temporary"
    test -s "$temporary"
    chown "$TARGET_UID:$TARGET_GID" "$temporary"
    chmod 0400 "$temporary"
    mv -f "$temporary" "/output/$TARGET_NAME"
    trap - EXIT
  ' >/dev/null

if [ ! -f "$destination_path" ] || [ -L "$destination_path" ]; then
  echo 'FAIL: runtime secret was not created as a regular file' >&2
  exit 1
fi
[ -s "$destination_path" ] || {
  echo 'FAIL: runtime secret is empty' >&2
  exit 1
}
[ "$(stat -c '%u:%g:%a' -- "$destination_path")" = "$runtime_uid:$runtime_gid:400" ] || {
  echo 'FAIL: runtime secret ownership or mode is incorrect' >&2
  exit 1
}

echo 'PASS: protected preview runtime secret staged'
