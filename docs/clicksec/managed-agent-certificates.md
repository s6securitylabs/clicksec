# Managed agent connection and certificate operation

The opt-in private OpAMP policy supplies a fixed server endpoint and separate
server and client trust. Existing unmanaged HTTP deployments retain their
current configuration. Enabling a client issuer requires native HTTPS and
authenticated enrollment; a bound incarnation subsequently requires its current
owned client certificate as well as the normal team credential.

Set `CLICKSEC_OPAMP_CONNECTION_CONFIG_FILE` to an absolute, owned 0600 JSON file
under private real directories. Its version 1 schema is:

```json
{
  "version": 1,
  "endpoint": "https://opamp.example.internal:8000/v1/opamp",
  "serverTrustCAFile": "/private/opamp/server-ca.pem",
  "tls": {
    "certificateFile": "/private/opamp/server.pem",
    "keyFile": "/private/opamp/server-key.pem",
    "clientCAFile": "/private/opamp/client-ca.pem"
  },
  "issuer": {
    "certificateFile": "/private/opamp/client-ca.pem",
    "keyFile": "/private/opamp/client-issuer-key.pem",
    "generation": 1,
    "lifetimeHours": 24
  }
}
```

All referenced files have the same private file requirements. API configuration
belongs to the API process UID; supervisor state belongs to the
agent process UID (10001 in the shipped Collector image). Existing mounted
supervisor directories must be changed to owned 0700 during a stopped-agent
upgrade. Group/world-accessible state and symlink paths are refused; the runtime
does not silently repair unsafe existing directories.

The server leaf
requires serverAuth, a current lifetime and a matching private key. The client
issuer is a separate current CA with its matching key; its file must equal
`tls.clientCAFile`. This supported configuration uses one dedicated root per CA
file and direct issuer signatures. General CA bundle migration and issuer root
rollover remain open work for the full HLD/C07/FLEET-10 scope and require a
supported overlap, rollout and retirement procedure. This slice delivers agent
leaf lifecycle; it does not close or waive that remaining root lifecycle work.

The patched maintained supervisor is built from authenticated contrib commit
`12e6ffebc669eb1ff62351328dc39b0fd1816791`. Installation refuses changed hashes or
integration hooks and keeps the existing dependency graph verification. Managed
`edge` and `gateway` roles advertise connection-settings support by default;
`OPAMP_AGENT_CONNECTION_SETTINGS=false` explicitly disables it. Enable the
private issuer flow with `OPAMP_AGENT_CERTIFICATES=true`, an HTTPS
`OPAMP_SERVER_URL`, the independent `OPAMP_TLS_CA_FILE` and a fresh role-bound
enrollment token in `OPAMP_AGENT_AUTH`. Insecure server verification is refused
when certificates are enabled. Existing certificate-less managed agents need an
explicit fresh enrollment rather than a bearer-only implicit upgrade.

