#!/usr/bin/env bash
# Run E2E inside the shared, bounded test-environment lifecycle.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"
for argument in "$@"; do
  case "$argument" in
    --keep-running|--no-cleanup)
      echo 'Test services are always removed. Use --ui for a bounded interactive session.' >&2
      exit 2 ;;
  esac
done

export HDX_E2E_SLOT="${HDX_E2E_SLOT:-$(printf '%s' "$(basename "$REPO_ROOT")" | cksum | awk '{print $1 % 100}')}"

export HDX_E2E_OPAMP_PORT="${HDX_E2E_OPAMP_PORT:-$((20320 + HDX_E2E_SLOT))}"
export HDX_E2E_CH_PORT="${HDX_E2E_CH_PORT:-$((20500 + HDX_E2E_SLOT))}"
export HDX_E2E_CH_NATIVE_PORT="${HDX_E2E_CH_NATIVE_PORT:-$((20600 + HDX_E2E_SLOT))}"
export HDX_E2E_API_PORT="${HDX_E2E_API_PORT:-$((21000 + HDX_E2E_SLOT))}"
export HDX_E2E_MONGO_PORT="${HDX_E2E_MONGO_PORT:-$((21100 + HDX_E2E_SLOT))}"
export HDX_E2E_APP_LOCAL_PORT="${HDX_E2E_APP_LOCAL_PORT:-$((21200 + HDX_E2E_SLOT))}"
export HDX_E2E_APP_PORT="${HDX_E2E_APP_PORT:-$((21300 + HDX_E2E_SLOT))}"


export PLAYWRIGHT_HTML_OPEN=never
export MONGO_URI="${MONGO_URI:-mongodb://localhost:${HDX_E2E_MONGO_PORT}/hyperdx-e2e?directConnection=true}"
if [[ -z "${CLICKSEC_TEST_PROJECT:-}" ]]; then
  services=()
  for argument in "$@"; do
    if [[ "$argument" == --local ]]; then services=(--service ch-server); fi
  done
  exec python3 "$SCRIPT_DIR/test-environment.py" -f "$REPO_ROOT/packages/app/tests/e2e/docker-compose.yml" "${services[@]}" -- bash "$SCRIPT_DIR/test-e2e.sh" "$@"
fi
E2E_PROJECT="$CLICKSEC_TEST_PROJECT"
DOCKER_COMPOSE_FILE="$COMPOSE_FILE"
readonly MAX_MONGODB_WAIT_ATTEMPTS=15
readonly MONGODB_WAIT_DELAY_SECONDS=1
readonly MAX_CLICKHOUSE_WAIT_ATTEMPTS=30
readonly CLICKHOUSE_WAIT_DELAY_SECONDS=1
LOCAL_MODE=false
PLAYWRIGHT_FLAGS=()
for argument in "$@"; do
  if [[ "$argument" == --local ]]; then LOCAL_MODE=true
  else PLAYWRIGHT_FLAGS+=("$argument")
  fi
done

check_mongodb_health() {
  # A fresh replica set can answer ping before it can accept writes. The next
  # step initializes it and requires a writable primary before starting tests.
  docker compose -p "$E2E_PROJECT" -f "$DOCKER_COMPOSE_FILE" exec -T db mongosh --quiet \
    --eval 'quit(db.adminCommand({ping: 1}).ok ? 0 : 1)'
}

check_clickhouse_health() {
  # Health check from HOST perspective (not inside container)
  # This ensures the port is actually accessible to Playwright
  curl -sf "http://localhost:${HDX_E2E_CH_PORT}/ping" >/dev/null 2>&1 || wget --spider -q "http://localhost:${HDX_E2E_CH_PORT}/ping" 2>&1
}

