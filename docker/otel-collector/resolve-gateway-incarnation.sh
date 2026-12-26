#!/bin/sh
set -eu

gateway_id="${1:?gateway id is required}"
state_dir="${2:?supervisor state directory is required}"
state_file="${state_dir}/clicksec-gateway-incarnation"

mkdir -p "${state_dir}"
umask 077
if [ ! -s "${state_file}" ]; then
  random_id="$(tr -d '-' </proc/sys/kernel/random/uuid)"
  temporary="${state_file}.$$"
  printf '%s-%s\n' "${gateway_id}" "${random_id}" >"${temporary}"
  mv -n "${temporary}" "${state_file}" 2>/dev/null || true
  rm -f "${temporary}"
fi

incarnation="$(sed -n '1p' "${state_file}")"
case "${incarnation}" in
  "${gateway_id}"-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]) ;;
  *)
    # Be specific: this message previously gave the operator nothing to act on.
    # The overwhelmingly common cause is that the gateway first booted WITHOUT
    # an OpAMP instance id (falling back to the compose service name), and the
    # real id arrived afterwards. Identity must be assigned before first boot.
    echo "invalid persisted gateway incarnation" >&2
    echo "  persisted: ${incarnation}" >&2
    echo "  expected prefix: ${gateway_id}-" >&2
    echo "  The gateway's identity changed after its state was written." >&2
    echo "  Assign OPAMP_AGENT_INSTANCE_ID before the gateway's first boot." >&2
    echo "  Do NOT delete this state to force startup if the queue holds" >&2
    echo "  undelivered data; see docs/clicksec/gateway-identity.md." >&2
    exit 1
    ;;
esac
printf '%s\n' "${incarnation}"
