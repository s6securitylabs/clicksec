#!/usr/bin/env bash
set -euo pipefail

ci_project=${1:?CI compose project is required}
compose=(docker compose -p "$ci_project" -f "${COMPOSE_FILE:-./docker-compose.ci.yml}")

ready=false
for _attempt in $(seq 1 60); do
  if "${compose[@]}" exec -T db mongosh --quiet --port 29999 \
    --eval 'quit(db.adminCommand({ping: 1}).ok ? 0 : 1)' >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 0.5
done
if [[ $ready != true ]]; then
  echo 'MongoDB did not become ready for replica-set initialization' >&2
  exit 1
fi

"${compose[@]}" exec -T db mongosh --quiet --port 29999 --eval '
  try {
    rs.status();
  } catch (error) {
    if (error.codeName !== "NotYetInitialized") throw error;
    rs.initiate({
      _id: "hdx-ci-rs",
      members: [{ _id: 0, host: "db:29999" }]
    });
  }
' >/dev/null

primary=false
for _attempt in $(seq 1 60); do
  if "${compose[@]}" exec -T db mongosh --quiet --port 29999 \
    --eval 'quit(db.hello().isWritablePrimary ? 0 : 1)' >/dev/null 2>&1; then
    primary=true
    break
  fi
  sleep 0.5
done
if [[ $primary != true ]]; then
  echo 'MongoDB replica set did not elect a primary' >&2
  exit 1
fi
