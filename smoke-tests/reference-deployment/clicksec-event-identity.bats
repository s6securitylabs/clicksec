#!/usr/bin/env bats

# The Phase 8 event-identity schema must be present on the MAIN database in a
# real deployment.
#
# This exists because the Phase 8 integration suites CREATE the dedup columns
# themselves in `beforeAll` (productionReplayClickHouse.int.test.ts:60), so they
# prove the identity logic is correct given the schema and prove nothing about
# the schema ever being created. On 2026-09-10 the first real deployment had no
# `__clicksec_event_id` on `default.otel_logs` at all, because the gateway ran
# with CREATE_LEGACY_SCHEMA=true and skipped `migrate` entirely.
#
# This test therefore NEVER creates the columns. It asserts they are already
# there, which is the only way to detect that regression.

load 'test_helpers/utilities.bash'

_ch() {
    docker compose exec -T ch-server clickhouse-client --query "$1"
}

@test "event-identity: the main database carries the ClickSec identity columns" {
    local cols
    cols="$(_ch "SELECT name FROM system.columns WHERE database='default' AND table='otel_logs' AND name LIKE '__clicksec_%' ORDER BY name FORMAT TSV")"

    # All five projections from 00009_clicksec_event_dedup.sql.
    for expected in __clicksec_content_hash __clicksec_event_id \
                    __clicksec_identity_version __clicksec_ingest_version \
                    __clicksec_team_id; do
        echo "${cols}" | grep -qx "${expected}" \
            || { echo "missing column ${expected} on default.otel_logs" >&3
                 echo "present: ${cols}" >&3
                 return 1; }
    done
}

@test "event-identity: the migration ran rather than the exporter's legacy schema" {
    # The gateway must not be in legacy-schema mode, or `migrate` is skipped and
    # the columns above can only be present by accident.
    local legacy
    legacy="$(docker compose exec -T otel-collector sh -c 'echo "${HYPERDX_OTEL_EXPORTER_CREATE_LEGACY_SCHEMA:-unset}"' | tr -d '\r\n')"
    [ "${legacy}" = "false" ]
}

@test "event-identity: the edge database carries them too" {
    # edge_direct already had these; assert it stays that way so a future change
    # cannot silently regress one database while fixing the other.
    local cols
    cols="$(_ch "SELECT count() FROM system.columns WHERE database='edge_direct' AND table='otel_logs' AND name='__clicksec_event_id' FORMAT TSV")"
    [ "$(echo "${cols}" | tr -d '\r\n ')" = "1" ]
}

@test "event-identity: the identity columns can actually be SELECTed" {
    # Presence is not readability. On 2026-09-10, after the columns were added
    # to a table the legacy exporter had created, every query naming one still
    # failed for the pre-existing part:
    #
    #   Code 43. Illegal types of arguments: Map(Nothing, Nothing), String for
    #   function arrayElement: In scope ([] AS LogAttributes)['clicksec.event_id']
    #
    # The whole SELECT errors, so the case-evidence resolver could not run at
    # all -- while the test above passed, because the columns did exist. The
    # The migrate boundary now inspects active-part metadata and materializes
    # only when a part physically lacks required columns; this asserts the
    # resulting readability.
    for column in __clicksec_content_hash __clicksec_event_id \
                  __clicksec_identity_version __clicksec_ingest_version \
                  __clicksec_team_id; do
        run _ch "SELECT count() FROM default.otel_logs WHERE notEmpty(toString(\`${column}\`)) OR 1 FORMAT TSV"
        [ "${status}" -eq 0 ] || {
            echo "SELECTing ${column} from default.otel_logs failed:" >&3
            echo "${output}" >&3
            return 1
        }
    done
}
