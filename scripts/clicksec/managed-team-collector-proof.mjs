import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { port, waitFor, stop } from './managed-team-proof-runtime.mjs';

export async function collectorWriterProof({
  generation,
  first,
  getClicksecManagedWriterBinding,
  compileCollectorConfig,
  attachManagedConfigContract,
  team,
  root,
  productSearch,
  flags,
  directory,
  collector,
  start,
  registry,
  createNativeClient,
  clients,
}) {
  const writer = await getClicksecManagedWriterBinding(first.teamId);
  const { config } = compileCollectorConfig({
    team,
    flags: { ...flags, targetRole: 'gateway' },
    writer,
    pipelines: [],
    mode: 'delivery',
  });
  const ingest = await port();
  // Rebind only this disposable fixture's listeners and operational limits.
  // Production pipeline topology, auth, normalization and identity remain exact.
  config.receivers['otlp/hyperdx'].protocols.http.endpoint =
    `127.0.0.1:${ingest}`;
  config.receivers['otlp/hyperdx'].protocols.grpc.endpoint =
    `127.0.0.1:${await port()}`;
  config.receivers.fluentforward.endpoint = `127.0.0.1:${await port()}`;
  config.receivers.prometheus.config.scrape_configs = [
    { job_name: 'disposable-no-targets', static_configs: [] },
  ];
  config.processors.batch = { timeout: '100ms' };
  config.service.telemetry = {
    metrics: { level: 'none', readers: [] },
    logs: { level: 'info' },
  };
  for (const exporter of Object.values(config.exporters))
    if (exporter?.endpoint)
      Object.assign(exporter, {
        timeout: '3s',
        async_insert: false,
        retry_on_failure: { enabled: false },
        sending_queue: { enabled: false },
      });
  for (const [id, extension] of Object.entries(config.extensions))
    if (id.startsWith('file_storage/'))
      extension.directory = join(
        directory,
        `generation-${generation}-${id.replace(/[^a-z0-9-]/gi, '_')}`,
      );
  attachManagedConfigContract(config, {
    exporterIds: ['clickhouse', 'clickhouse/rrweb'],
    pipelineIds: [
      'traces',
      'metrics',
      'logs/in',
      'logs/out-default',
      'logs/out-rrweb',
    ],
    reservedExporterTypes: ['clickhouse'],
    forbiddenPipelineIds: ['metrics/promql'],
    forbiddenExporterTypes: ['prometheusremotewrite'],
  });
  const path = join(directory, `collector-generation-${generation}.json`);
  await writeFile(path, JSON.stringify(config), { mode: 0o600 });
  const runtime = start(collector, [
    `--config=file:${join(root, 'docker/otel-collector/config.yaml')}`,
    `--config=file:${path}`,
  ]);
  await waitFor(
    async () =>
      !runtime.child.exitCode &&
      runtime.output().includes('Everything is ready'),
    'Managed baseline Collector failed to start',
  );
  const time = String(BigInt(Date.now()) * 1_000_000n);
  const attrs = [
    { key: 'generation', value: { intValue: String(generation) } },
    { key: 'clicksec.team_id', value: { stringValue: 'forged-team' } },
    { key: 'clicksec.pipeline_id', value: { stringValue: 'forged-pipeline' } },
    { key: 'clicksec.event_id', value: { stringValue: 'forged-event' } },
    {
      key: 'clicksec.event_id_version',
      value: { stringValue: 'forged-version' },
    },
    {
      key: 'clicksec.replay_command_id',
      value: { stringValue: 'forged-replay' },
    },
  ];
  const signals = {
    logs: {
      resourceLogs: [
        {
          resource: { attributes: attrs },
          scopeLogs: [
            {
              scope: { name: 'native-scope', attributes: attrs },
              logRecords: [
                {
                  timeUnixNano: time,
                  body: { stringValue: `generation-${generation}` },
                  attributes: attrs,
                },
              ],
            },
          ],
        },
      ],
    },
    traces: {
      resourceSpans: [
        {
          resource: { attributes: attrs },
          scopeSpans: [
            {
              scope: { name: 'native-scope', attributes: attrs },
              spans: [
                {
                  traceId: '0123456789abcdef0123456789abcdef',
                  spanId: `000000000000000${generation}`,
                  name: `generation-${generation}`,
                  startTimeUnixNano: time,
                  endTimeUnixNano: String(BigInt(time) + 1_000n),
                  attributes: attrs,
                  events: [
                    {
                      timeUnixNano: time,
                      name: 'native-event',
                      attributes: [
                        { key: 'native.event', value: { stringValue: 'kept' } },
                      ],
                    },
                  ],
                  links: [
                    {
                      traceId: 'fedcba9876543210fedcba9876543210',
                      spanId: '1234567890abcdef',
                      attributes: [
                        { key: 'native.link', value: { stringValue: 'kept' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
    metrics: {
      resourceMetrics: [
        {
          scopeMetrics: [
            {
              metrics: [
                {
                  name: `generation_${generation}`,
                  gauge: {
                    dataPoints: [
                      {
                        timeUnixNano: time,
                        asDouble: generation,
                        attributes: attrs,
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
      ],
    },
  };
  for (const [signal, data] of Object.entries(signals))
    assert.equal(
      (
        await fetch(`http://127.0.0.1:${ingest}/v1/${signal}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: team.apiKey,
          },
          body: JSON.stringify(data),
        })
      ).status,
      200,
    );
  const reader = createNativeClient({
    url: first.host,
    ...(await registry()).teams.find(value => value.teamId === first.teamId)
      .active.reader,
    log: { level: 127 },
  });
  clients.push(reader);
  for (const [table, expression] of [
    ['otel_logs', 'LogAttributes'],
    ['otel_traces', 'SpanAttributes'],
    ['otel_metrics_gauge', 'Attributes'],
  ]) {
    await waitFor(
      async () =>
        Number(
          (
            await (
              await reader.query({
                query: `SELECT count() AS count FROM ${first.database}.${table} WHERE ${expression}['generation']='${generation}'`,
                format: 'JSONEachRow',
              })
            ).json()
          )[0].count,
        ) === 1,
      `Collector ${table} generation ${generation} missing`,
    );
    const [record] = await (
      await reader.query({
        query: `SELECT ${expression} AS attributes${table === 'otel_logs' ? ', Body, ResourceAttributes, ScopeName' : table === 'otel_traces' ? ', Events.Name, Links.TraceId, ResourceAttributes, ScopeName' : ''} FROM ${first.database}.${table} WHERE ${expression}['generation']='${generation}'`,
        format: 'JSONEachRow',
      })
    ).json();
    assert.equal(record.attributes['clicksec.team_id'], first.teamId);
    assert.equal(
      record.attributes['clicksec.pipeline_id'],
      `clicksec-baseline-${first.teamId}`,
    );
    assert.equal(record.attributes['clicksec.replay_command_id'], undefined);
    if (table === 'otel_metrics_gauge')
      assert.equal(record.attributes['clicksec.event_id'], undefined);
    else {
      assert.match(record.attributes['clicksec.event_id'], /^[a-f0-9]{64}$/);
      assert.equal(
        record.attributes['clicksec.event_id_version'],
        'clicksec.transport-id.v0',
      );
      assert.equal(record.ResourceAttributes['clicksec.team_id'], undefined);
      assert.equal(record.ScopeName, 'native-scope');
      if (table === 'otel_logs')
        assert.equal(record.Body, `generation-${generation}`);
      else {
        assert.deepEqual(record['Events.Name'], ['native-event']);
        assert.deepEqual(record['Links.TraceId'], [
          'fedcba9876543210fedcba9876543210',
        ]);
      }
      await productSearch(
        table === 'otel_logs' ? 'logs' : 'traces',
        generation,
      );
    }
  }
  await stop(runtime.child);
}
