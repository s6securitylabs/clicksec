#!/bin/sh
set -e

# Go listeners accept multipath TCP by default. Nothing here uses it, so accept
# only ordinary TCP. The supervisor hands this setting on to the collector.
export GODEBUG="${GODEBUG:+$GODEBUG,}multipathtcp=0"

if [ "${CLICKSEC_INGEST_BIND_GUARD:-false}" = 'true' ]; then
  /validate-ingest-bind.sh
fi

# DEPRECATED: The clickhouse.json feature gate has been removed upstream.
# When OTEL_AGENT_FEATURE_GATE_ARG contains clickhouse.json, strip it and
# map it to HYPERDX_OTEL_EXPORTER_CLICKHOUSE_JSON_ENABLE instead. Other feature gates
# are preserved and passed through to the collector.
if echo "$OTEL_AGENT_FEATURE_GATE_ARG" | grep -q "clickhouse.json"; then
  echo "WARNING: '--feature-gates=clickhouse.json' is deprecated and no longer supported by the collector."
  echo "WARNING: Use HYPERDX_OTEL_EXPORTER_CLICKHOUSE_JSON_ENABLE=true instead. This flag will be removed in a future release."
  export HYPERDX_OTEL_EXPORTER_CLICKHOUSE_JSON_ENABLE=true

  # Strip clickhouse.json from the feature gates, keeping any other gates
  REMAINING_GATES=$(echo "$OTEL_AGENT_FEATURE_GATE_ARG" | sed 's/--feature-gates=//' | tr ',' '\n' | grep -v 'clickhouse.json' | tr '\n' ',' | sed 's/,$//')
  if [ -n "$REMAINING_GATES" ]; then
    export OTEL_AGENT_FEATURE_GATE_ARG="--feature-gates=$REMAINING_GATES"
  else
    unset OTEL_AGENT_FEATURE_GATE_ARG
  fi
fi

# Fall back to legacy schema when ClickHouse JSON exporter mode is enabled
if [ "$HYPERDX_OTEL_EXPORTER_CLICKHOUSE_JSON_ENABLE" = "true" ]; then
  export HYPERDX_OTEL_EXPORTER_CREATE_LEGACY_SCHEMA=true
fi

# Run ClickHouse schema migrations if not using legacy schema creation
if [ "${CLICKSEC_SUPPORTED_PROFILE:-}" = 'single-node' ]; then
  if [ "${CLICKSEC_CORE_STORAGE_CONTRACT:-}" != 'single-node-hot-v1' ] || [ -z "$OPAMP_SERVER_URL" ]; then
    echo 'Supported hot storage requires authenticated remote supervisor configuration' >&2
    exit 1
  fi
elif [ "$HYPERDX_OTEL_EXPORTER_CREATE_LEGACY_SCHEMA" != "true" ]; then
  # Run Go-based migrate tool with TLS support
  # TLS configuration:
  # - CLICKHOUSE_TLS_CA_FILE: CA certificate file
  # - CLICKHOUSE_TLS_CERT_FILE: Client certificate file
  # - CLICKHOUSE_TLS_KEY_FILE: Client private key file
  # - CLICKHOUSE_TLS_SERVER_NAME_OVERRIDE: Server name for TLS verification
  # - CLICKHOUSE_TLS_INSECURE_SKIP_VERIFY: Skip TLS verification (set to "true")
  echo "🚀 Using Go-based migrate tool with TLS support 🔐"
  migrate /etc/otel/schema/seed
fi

