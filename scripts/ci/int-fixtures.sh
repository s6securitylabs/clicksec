#!/usr/bin/env bash
# Run the suites listed in scripts/ci/int-suites.cjs against scratch databases.
# scripts/test-environment.py runs this inside its own containers; start it with
# `make ci-int-fixtures`. Arguments go to Jest.
set -euo pipefail
cd "$(dirname -- "$0")/../.."

project=${CLICKSEC_TEST_PROJECT:?Run this with: make ci-int-fixtures}
bash scripts/init-ci-mongo-replica-set.sh "$project"
bash scripts/init-ci-clickhouse-schema.sh "$project"

clickhouse="http://127.0.0.1:${HDX_CI_CH_PORT:-18123}"
scratch() {
  printf 'mongodb://127.0.0.1:%s/%s?replicaSet=hdx-ci-rs&directConnection=true' \
    "${HDX_CI_MONGO_PORT:-39999}" "$1"
}

# The exact names are part of each suite's guard. See
# packages/api/src/testSupport/scratchDatabases.ts.
CLICKSEC_GOVERNANCE_TEST_MONGO_URI=$(scratch clicksec_governance_20261006)
CLICKSEC_CASE_FINDING_TEST_MONGO_URI=$(scratch clicksec_case_finding_20261007)
CLICKSEC_SUPPRESSION_TEST_MONGO_URI=$(scratch clicksec_detection_suppression_20261007)
export CLICKSEC_GOVERNANCE_TEST_MONGO_URI CLICKSEC_CASE_FINDING_TEST_MONGO_URI
export CLICKSEC_SUPPRESSION_TEST_MONGO_URI
export CLICKSEC_GOVERNANCE_CH_TEST_URL=$clickhouse CLICKSEC_GOVERNANCE_CH_TEST_ISOLATED=1
export CLICKSEC_TENANT_BOUNDARY_URL=$clickhouse CLICKSEC_TENANT_PROOF_ISOLATED=1
export CLICKSEC_EXACT_READ_LIVE_URL=$clickhouse
# The same servers and database as packages/api/.env.test, which each test file
# loads again. They are set here so the check before the run can see them.
MONGO_URI=$(scratch hyperdx-test)
export MONGO_URI CLICKHOUSE_HOST=$clickhouse
export CLICKSEC_DEDUP_LIVE=1 CLICKSEC_DETECTION_DELIVERY_ISOLATED=1

# executionDelivery sends webhooks to a receiver it starts on this address. The
# product refuses private addresses unless they are listed here.
export WEBHOOK_HOSTNAME_ALLOWLIST=127.0.0.1

# These suites change shared state, so a second attempt would not be a fair
# repeat of the first. A failure should show the first time.
export JEST_RETRY_TIMES=0

exec npx nx run-many -t ci:int-fixtures --parallel=false --output-style=stream "$@"