wait_for_clickhouse() {
  echo "Waiting for ClickHouse to be ready..."
  local attempt=1

  while [ $attempt -le $MAX_CLICKHOUSE_WAIT_ATTEMPTS ]; do
    if check_clickhouse_health >/dev/null 2>&1; then
      echo "ClickHouse is ready"
      return 0
    fi

    if [ $attempt -eq $MAX_CLICKHOUSE_WAIT_ATTEMPTS ]; then
      local total_wait=$((MAX_CLICKHOUSE_WAIT_ATTEMPTS * CLICKHOUSE_WAIT_DELAY_SECONDS))
      echo "ClickHouse failed to become ready after $total_wait seconds"
      echo "Try running: docker compose -p $E2E_PROJECT -f $DOCKER_COMPOSE_FILE logs ch-server"
      return 1
    fi

    echo "Waiting for ClickHouse... ($attempt/$MAX_CLICKHOUSE_WAIT_ATTEMPTS)"
    attempt=$((attempt + 1))
    sleep $CLICKHOUSE_WAIT_DELAY_SECONDS
  done
}

# Initialize the single-node replica set. Pipeline CRUD uses Mongo
# transactions, which a standalone mongod rejects, so this must succeed before
# the API is allowed to start. Mirrors scripts/init-ci-mongo-replica-set.sh.
init_mongodb_replica_set() {
  echo "Initializing MongoDB replica set..."
  docker compose -p "$E2E_PROJECT" -f "$DOCKER_COMPOSE_FILE" exec -T db \
    mongosh --quiet --eval '
      try {
        rs.status();
      } catch (error) {
        if (error.codeName !== "NotYetInitialized") throw error;
        rs.initiate({
          _id: "hdx-e2e-rs",
          members: [{ _id: 0, host: "localhost:27017" }]
        });
      }
    ' >/dev/null 2>&1 || true

  local attempt=1
  while [ $attempt -le $MAX_MONGODB_WAIT_ATTEMPTS ]; do
    if docker compose -p "$E2E_PROJECT" -f "$DOCKER_COMPOSE_FILE" exec -T db \
      mongosh --quiet --eval 'quit(db.hello().isWritablePrimary ? 0 : 1)' \
      >/dev/null 2>&1; then
      echo "MongoDB replica set has a primary"
      return 0
    fi
    attempt=$((attempt + 1))
    sleep "$MONGODB_WAIT_DELAY_SECONDS"
  done

  echo "ERROR: MongoDB replica set did not elect a primary"
  return 1
}

wait_for_mongodb() {
  echo "Waiting for MongoDB to be ready..."
  local attempt=1

  # Verify mongosh is available in the container
  if ! docker compose -p "$E2E_PROJECT" -f "$DOCKER_COMPOSE_FILE" exec -T db which mongosh >/dev/null 2>&1; then
    echo "ERROR: mongosh not found in MongoDB container"
    echo "Container may not be running or using incompatible image"
    echo "Try running: docker compose -p $E2E_PROJECT -f $DOCKER_COMPOSE_FILE logs db"
    return 1
  fi

  while [ $attempt -le $MAX_MONGODB_WAIT_ATTEMPTS ]; do
    local result
    if result=$(check_mongodb_health); then
      echo "MongoDB is ready for replica-set initialization"
      return 0
    fi

    if [ $attempt -eq $MAX_MONGODB_WAIT_ATTEMPTS ]; then
      local total_wait=$((MAX_MONGODB_WAIT_ATTEMPTS * MONGODB_WAIT_DELAY_SECONDS))
      echo "MongoDB failed to become ready after $total_wait seconds"
      echo "Last error: $result"
      return 1
    fi

    echo "Waiting for MongoDB... ($attempt/$MAX_MONGODB_WAIT_ATTEMPTS)"
    attempt=$((attempt + 1))
    sleep $MONGODB_WAIT_DELAY_SECONDS
  done
}


wait_for_clickhouse
if [[ "$LOCAL_MODE" == false ]]; then
  wait_for_mongodb
  init_mongodb_replica_set
fi
cd "$REPO_ROOT/packages/app"
if [[ "$LOCAL_MODE" == true ]]; then
  yarn test:e2e --local "${PLAYWRIGHT_FLAGS[@]}"
else
  yarn test:e2e "${PLAYWRIGHT_FLAGS[@]}"
fi