# Check if OPAMP_SERVER_URL is defined to determine mode
if [ -z "$OPAMP_SERVER_URL" ]; then
  # Standalone mode - run collector directly without supervisor
  echo "Running in standalone mode (OPAMP_SERVER_URL not set)"

  # Build collector arguments with multiple config files
  set -- --config /etc/otelcol-contrib/config.yaml --config /etc/otelcol-contrib/standalone-config.yaml

  # Add OIDC-based bearer token auth config if OIDC_ISSUER_URL is specified,
  # otherwise fall back to static bearer token auth if OTLP_AUTH_TOKEN is
  # specified (only used in standalone mode). These are mutually exclusive:
  # both configure the same receiver's auth.authenticator, so enabling both
  # would just make whichever config file is loaded last win.
  if [ -n "$OIDC_ISSUER_URL" ]; then
    # oidcauthextension requires a non-empty audience unless ignore_audience
    # is set (which we don't expose here, since silently skipping the
    # audience check would weaken the auth rather than just fail loudly).
    # Fail fast with a clear message instead of letting the collector crash
    # on the extension's own less obvious "no audience provided" error.
    if [ -z "$OIDC_AUDIENCE" ]; then
      echo "ERROR: OIDC_ISSUER_URL is set but OIDC_AUDIENCE is not. Both are required to enable OIDC authentication." >&2
      exit 1
    fi
    echo "OIDC_ISSUER_URL is configured, enabling OIDC-based bearer token authentication"
    set -- "$@" --config /etc/otelcol-contrib/standalone-oidc-config.yaml
  elif [ -n "$OTLP_AUTH_TOKEN" ]; then
    echo "OTLP_AUTH_TOKEN is configured, enabling bearer token authentication"
    set -- "$@" --config /etc/otelcol-contrib/standalone-auth-config.yaml
  fi

  # Enable prometheus remote-write of OTLP metrics only when an endpoint is
  # configured. Mirrors the OpAMP-managed IS_PROMQL_ENABLED gating in
  # packages/api/src/opamp/controllers/opampController.ts so the standalone
  # collector does not attempt to export to a missing endpoint.
  if [ -n "$CLICKHOUSE_PROMETHEUS_METRICS_ENDPOINT" ]; then
    echo "CLICKHOUSE_PROMETHEUS_METRICS_ENDPOINT is set, enabling prometheus remote-write"
    set -- "$@" --config /etc/otelcol-contrib/standalone-promql-config.yaml
  fi

  # Add custom config file if specified
  if [ -n "$CUSTOM_OTELCOL_CONFIG_FILE" ]; then
    echo "Including custom config: $CUSTOM_OTELCOL_CONFIG_FILE"
    set -- "$@" --config "$CUSTOM_OTELCOL_CONFIG_FILE"
  fi

  # Pass remaining feature gates to the collector in standalone mode
  if [ -n "$OTEL_AGENT_FEATURE_GATE_ARG" ]; then
    set -- "$@" "$OTEL_AGENT_FEATURE_GATE_ARG"
  fi

  # Execute collector directly
  exec /otelcontribcol "$@"
else
  # Supervisor mode - run with OpAMP supervisor
  echo "Running in supervisor mode (OPAMP_SERVER_URL: $OPAMP_SERVER_URL)"

  if [ "$CLICKSEC_AGENT_ROLE" = "gateway" ]; then
    if [ -z "$CLICKSEC_GATEWAY_ID" ]; then
      CLICKSEC_GATEWAY_ID="${OPAMP_AGENT_INSTANCE_ID:-${CLICKSEC_COMPOSE_SERVICE:-gateway}}"
      export CLICKSEC_GATEWAY_ID
    fi
    if [ -z "$CLICKSEC_GATEWAY_INCARNATION" ]; then
      CLICKSEC_GATEWAY_INCARNATION="$(/resolve-gateway-incarnation.sh "$CLICKSEC_GATEWAY_ID" /etc/otel/supervisor-data)"
      export CLICKSEC_GATEWAY_INCARNATION
    fi
  fi

  if [ "$OTEL_SUPERVISOR_LOGS" = "true" ]; then
    # Create a agent log file for the supervisor and collector child process. Normally
    # this file would be created as a standard file but we just want a FIFO pipe that
    # will pass data over to the tail process in the entrypoint script. This avoids
    # the need to the supervisor to store and forward the logs in its memory while also
    # eliminating the need for volume based storage.
    if [ ! -e /etc/otel/supervisor-data/agent.log ]; then
      mkfifo /etc/otel/supervisor-data/agent.log || echo "Failed to create FIFO" >&2
    fi

    # The supervisor (since 0.167.0) opens this file for writing only. A pipe
    # with no reader then makes it wait forever, and a tailer that stops makes
    # the collector die with "broken pipe". Keep our own handle open so the pipe
    # always has a reader. exec passes this handle on to the supervisor.
    if [ -p /etc/otel/supervisor-data/agent.log ]; then
      exec 9<>/etc/otel/supervisor-data/agent.log
    fi

    # Start the log tailer in the background, once the pipe exists.
    # Arguments: log_file_path [check_interval_seconds]
    /log-tailer.sh /etc/otel/supervisor-data/agent.log 1 &
  fi

  # Serialize environment values safely as JSON (a YAML subset). Keep auth
  # material private and replace the config only after a successful render.
  (
    umask 077
    RUNTIME_CONFIG="$(mktemp /etc/otel/supervisor-data/supervisor-runtime.XXXXXX)"
    trap 'rm -f "$RUNTIME_CONFIG"' 0
    supervisor-config > "$RUNTIME_CONFIG"
    mv "$RUNTIME_CONFIG" /etc/otel/supervisor-data/supervisor-runtime.yaml
  )

  # Log the configuration being used
  if [ -n "$CUSTOM_OTELCOL_CONFIG_FILE" ]; then
      echo "Using custom OTEL config file: $CUSTOM_OTELCOL_CONFIG_FILE"
  else
      echo "CUSTOM_OTELCOL_CONFIG_FILE not set, using default configuration"
  fi

  # Update the command arguments to use the rendered config file
  set -- "$1" --config /etc/otel/supervisor-data/supervisor-runtime.yaml

  # Execute the supervisor with all passed arguments
  exec "$@"
fi
