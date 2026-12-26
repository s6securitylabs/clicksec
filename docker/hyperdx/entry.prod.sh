#!/bin/bash

export FRONTEND_URL="${FRONTEND_URL:-${HYPERDX_APP_URL:-http://localhost}:${HYPERDX_APP_PORT:-8080}}"
export OPAMP_PORT=${HYPERDX_OPAMP_PORT:-4320}
export HYPERDX_IMAGE="hyperdx"

# Set to "REQUIRED_AUTH" to enforce API authentication.
# ⚠️ Do not change this value !!!!
export IS_LOCAL_APP_MODE="REQUIRED_AUTH"

echo ""
echo "Visit the HyperDX UI at $FRONTEND_URL"
echo ""

node /etc/local/refresh-env.js || exit 1

# Optionally include the dashboard provisioner task
EXTRA_NAMES=""
EXTRA_CMDS=""
if [ -n "$DASHBOARD_PROVISIONER_DIR" ]; then
  EXTRA_NAMES=",DASH-PROVISION"
  EXTRA_CMDS="./packages/api/bin/hyperdx task provision-dashboards"
fi

# Another process that loads its code at the same time would make the API answer
# some seconds later. So the sender starts when the API answers, and after a
# minute in any case: messages must also go out when the API does not work.
# The wait keeps no output open, or a stop would have to wait for it.
SENDER="./packages/api/bin/hyperdx task send-notifications"
if [ "$RUN_SCHEDULED_TASKS_EXTERNALLY" != "true" ]; then
  API_HEALTH="http://127.0.0.1:${HYPERDX_API_PORT:-8000}/health"
  SENDER="timeout 60 sh -c 'until http_proxy= wget -q -T 5 -O /dev/null $API_HEALTH; do sleep 1; done' </dev/null >/dev/null 2>&1; exec $SENDER"
fi

# Use concurrently to run all services. exec replaces this shell so stop
# signals reach concurrently and, through it, the API's graceful shutdown.
exec ./node_modules/.bin/concurrently \
  "--kill-others-on-fail" \
  "--names=API,APP,ALERT-TASK,SENDER${EXTRA_NAMES}" \
  "PORT=${HYPERDX_API_PORT:-8000} HYPERDX_APP_PORT=${HYPERDX_APP_PORT:-8080} ./packages/api/bin/hyperdx api" \
  "cd ./packages/app/packages/app && HOSTNAME='${HYPERDX_APP_LISTEN_HOSTNAME:-0.0.0.0}' HYPERDX_API_PORT=${HYPERDX_API_PORT:-8000} PORT=${HYPERDX_APP_PORT:-8080} node server.js" \
  "./packages/api/bin/hyperdx task check-alerts" \
  "$SENDER" \
  ${EXTRA_CMDS:+"$EXTRA_CMDS"}
