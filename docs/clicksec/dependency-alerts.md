# Critical and high dependency alerts

Checked on 26 December 2026 against `yarn.lock`, every `go.mod` and the app and
collector images, using a downloaded copy of the public data at osv.dev. This
page says what each critical or high alert means for the running product, and
why any that are left are still open.

## Fixed

| Package                 | From           | To             | In the running product?       | Could anyone reach the weak code?                                                                                        |
| ----------------------- | -------------- | -------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| zod                     | 3.25.76        | 4.6.7, patched | Yes, API and web app          | Yes. See below                                                                                                           |
| axios                   | 1.20.0         | 1.22.0         | Yes, through `@slack/webhook` | No. It needs a second flaw that changes `Object.prototype`, and the fetch adapter, which Node.js does not use by default |
| es-toolkit              | 1.45.1, 1.49.0 | 1.53.2         | Chart library in the web app  | No. The flaw is in `template`, which our code does not call                                                              |
| brace-expansion         | 5.0.9          | 5.0.11         | No, nx only                   | No                                                                                                                       |
| parse5                  | 7.3.0          | 8.1.1          | No, jsdom in unit tests only  | No                                                                                                                       |
| tmp                     | 0.0.33         | 0.2.7          | No, changesets only           | No                                                                                                                       |
| uuid                    | 8.3.2          | 11.1.1         | Yes, API                      | No. The flaw needs a buffer that the caller passes in, and our code passes none                                          |
| fflate                  | 0.4.8, 0.7.4   | 0.4.9, 0.7.5   | Session recorder in browsers  | No. The flaw is in reading zip files; the recorder only packs its own data                                               |
| MongoDB server image    | 8.0.30         | 8.0.40         | Reference install             | Only a member of the replica set (CVE-2026-118383). Only the app can reach the database                                  |
| busybox, musl in Alpine | r31, r2        | r35, r3        | App image                     | No case known to us; the image now takes the repaired packages                                                           |
| webpack-dev-middleware  | 6.1.3          | 7.4.6          | No, Storybook only            | No                                                                                                                       |

## zod: why we carry a patch

The advisory (GHSA-mrhx-c7xc-m3w5) names the version 4 code: checking a large
value with many mistakes keeps every error in memory. Version 3 has the same
problem, and so does the `zod/v3` entry of 4.6.7. The fix in 4.6.7 helps only
arrays that have a `.max()` and use the version 4 API.

Alert scanners look only at the version number. They show this alert as cleared
because we install 4.6.7, but what protects our schemas is
`.yarn/patches/zod-npm-4.6.7.patch`:

- `import 'zod'` gives the version 3 API, so no schema had to change.
- One parse keeps at most 1,000 errors, counting those nested inside union
  errors. A value that fails after that is still refused; only its error is left
  out.

`packages/common-utils/src/__tests__/zodIssueLimit.test.ts` fails if an update
drops the patch. Our own packages and the MCP SDK use the patched copy. The SDK
has to, because it checks our schemas with `instanceof`. Development tools that
need version 4 get the published 4.6.7.

The patch can go when our schemas use the version 4 API and either zod itself
limits the errors of every parse, or every array and record that comes from
outside has a maximum.

## Large JSON requests

The API accepts a JSON body of up to 32 MB with at most 250,000 values. It
counts the values before parsing the body and answers 413 when there are more
(`packages/api/src/middleware/jsonValueLimit.ts`). For comparison, a made-up
dashboard with 500 tiles of 20 series each holds about 160,000 values.

Callers without a valid session or access key may send at most 4 KB, which is
enough to sign in, register or join a team. A request over 100 KB must state its
length (`Content-Length`) and not be compressed; otherwise the API answers 413.
Smaller requests work either way. The command line tool does not state a length,
so its ClickHouse queries can be at most 100 KB. URL-encoded forms can be at
most 100 KB for every caller; larger ones get 413. Multipart forms sent to the
ClickHouse proxy must always state their length and not be compressed, or the
answer is 411.

All large requests together may hold 48 MB at one time. Above that the API
answers 503 with a `Retry-After` header, and the client should try again after
that many seconds (`packages/api/src/middleware/bodyLimits.ts`).

Keep `HDX_NODE_ADVANCED_NETWORK_CAPTURE` off outside development. It keeps a
full copy of every request in memory and in the trace, before any of these
limits apply.

## Still open

### mongodb 4.17.2 and 6.22.0 (critical, CVE-2026-126837, GHSA-qmhq-mh7j-xr7c)

Fixed only in 7.8.0, which our mongoose cannot use. These alerts stay open until
PostgreSQL replaces this driver in #29, which is part of 0.6.

The weak code runs only for `mongodb+srv://` addresses, and the attacker must
control the DNS answers. The address comes only from the `MONGO_URI` setting,
never from a request, and ClickSec does not start when it has that form. A test
in `packages/api/src/__tests__/config.test.ts` checks this. Use the `mongodb://`
form with the names of the servers.

### MongoDB server 5.0.32 (critical, CVE-2026-118383)

`docker-compose.yml` still uses this version. The fault needs a member of a
replica set, and this install has none. Three smaller faults are open as well.
The repairs are in 5.0.33 to 5.0.35, and Docker Hub has no image of the last
two. MongoDB has a network of its own that only the app joins, and no port
outside. A newer major version needs the steps in `mongodb-major-upgrade.md`.

### domutils 2.8.0 (high, GHSA-42h4-gpjh-8xhf and GHSA-67qx-9g9r-35qr)

Fixed only in 4.1.0, which the packages around it cannot load. It comes from
`renderkid`, which formats error text for the page template plugin that
Storybook uses. It is not in the app image and never reads outside input.

### Go modules (no severity stated)

We looked for each weak package in the programs that we ship, and none is there.

| Module                         | Where                  | Why it stays                                                                   |
| ------------------------------ | ---------------------- | ------------------------------------------------------------------------------ |
| go.opentelemetry.io/otel 1.41  | migration tool         | `baggage` is not in the program. The repair needs Go 1.26                      |
| golang.org/x/sys 0.40          | migration tool         | Only the Windows part is weak                                                  |
| github.com/aws/aws-sdk-go 1.55 | collector              | `s3crypto` is not in the program, and there is no repair                       |
| filippo.io/age 1.3.2           | app image, for backups | Repaired in 1.2.1. We build it ourselves, so scanners see no version and guess |
| golang.org/x/crypto 0.56       | the same age program   | `openpgp` is not in the program                                                |
