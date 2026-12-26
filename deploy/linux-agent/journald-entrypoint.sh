#!/bin/sh

set -eu
set -f
mode=${1:-}

fail() {
  printf 'ClickSec journald profile: invalid or missing %s\n' "$1" >&2
  exit 64
}

[ -n "${CLICKSEC_ENVIRONMENT:-}" ] || fail CLICKSEC_ENVIRONMENT
[ -n "${CLICKSEC_HOST_NAME:-}" ] || fail CLICKSEC_HOST_NAME
[ -n "${CLICKSEC_INGESTION_TOKEN:-}" ] || fail CLICKSEC_INGESTION_TOKEN
[ -n "${CLICKSEC_JOURNAL_PATH:-}" ] || fail CLICKSEC_JOURNAL_PATH
[ -n "${CLICKSEC_JOURNAL_UNITS:-}" ] || fail CLICKSEC_JOURNAL_UNITS
[ -n "${CLICKSEC_OTLP_ENDPOINT:-}" ] || fail CLICKSEC_OTLP_ENDPOINT

[ "${#CLICKSEC_HOST_NAME}" -le 253 ] || fail CLICKSEC_HOST_NAME
printf '%s' "$CLICKSEC_HOST_NAME" \
  | grep -Eq '^[A-Za-z0-9][A-Za-z0-9._-]*$' \
  || fail CLICKSEC_HOST_NAME

[ "${#CLICKSEC_ENVIRONMENT}" -le 128 ] || fail CLICKSEC_ENVIRONMENT
printf '%s' "$CLICKSEC_ENVIRONMENT" \
  | grep -Eq '^[A-Za-z0-9][A-Za-z0-9._/-]*$' \
  || fail CLICKSEC_ENVIRONMENT

printf '%s' "$CLICKSEC_OTLP_ENDPOINT" \
  | grep -Eq '^https?://(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9][A-Za-z0-9.-]*)(:[0-9]{1,5})?$' \
  || fail CLICKSEC_OTLP_ENDPOINT
endpoint_port=$(
  printf '%s' "$CLICKSEC_OTLP_ENDPOINT" \
    | sed -n 's#^https\{0,1\}://.*:\([0-9][0-9]*\)$#\1#p'
)
if [ -n "$endpoint_port" ]; then
  if [ "$endpoint_port" -lt 1 ] || [ "$endpoint_port" -gt 65535 ]; then
    fail CLICKSEC_OTLP_ENDPOINT
  fi
fi

case "$CLICKSEC_JOURNAL_PATH" in
  /var/log/journal|/run/log/journal) ;;
  *) fail CLICKSEC_JOURNAL_PATH ;;
esac

printf '%s' "$CLICKSEC_JOURNAL_UNITS" \
  | grep -Eq '^[A-Za-z0-9@_.:-]+(,[A-Za-z0-9@_.:-]+){0,7}$' \
  || fail CLICKSEC_JOURNAL_UNITS

unit_count=$(printf '%s' "$CLICKSEC_JOURNAL_UNITS" | awk -F, '{ print NF }')
if [ "$unit_count" -lt 1 ] || [ "$unit_count" -gt 8 ]; then
  fail CLICKSEC_JOURNAL_UNITS
fi
printf '%s' "$CLICKSEC_JOURNAL_UNITS" \
  | awk -F, '{ for (i = 1; i <= NF; i++) { if (length($i) > 128 || seen[$i]++) exit 1 } }' \
  || fail CLICKSEC_JOURNAL_UNITS
CLICKSEC_JOURNAL_UNITS_CONFIG=$(
  printf '%s' "$CLICKSEC_JOURNAL_UNITS" \
    | awk -F, '{ printf "["; for (i = 1; i <= NF; i++) printf "%s\"%s\"", i == 1 ? "" : ",", $i; printf "]" }'
)
export CLICKSEC_JOURNAL_UNITS_CONFIG

if [ "$mode" = '--validate-env-only' ]; then
  exit 0
fi

[ -x /usr/bin/journalctl ] || fail journalctl
[ -r /etc/machine-id ] || fail /etc/machine-id
[ -d /hostfs/journal ] || fail CLICKSEC_JOURNAL_PATH
/usr/bin/journalctl \
  --directory=/hostfs/journal \
  --no-pager \
  --quiet \
  --lines=1 \
  >/dev/null || fail CLICKSEC_JOURNAL_PATH

exec /otelcol-contrib "$@"
