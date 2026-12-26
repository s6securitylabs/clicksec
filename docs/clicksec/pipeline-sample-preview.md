# Edit a pipeline and try sample records

Pipeline preview lets you check log processing before applying a pipeline to
agents. It runs your sample records through a real OpenTelemetry Collector, the
program that processes telemetry. You can see which records remain, which are
dropped and which fields change.

Preview uses the **saved** pipeline. It replaces the configured input and output
with temporary local connections, so it does not test your source connection,
destination connection or delivery to storage. It does not apply the pipeline to
agents. Metrics and traces are not supported by this preview.

The server needs the preview service enabled. The v0.1 single-node package does
not include that service. A missing service is reported as “Preview runner is
not available”; it is not a successful preview. Use an isolated evaluation
installation and synthetic records for this walkthrough.

## Try a pipeline without processing

1. Sign in, open **Pipelines** and choose **Create pipeline**.
2. Give the pipeline a name. Leave it disabled and keep its default input, route
   and destination.
3. Remove the default processor, then choose **Save draft**.
4. Reload the page and select your pipeline. Confirm that it still has no
   processors.
5. Choose **Preview**. In **Fixture records** (the sample-record input), paste:

   ```json
   {
     "schemaVersion": 1,
     "fixtures": [
       {
         "id": "accepted",
         "body": "Synthetic sign-in accepted",
         "attributes": { "app": "login" }
       },
       {
         "id": "health",
         "body": "Synthetic health check",
         "attributes": { "app": "health" }
       }
     ]
   }
   ```

6. Choose **Run preview**. Expect two received, two kept and none dropped. Both
   message bodies should be unchanged. The result shows the Collector version
   and a fingerprint of the saved definition used for that run.

## Add processing and compare

1. Close preview. Add the **enrich/static** processor. Set **Enrichment key 1**
   to `environment` and **Enrichment value 1** to `private-evaluation`. This
   adds the same field to every record.
2. Add **filter/drop**. Keep the record attribute scope, set **Attribute key**
   to `app` and **Drop when value is 1** to `health`. This removes records whose
   `app` field is exactly `health`.
3. Save, reload and select the pipeline again. Confirm that both processors and
   their settings remain.
4. Open preview, enter the same samples and run it. Expect two received, one
   kept and one dropped. The kept record should retain its message body and gain
   `environment: private-evaluation`. The health-check record should be dropped.

If you edit a draft without saving it, preview warns that the run uses the saved
pipeline. Save first when you want to test your latest edits. A failed preview
shows a reason and a suggested next step; no partial result counts as success.

## Maintainers: repeat the browser check

These commands need a developer checkout and its Node dependencies. They are
not installation steps or a runnable test included in the standalone package.

The automated check in
[`pipeline-sample-preview.reference.spec.ts`](../../packages/app/tests/e2e/reference/pipeline-sample-preview.reference.spec.ts)
performs this journey without replacing API responses. It also checks that a
signed-out request is refused and the signed-in account cannot read or preview
another team's pipeline. It leaves its synthetic pipelines in the disposable
test installation and records JSON results and a screenshot after sign-in.

Run it against an already running, isolated server with the authenticated
preview service. Supply a newly registered test account using
`CLICKSEC_REFERENCE_EMAIL` and `CLICKSEC_REFERENCE_PASSWORD`, and the server's
browser address using `CLICKSEC_REFERENCE_BASE_URL`. The tenancy check also
needs a valid pipeline owned by a different team in that disposable database;
supply its ID using `CLICKSEC_REFERENCE_FOREIGN_PIPELINE_ID`. Confirm the
fixture's ownership before running the check, so a nonexistent ID cannot pass as
a tenancy refusal. Then run:

```sh
yarn workspace @hyperdx/app exec playwright test \
  --config tests/e2e/reference/playwright.reference.config.ts \
  pipeline-sample-preview.reference.spec.ts
```

This check proves editing and sample processing. It does not establish a
complete installation package, agent deployment, data recovery or readiness to
share a release.
