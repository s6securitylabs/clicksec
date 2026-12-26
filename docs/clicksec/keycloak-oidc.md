# Keycloak OIDC login

ClickSec can use a Keycloak confidential OIDC client for browser login while
retaining password login as a recovery path. The server validates the
authorization-code response and stores only the stable OIDC issuer and subject
on the existing ClickSec user. Access remains scoped by that user's existing
ClickSec team and lifecycle role. Tokens and the Keycloak client secret are not
stored in MongoDB.

This login path is separate from telemetry ingestion authentication. The Linux
agent currently uses the ClickSec team ingestion key.

## Keycloak client

Create an OpenID Connect client with:

- **Client authentication:** On (confidential client)
- **Standard flow:** On
- **Valid redirect URI:** the exact public ClickSec UI URL followed by
  `/api/login/oidc/callback`
- **Web origin:** the exact public ClickSec UI origin

The client must provide the `openid`, `profile` and `email` scopes. The
bootstrap user's ID token must contain `email` and `email_verified: true`.
Use an exact redirect URI instead of a wildcard.

The issuer is the realm URL, for example
`https://id.example.com/realms/clicksec`. The ClickSec application container
must be able to resolve and reach it. The browser must be able to reach both
Keycloak and the public ClickSec callback URL.

## ClickSec configuration

Set all four required values in the protected deployment `.env`. A partial
configuration fails closed during application startup.

```dotenv
OIDC_ISSUER_URL=https://id.example.com/realms/clicksec
OIDC_CLIENT_ID=clicksec
OIDC_CLIENT_SECRET=replace-with-keycloak-client-secret
OIDC_CALLBACK_URL=https://clicksec.example.com/api/login/oidc/callback

# Existing ClickSec administrator to link on the first successful login.
OIDC_BOOTSTRAP_EMAIL=admin@example.com
OIDC_PROVIDER_NAME=Keycloak
```

HTTPS is required by default. A lab-only Keycloak reachable solely on a trusted
LAN or Tailscale network can set `OIDC_ALLOW_INSECURE_ISSUER=true`; this permits
the authorization code and tokens to cross that network without TLS, so leave
it false when Keycloak is reachable through HTTPS.

Recreate only the application workload, then inspect its health and bounded
authentication log events:

```bash
docker compose \
  -f docker-compose.yml \
  -f docker-compose.reference.yml \
  -p clicksec-reference \
  up -d --force-recreate --no-deps app
docker compose -p clicksec-reference ps app
docker compose -p clicksec-reference logs --tail 100 app
```

The login page discovers only whether OIDC is enabled and the display name. It
does not expose the issuer, client ID, client secret or bootstrap email.

## First login and recovery

The first Keycloak login links only when all of these are true:

1. A ClickSec user with `OIDC_BOOTSTRAP_EMAIL` already exists.
2. Keycloak returns that exact email after case normalization.
3. Keycloak marks the email verified.
4. The ClickSec user has no different OIDC identity.

After linking, login resolves the user by the immutable `(issuer, subject)`
pair; later email changes do not change account ownership. Remove
`OIDC_BOOTSTRAP_EMAIL` after the first successful link if no further bootstrap
attempt should be possible. Password login remains available for recovery.

Unknown Keycloak identities are refused. This initial contract does not create
teams or users, map realm roles/groups, or link arbitrary existing accounts by
email. Additional users need an explicit provisioning workflow before they can
use OIDC.

## Acceptance check

1. Confirm `/api/installation` returns `oidc.enabled: true` and only the
   configured display name.
2. Open `/login` and select **Continue with Keycloak**.
3. Authenticate as the configured bootstrap user and confirm the callback
   returns to ClickSec search with the existing team data.
4. Log out, authenticate with another realm user and confirm ClickSec refuses
   the unprovisioned identity.
5. Confirm password login still works and no token or client secret appears in
   application logs.
