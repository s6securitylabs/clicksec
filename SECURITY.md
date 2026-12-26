# Security

ClickSec is a preview, not ready for production. Try it on one machine, with
made-up data. See [known limits](docs/known-limitations.md) and
[operations](docs/operations.md) before bringing real telemetry.

## Reporting a vulnerability

Please report security problems privately, in one of two ways:

- **Email:** [security@s6studios.au](mailto:security@s6studios.au)
- **GitHub:** "Report a vulnerability" on the Security page of
  [the public repository](https://github.com/s6securitylabs/clicksec/security)

Do not publish vulnerability steps, exploit payloads, credentials, cookies,
tokens, private hosts, or telemetry in public issues or pull requests. The
support addresses of HyperDX and other upstream projects are not a way to report
problems in ClickSec.

A private report should identify the exact revision/image identity, deployment
profile, affected component, impact, and a minimal synthetic reproduction. Send
sensitive evidence only in one of these two ways. Do not include real customer
telemetry when synthetic data demonstrates the issue.

## Version and deployment scope

No production-certified version or security response SLA is advertised. Include
the exact revision when reporting: it is in the **Help** menu, under **Source
code**, and in the image, in `/licenses/clicksec/SOURCE.txt`.

Protect deployment env files, pipeline keystores, original collector identities,
CLI sessions and recovery sets. Use loopback bindings for the local evaluation.
Keep authentication and TLS verification enabled; do not weaken them to bypass
an enrollment or recovery failure.
