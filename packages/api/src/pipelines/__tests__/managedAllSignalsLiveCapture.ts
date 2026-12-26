import { z } from 'zod';

import type { Capture } from '@/pipelines/testSupport/managedOtlpIngressFixture';

export const signals = ['logs', 'metrics', 'traces'] as const;

const attribute = z.object({
  key: z.string(),
  value: z.object({ stringValue: z.string() }).passthrough(),
});
const attributes = z.array(attribute);
const envelope = {
  logs: z.object({
    resourceLogs: z.array(
      z.object({
        scopeLogs: z.array(
          z.object({
            logRecords: z.array(
              z.object({
                body: z.object({ stringValue: z.string() }),
                attributes,
              }),
            ),
          }),
        ),
      }),
    ),
  }),
  metrics: z.object({
    resourceMetrics: z.array(
      z.object({
        scopeMetrics: z.array(
          z.object({
            metrics: z.array(
              z.object({
                name: z.string(),
                gauge: z.object({
                  dataPoints: z.array(z.object({ attributes })),
                }),
              }),
            ),
          }),
        ),
      }),
    ),
  }),
  traces: z.object({
    resourceSpans: z.array(
      z.object({
        scopeSpans: z.array(
          z.object({
            spans: z.array(z.object({ name: z.string(), attributes })),
          }),
        ),
      }),
    ),
  }),
};

export const extracted = (
  captures: Capture[],
  signal: (typeof signals)[number],
) => {
  const payloads = captures
    .filter(capture => capture.path === `/managed/v1/${signal}`)
    .map(capture => capture.payload);
  if (signal === 'logs')
    return payloads.flatMap(payload =>
      envelope.logs
        .parse(payload)
        .resourceLogs.flatMap(resource =>
          resource.scopeLogs.flatMap(scope => scope.logRecords),
        )
        .map(record => ({
          marker: record.body.stringValue,
          attrs: record.attributes,
        })),
    );
  if (signal === 'metrics')
    return payloads.flatMap(payload =>
      envelope.metrics
        .parse(payload)
        .resourceMetrics.flatMap(resource =>
          resource.scopeMetrics.flatMap(scope => scope.metrics),
        )
        .flatMap(metric =>
          metric.gauge.dataPoints.map(point => ({
            marker: metric.name,
            attrs: point.attributes,
          })),
        ),
    );
  return payloads.flatMap(payload =>
    envelope.traces
      .parse(payload)
      .resourceSpans.flatMap(resource =>
        resource.scopeSpans.flatMap(scope => scope.spans),
      )
      .map(span => ({ marker: span.name, attrs: span.attributes })),
  );
};
