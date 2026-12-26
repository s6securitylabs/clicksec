# Contributing to ClickSec

[Home](README.md) · [Security](SECURITY.md) ·
[License and upstream](docs/upstream-and-license.md)

Useful contributions include clearer docs, synthetic bug reproductions, tests,
and focused fixes. Start by reading the
[evaluation limits](docs/known-limitations.md). Please describe what changed,
why, and how you checked it. Keep a pull request focused so a reviewer can
inspect its scope.

## Report a bug or propose a feature

Use the repository's bug or feature issue template where available. Include the
source revision or image identity, deployment profile, expected and actual
behavior, and a minimal reproduction with synthetic data. Redact log extracts.
Do not publish vulnerabilities or sensitive evidence; follow
[Security](SECURITY.md). No verified ClickSec private contact or external
support channel is advertised.

## Architecture

The UI and API are in `packages/app` and `packages/api`. Shared query and schema
utilities are in `packages/common-utils`. The collector and supervisor changes
are in `packages/otel-collector`; the source CLI is in `packages/cli`.
ClickHouse stores telemetry. MongoDB stores accounts, team settings, sources,
saved searches, dashboards, and alert metadata. Reference storage and networking
contracts are in [Compose](docker-compose.reference.yml).

## Development

Use Node 22.16+ and Yarn 4.13.0 (the root package-manager pin), Bash, and Docker
for container-dependent work. Use a separate development checkout with safe
local settings and available dependency registries. Follow existing repository
guidance; never commit credentials or copy a tracked development env file into a
real deployment.

The root `yarn dev` and `yarn dev:down` wrappers currently invoke `sh -c`, but
[dev-env.sh](scripts/dev-env.sh) contains Bash-only `source` and `BASH_SOURCE`
usage. Those wrappers can fail on systems where `sh` is a POSIX shell such as
Dash, even when launched from a Bash terminal. Use the following explicit steps
in **Bash**, after reviewing the local development environment:

```bash
yarn install --immutable
source scripts/dev-env.sh
yarn build:common-utils
yarn dotenvx run --convention=nextjs -- docker compose \
  -p "$HDX_DEV_PROJECT" -f docker-compose.dev.yml up -d --build
yarn app:dev
```

To stop, first interrupt `yarn app:dev`, then use another **Bash** terminal at
the same development checkout root:

```bash
source scripts/dev-env.sh
yarn dotenvx run --convention=nextjs -- docker compose \
  -p "$HDX_DEV_PROJECT" -f docker-compose.dev.yml down
bash scripts/dev-kill-ports.sh
```

If you set a custom `HDX_DEV_SLOT`, retain it in both terminals. These commands
follow the root [script bodies](package.json) with an explicit Bash environment;
they were source-checked, not executed as part of this documentation change. The
helper allocates ports by worktree slot. The local development portal uses
port 9900. Development state is separate from the reference evaluation and uses
`.volumes` bind mounts. Do not delete that directory as a troubleshooting
shortcut; it contains database state. Use
[getting started](docs/getting-started.md) for a container-product evaluation.

## Checks

Select checks appropriate to the change. Review exact scripts and prerequisites
before running them; integration and browser suites create Docker resources and
need an isolated slot. The Makefile includes a root `.env`, so resolve a safe
local development configuration before invoking it.

| Change                            | Existing check entry point                                                                             |
| --------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Unit behavior in common utilities | From `packages/common-utils`, `yarn dev:unit`                                                          |
| API integration behavior          | `make dev-int-build`, then `make dev-int FILE=checkAlerts` (choose the relevant file)                  |
| Browser behavior                  | `make dev-e2e FILE=search` (choose the relevant spec)                                                  |
| Documentation                     | Verify relative links/anchors, command contracts, YAML, and absence of sensitive or unsupported claims |

The [Makefile](Makefile), [API scripts](packages/api/package.json), and
[app browser-test guide](packages/app/tests/e2e/README.md) describe the source
entry points. The commit hook runs
[source-commit-check.mjs](scripts/ci/source-commit-check.mjs) against staged
files. Stage an explicit file list and allow the normal hook to run; do not
bypass it. A successful docs check is not a runtime certification.

## Mutation tests

The common-utils workspace includes Stryker for investigating missing
assertions. From `packages/common-utils`, use
`yarn dev:mutation --mutate src/filters.ts` for a focused run after checking its
package scripts. This is a developer tool, not a repository-wide coverage or
release-readiness claim.

## Review and licensing

Use owned or appropriately licensed assets, and review any screenshot for
credentials, private hostnames and telemetry before publishing it. Prefer
synthetic fixtures. Contributions are accepted under the project's
[AGPL-3.0-only license](LICENSE). Preserve upstream attribution: keep the
[HyperDX MIT notice](licenses/HyperDX-MIT.txt) and the Apache-2.0 headers on
OpenTelemetry-derived files, and mark any such file you change. Keep
source/package names that form existing contracts unless a separate code change
explicitly updates them.
