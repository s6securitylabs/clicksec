# Reference collector image upgrades

ClickSec can stage a digest-pinned Collector image through the existing
FleetConfig rollout and rollback path. The actuator in
`scripts/clicksec/reference-image-rollout.mjs` is intentionally limited to the
named reference Docker Compose deployment. It is not a generic Kubernetes,
bare-metal, container-engine, or operator abstraction.

## Image intent

Image intent is versioned FleetConfig content:

```json
{
  "image": {
    "repository": "registry.example.test/clicksec/otel-collector",
    "digest": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "expectedServiceVersion": "0.167.0"
  }
}
```

The repository is a bounded OCI repository name without a tag or embedded
digest. `digest` must be a lower-case SHA-256 digest, and
`expectedServiceVersion` must be the exact value the restarted agent reports.
Tags and mutable targets are rejected. Operational fields such as progress,
restart commands, or per-agent upgrade state are not part of versioned
content. Image intent is control-plane metadata and is removed before the
Collector remote configuration is rendered.

## Reference actuator

Supply the API endpoint, authenticated session cookie, and the repository
allowlist through the process environment. Values are never accepted as team
arguments or inserted into shell commands.

`CLICKSEC_REFERENCE_API_URL` must be an origin without userinfo, a non-root
path, query, or fragment. HTTP is accepted only for the exact loopback hosts
`localhost` (case-insensitive, with an optional final dot), `[::1]`, and
canonical four-octet decimal IPv4 literals in `127.0.0.0/8`. Shorthand,
integer, hexadecimal, octal, encoded, and other alternate numeric spellings
are rejected; every remote endpoint requires HTTPS. Accepted values are
canonicalized to their origin before the actuator appends its fixed internal
request paths.

```bash
export CLICKSEC_REFERENCE_API_URL=http://localhost:8000
export CLICKSEC_REFERENCE_API_COOKIE='session=<authenticated-value>'
export CLICKSEC_REFERENCE_IMAGE_REPOSITORIES='registry.example.test/clicksec/otel-collector'

# Dry-run is the default.
node scripts/clicksec/reference-image-rollout.mjs rollout \
  --fleet-version 7 \
  --role edge \
  --label compose-service=otel-collector-edge

# Mutation and one-service recreation require an explicit flag.
node scripts/clicksec/reference-image-rollout.mjs rollout \
  --fleet-version 7 \
  --role edge \
  --label compose-service=otel-collector-edge \
  --apply
```

Only `otel-collector` and `otel-collector-edge` are mapped, through their exact
`compose-service` labels, to fixed services in `docker-compose.reference.yml`.
The actuator invokes Docker with argument arrays and `shell: false`; the image
reference is passed only through the fixed Compose environment override. API
URL and cookie values are not logged.

`status` is read-only. A repeated `rollout --apply` resumes only the same active
fleet version and exact selector. Rollback must name the current
last-known-good version and delegates to the same actuator:

```bash
node scripts/clicksec/reference-image-rollout.mjs status \
  --fleet-version 7 \
  --role edge \
  --label compose-service=otel-collector-edge

node scripts/clicksec/reference-image-rollout.mjs rollback \
  --fleet-version 6 \
  --role edge \
  --label compose-service=otel-collector-edge \
  --apply
```

## Success and stop conditions

Upgrade status is a read-only projection layered on the existing rollout
classifier. It is never persisted per agent. A target is upgraded only after:

1. the exact selected instance remains continuous across recreation;
2. a contact newer than the post-Compose baseline is observed;
3. exactly one reported `service.version` equals the image intent;
4. the selected FleetConfig version was offered after rollout began; and
5. the reported hash equals the offered hash with status `APPLIED`.

Awaiting restart, re-enrollment, unreported or wrong version, pending,
applying, applied, failed, and stale evidence remain distinguishable. An old
version with `APPLIED`, a new version with an old hash, a missing version, a
substituted instance, stale contact, or partial target set is never upgraded.
Failed, stale, unknown-instance, and post-contact wrong/unreported version
states stop the bounded segment. The actuator never widens to another service
or selector.

The actuator's `converged: true` result means the selected target passed these
checks. Its separate `completed` field mirrors the fleet API's rollout
completion state. An image-bearing last-known-good version may keep a healthy
candidate rollout active as a rollback canary; in that case the actuator reports
`converged: true`, `completed: false`, and `canaryActive: true`. Do not stage a
different rollout while that canary is active. A completed rollback can later
appear as `inactive` after the API finalizes it.

The live reference smoke builds two local immutable digests over the unchanged
production-pinned Collector image, proves stale and wrong-version stops,
upgrades only the selected edge service, and restores the prior digest,
version, and applied config through the last-known-good path. This is reference
deployment evidence, not production orchestration or resilience evidence.