The supervisor generates a P-256 key and CSR locally. The API verifies the CSR
signature, reloads the owned team/enrollment/role and replaces caller subjects
and extensions with a fixed clientAuth identity. The API never receives the
agent's private key. The maintained OpAMP offer omits `private_key` and supplies
the client chain through `certificate.ca_cert`; server trust comes exclusively
from `tls.ca_pem_contents`. These are distinct protocol fields. See the
[OpAMP specification](https://opentelemetry.io/docs/specs/opamp/) and maintained
[OpenSSL CA command](https://docs.openssl.org/3.5/man1/openssl-ca/).

Private 0600 `clicksec_csr.json` and `clicksec_connection.json` files live under
the supervisor's owned 0700 storage directory. The latter records both the
current and candidate connection before disconnect. A verified reconnect
promotes the candidate; an unknown acknowledgement retains it for restart
reconciliation. Previous credentials are restored only after a verified previous
connection succeeds. Keys, credentials and these files must not be copied into
support bundles or public effective-config evidence. Storage requires a local
POSIX filesystem with durable fsync and atomic rename; shared/network filesystem
semantics are outside this tested topology.

Certificate mode validates the startup connection and every persisted current or
candidate connection before a client starts. HTTP, unverified TLS and disabled
connection-settings capability are refused before any credential can be sent.
Replacing a live connection carries forward only the latest actual in-process
Collector health report. A fresh process starts unhealthy until a new runtime
report arrives; health and APPLIED status are never recovered as authority from
the private connection file.

Renewal is requested when the current leaf has at most a third of its issued
lifetime left, capped at a 24-hour advance interval. Pending CSR keys survive a
restart and are replaced only after the active key has been accepted. The API
persists a unique issuance intent and trusted audit correlation before signing.
An issued public certificate remains pending until the native verified TLS
socket reconnects with that exact fingerprint; only then is the audit allowed
and the prior fingerprint retired. HTTP certificate headers have no authority.
Invalid, expired, missing, foreign or revoked certificates are refused before
normal status/config mutation. Removing issuer configuration does not clear a
previously issued incarnation's certificate requirement.

For an explicit retirement, run the private offline CLI against the compiled
API and the owned metadata database. Preview is the default:

```sh
MONGO_URI=... node scripts/clicksec/agent-certificate.mjs \
  --team TEAM_ID --instance INSTANCE_UID \
  --expected-generation GENERATION --reason 'Replace this owned agent'
```

The same command with `--apply` records a durable revocation intent, begins the
audit as `system:opamp-certificate-operator`, revokes the exact generation and
completes the audit after stored proof. Repeating the same intent is idempotent;
foreign teams, another generation or a different reason are refused. Interrupted
revocations remain fenced pending reconciliation. Revoked incarnations cannot
issue another CSR; replace them through an explicit new owned enrollment.

Focused API tests cover private config parsing, separate native TLS trust,
maintained OpenSSL issuance, two role-bound agents, missing/invalid/expired/
foreign certificates, restart/concurrent issuance, fingerprint retirement,
revocation and issuer-policy omission. Opt-in tests use only the isolated local
Mongo database `clicksec_certificates_20261006`. The supervisor process suite
additionally requires explicit maintained supervisor, Collector and serializer
binary paths and their explicit SHA-256 identities.

## Isolated verification — 2026-10-06

The final normal process proof passed all three tests with two maintained
supervisors and real Collector child processes. It exercised independent
edge/gateway keys, a signed short-lived fixture leaf and automatic renewal,
interruption after server acceptance but before client acknowledgement, a hard
process restart, retired bootstrap credentials, API/Mongo reconnection and
unrelated server/client trust refusal before metadata effects. The lost-reply
fixture withholds every concurrent matching response until the owned process is
killed. The fixture changes no production lifetime or clock.
The same three actual process tests passed on the race-instrumented maintained
supervisor, with `GORACE=halt_on_error=1` and a retained race-report flag across
every connection/process replacement. Its static local proof binary SHA-256 is
`2d01a013faf1433ae9d781790065de6de812d2d175b1005916203af8399f21fc`.
It was built from the same installed source with `CGO_ENABLED=1`, `GOMAXPROCS=2`,
`GOFLAGS=-p=2`, `go test -race ./...` and
`go build -race -trimpath -ldflags='-s -linkmode=external -extldflags=-static'`.
Static linking permits this Alpine-built test executable to run on the Ubuntu
proof host without installing a foreign loader; shipped supervisors remain the
normal static production build.

Nine focused API suites passed 27 tests, including actual native HTTPS missing,
invalid, expired, foreign and revoked certificate requests, private issuer
failure/recovery, concurrent issuance and durable audit receipts. API type check
and scoped ESLint passed without findings. All maintained supervisor tests passed
normally and with the Go race detector; this includes twelve added private state,
CSR, atomic client, current/candidate TLS and actual health regressions. Eight
standard-library patch tests plus two installer tests also passed with race
instrumentation. Serializer tests and all eleven Collector packaging assertions
passed. No escape-hatch ceiling was increased.

The source API signer tests used the host OpenSSL 3.0.13 executable. The packaged
3.5.9 executable and loader/package compatibility checks below are separate
evidence; end-to-end issuer admission on complete release images remains a
required release check.

The maintained source archive SHA-256 is
`7d87add3263b619f20ec0b76f3616697825e895656893a8679b67c74e8a8f9c6`.
The reviewed supervisor `go.mod` and `go.sum` remain
`f178ceeb83299d34b5c0eebd786798be2f0f4c9ebe92d5a3479bdc4a44ee32bb` and
`117e2b0f95ac9cef1d76104d84eeac858c663f0c43813fbdb7bb1e425323e0db`.
The normal local proof binaries are:

| Binary | SHA-256 |
| --- | --- |
| Maintained supervisor | `8515c7e9d550f5faba43c7753bf493ca1ced5f643e8eae11d782e96084b6dd4c` |
| Supervisor serializer | `343796f6bac6290002734a7b2df1109d6d621f5d9df0d585402032e04ae701f5` |
| Maintained Collector | `58d26ddc6279d5ad86475a205e06759606123fa3ff5f584354958df70544e7fd` |

Set the three `CLICKSEC_{SUPERVISOR,COLLECTOR,SUPERVISOR_CONFIG}_BINARY` variables
and their corresponding `_SHA256` variables to those explicit local files.
The actual process test command is:

```sh
cd packages/api
JEST_RETRY_TIMES=0 \
CLICKSEC_CERTIFICATE_PROOF_MONGO=mongodb://127.0.0.1:32777/clicksec_certificates_20261006 \
yarn ci:unit src/fleet/__tests__/supervisorCertificate.live.test.ts \
  --runInBand --coverage=false
```

The signer executable was separately verified in uniquely named disposable
containers on the exact admitted Node and all-in-one bases. The all-in-one
ClickHouse base is
`clickhouse/clickhouse-server:26.5-alpine@sha256:c6c0e2d58e20db9b933f0236a9c65b12e3b49bf27a8a4058193f2ea43224d26f`;
the Node base digest is
`sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32`.
Both use Alpine 3.24.1 and admit `openssl=3.5.9-r0` with matching
`libcrypto3`/`libssl3` packages. The actual all-in-one `openssl version` reported
3.5.9 and its musl loader, SSL and crypto dependencies resolved. The OpenSSL
executable is installed by that base's package manager rather than copied
across different Alpine versions. Complete release image builds, operational
cutover and issuer root rollover remain separate required gates.
