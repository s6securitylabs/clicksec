#!/bin/sh
set -eu

bind_address=${CLICKSEC_INGEST_HOST_IP-}
case "$bind_address" in
  \[*\])
    normalized=${bind_address#\[}
    normalized=${normalized%\]}
    ;;
  *\[*|*\]*)
    echo 'ERROR: CLICKSEC_INGEST_HOST_IP has mismatched address brackets.' >&2
    exit 64
    ;;
  *)
    normalized=$bind_address
    ;;
esac

if [ -z "$normalized" ]; then
  echo 'ERROR: CLICKSEC_INGEST_HOST_IP must be one exact non-wildcard IP address.' >&2
  exit 64
fi

case "$normalized" in
  *[!0-9A-Fa-f:.]*)
    echo 'ERROR: CLICKSEC_INGEST_HOST_IP must be an IP address, not a hostname or expression.' >&2
    exit 64
    ;;
  *:*) ;;
  *[!0-9.]*)
    echo 'ERROR: CLICKSEC_INGEST_HOST_IP must be an IP address, not a hostname.' >&2
    exit 64
    ;;
esac

case "$normalized" in
  *:*) ;;
  *)
    if ! printf '%s\n' "$normalized" | awk -F. '
      NF != 4 { exit 1 }
      {
        for (i = 1; i <= 4; i++) {
          if ($i !~ /^[0-9]+$/ || (length($i) > 1 && substr($i, 1, 1) == "0") || $i > 255) {
            exit 1
          }
        }
      }
    '; then
      echo 'ERROR: CLICKSEC_INGEST_HOST_IP must use canonical dotted-quad IPv4 notation.' >&2
      exit 64
    fi
    ;;
esac

canonical=$(
  getent ahosts "$normalized" 2>/dev/null |
    awk 'NR == 1 { print $1 }'
)
if [ -z "$canonical" ]; then
  echo 'ERROR: CLICKSEC_INGEST_HOST_IP is not a valid IP address.' >&2
  exit 64
fi

canonical=$(printf '%s' "$canonical" | tr '[:upper:]' '[:lower:]')
case "$canonical" in
  0.0.0.0|::|::ffff:0.0.0.0)
    echo 'ERROR: CLICKSEC_INGEST_HOST_IP must not be an IPv4 or IPv6 wildcard address.' >&2
    exit 64
    ;;
esac
