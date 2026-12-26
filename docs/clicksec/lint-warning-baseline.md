# Inherited ESLint warning baseline

This document records the per-package ESLint `--max-warnings` ceilings inherited
from upstream HyperDX. The recorded counts are not ClickSec-authored lint
warnings; they are the ceilings already in force at the named commit. A ceiling
may only be lowered. Lowering a ceiling requires regenerating the committed
baseline so the gate and this document stay aligned.

The machine-readable source of truth is
`docs/clicksec/lint-warning-baseline.json`. The enforcing gate is
`scripts/ci/lint-warning-ratchet.mjs`.

## Capture point

- Commit: `1ff27dffdfbe9f2569cae40c1837b879423c7af9`
- Date: `2026-08-13`

September 12, 2026: corrected the API row to match the already enforced JSON
ceiling of 356; no ceiling was increased.

September 13, 2026: lowered the API ceiling to 355 after the OpenTelemetry v2
upgrade removed an obsolete unsafe type assertion.

## Per-package ceilings

| Package | Ceiling |
|---------|--------:|
| `api` | 355 |
| `app` | 663 |
| `cli` | 9 |
| `common-utils` | 92 |
| `hdx-eval` | 3 |

`packages/otel-collector` has no entry because it is a Go package with no
ESLint `lint` script. That absence is correct, not an enforcement gap.

## Commands

Read the live ceilings against the committed baseline:

```bash
yarn lint-warnings
```

Rewrite the committed baseline after a ceiling is lowered:

```bash
yarn lint-warnings:update
```
