# Credential lifecycle

ClickSec separates three credential jobs:

- the team API key authenticates telemetry ingestion;
- a one-time per-agent enrollment token creates an immutable agent binding;
- operator-controlled OpAMP environment and certificate files establish the
  supervisor's durable connection after a process restart.

The pinned 0.167.0 supervisor, before our source patch, cannot safely apply
product connection-settings
offers with ClickSec's complete TLS state, so ClickSec does not advertise or
send them. Operator-controlled OpAMP environment and certificate files are the
only supported connection cutover mechanism and remain the source of truth
after restart.

## Enrollment

Issue a token for one instance UID and, optionally, one exact role through the
authenticated team enrollment-token API. The raw token is returned once. Only
its keyed SHA-256 digest and non-secret metadata are stored. List responses do
not contain token values.

Deliver the token to the intended supervisor out of band and use it for first
contact. Expired or revoked tokens, a different instance UID, a different team,
or a role mismatch fail before an agent write. Revoke the token after the
binding is established. The team API key remains an ingestion credential; it
is only a compatibility credential for an agent that is already bound.

## OpAMP TLS

The reference override accepts `http`, `https`, `ws`, or `wss` through
`OPAMP_SERVER_URL`. Verification defaults on. For a private CA or mutual TLS,
mount operator-owned files from outside Git and point the supervisor at the
container paths:

```dotenv
OPAMP_SERVER_URL=https://opamp.example.net
OPAMP_TLS_INSECURE_SKIP_VERIFY=false
OPAMP_TLS_CA_HOST_FILE=/operator/secrets/opamp/ca.pem
OPAMP_TLS_CA_FILE=/run/clicksec/opamp/ca.pem
OPAMP_TLS_CLIENT_CERT_HOST_FILE=/operator/secrets/opamp/client.pem
OPAMP_TLS_CLIENT_CERT_FILE=/run/clicksec/opamp/client.pem
OPAMP_TLS_CLIENT_KEY_HOST_FILE=/operator/secrets/opamp/client-key.pem
OPAMP_TLS_CLIENT_KEY_FILE=/run/clicksec/opamp/client-key.pem
OPAMP_TLS_SERVER_NAME=opamp.example.net
```

The client certificate and key are optional as a pair. `OPAMP_TLS_CA_FILE` is
the server-trust root; it is not the CA that issued the client certificate.
Keep the server-trust root distinct from the client certificate chain. When an
intermediate client chain is required, include that chain in the mounted client
certificate file. The server-trust CA file is required when the endpoint is not
trusted by the image's system roots. Do not set
`OPAMP_TLS_INSECURE_SKIP_VERIFY=true` in production. TLS termination may be at
the OpAMP service or a trusted reverse proxy, but the supervisor must validate
the endpoint name and trust chain. Mount permissions must let the collector
runtime identity (UID 10001 in the reference image) read the files; prefer
ownership/ACLs scoped to that identity over world-readable private keys. File
contents and key values must not enter Compose files, logs, screenshots, or
evidence artifacts.

## Ingestion-key rotation and cutover

1. Rotate the team API key with a grace interval long enough to update and
   verify every supervisor. The supported request range is 5 minutes through
   24 hours; the default is 1 hour.
2. During grace, both the current and nonexpired previous keys authenticate
   ingestion. ClickSec classifies authenticated OpAMP requests only as
   `enrollment`, `previous`, or `current`; raw credential values never enter
   logs or metric attributes.
3. Update each supervisor's durable `OPAMP_AGENT_AUTH`, server-trust CA file,
   and optional client-certificate/key mounts. Force-recreate the supervisor so
   the new environment and external files are loaded.
4. Restart or recreate one canary. Verify trusted TLS, OpAMP reconnect, the
   expected immutable instance/role binding, and remote-config convergence.
5. Complete the remaining supervisors and verify convergence before the old
   key expires. Never shorten grace based only on `lastSeen`; verify the
   presented credential and certificate classes at the TLS termination point.
6. Let the previous key expire. Revoke now-unused enrollment tokens and remove
   superseded secret files according to the operator's secret-store policy.

If a supervisor restarts before its operator configuration is updated, restore
the previous/current key pairing while still inside grace or update the
operator-controlled environment and files, then recreate the supervisor and
verify reconnect and convergence.

## Explicit unsupported residuals

The product connection-settings offer path is disabled and re-carried. In the
pinned supervisor, `OpAMPConnectionSettings.tls.ca_pem_contents` is ignored,
`TLSCertificate.ca_cert` is loaded as the server-trust root even though that
field describes the client signing chain, and omitting the client certificate
sets `insecure_skip_verify`. That cannot represent distinct client-chain and
server-trust CAs without a verification downgrade. The server therefore omits
the `OffersConnectionSettings` capability and never sends an offer, including
to enrollment- or previous-key requests.

The pinned supervisor also emitted no certificate signing request. ClickSec
has no CSR handler, certificate issuance or renewal route, or
certificate-lifecycle API/UI. Automated agent-originated certificate issuance
and renewal are unsupported. Operators own CA and client-certificate
provisioning, replacement, and restart-safe mounts.

The Phase 5 pipeline compiler remains byte-unchanged. In the reference
deployment, the assigned gateway `:8888` and `:24225` listeners are restricted
to localhost at the Compose publication layer. Production authentication and
firewall policy for any deliberately exposed receiver remains an operator
responsibility; this deployment hardening is not a general receiver-lifecycle
or network-policy implementation.
