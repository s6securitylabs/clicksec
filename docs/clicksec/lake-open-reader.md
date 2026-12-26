# Open lake reader guide

ClickSec's logs archive uses Apache Iceberg table metadata and Parquet data
objects so standard tools can read it. The verified fallback reader is
ClickHouse 26.5's direct object-store table function; the reference harness also
uses a plain HTTP client with a short-lived read-only object capability. The
REST-catalog reader combination remains unclaimed because the admitted
Lakekeeper/RustFS credentials did not work in that ClickHouse path.

The server derives an opaque `clicksec_<team-token>` namespace, `logs_v1` table,
and `tenants/<team-token>/logs/v1` object prefix. It partitions by `team_token`;
production readers must also bound `event_time`, choose a known snapshot when
repeatability matters, and cap returned rows. Callers never supply these storage
identities to the ClickSec API.

The v1 logs schema preserves `event_id`, `identity_version`, `event_time`, body,
raw source fields, and server-owned team/pipeline tokens. Schema evolution must
remain additive and versioned. A consumer must reject an unknown identity or
layout version rather than guessing.

## Read-only credential contract

A reader receives either a server-kept read role or a short-lived capability
bound to one method and one exact tenant object. It never receives the
continuous-writer or maintenance credential. The reference proof verifies GET,
then verifies the same capability cannot PUT and cannot be changed to another
tenant prefix. The application role permits read only; create, alter, commit,
and delete are denied.

Credential acquisition, rotation, and revocation remain a deployment-operator
boundary. Do not place credentials in browser state, URLs, logs, evidence, or
manifests. Redacted hashes may identify an evidence run; secrets and raw payload
bytes may not.

Example logical query (tools use their own Iceberg/Parquet syntax):

```sql
SELECT event_id, event_time, body, raw
FROM clicksec_<team-token>.logs_v1
WHERE team_token = <server-issued-team-token>
  AND event_time >= <bounded-start>
  AND event_time < <bounded-end>
LIMIT <server-ceiling>;
```

The current support boundary is Linux amd64, logs only, reference-scale
single-node RustFS, and read-only access. A health check, TLS connection, object
listing, or unpinned latest snapshot is not delivery or isolation evidence.
