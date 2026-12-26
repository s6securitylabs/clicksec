import type { PipelineProcessor } from '@hyperdx/common-utils/dist/clicksec/pipelineProcessors';

import { compileCollectorConfig } from '@/pipelines/compiler';
import { parsePipelineDefinition } from '@/pipelines/schema';

export const compileRoutingFixture = (
  role: 'gateway' | 'edge',
  split = false,
  stop = false,
  parser?: string | ReadonlyArray<PipelineProcessor>,
  routeLiteral?: string,
) =>
  compileCollectorConfig({
    team: {
      id: '507f1f77bcf86cd799439011',
      apiKey: 'routing-fixture-key',
      collectorAuthenticationEnforced: true,
    },
    flags: {
      isAllInOneImage: false,
      isLocalAppMode: false,
      isDev: false,
      ingestionApiKey: '',
      isPromqlEnabled: false,
      enableDatadogReceiver: false,
      targetRole: role,
    },
    pipelines: [
      {
        id: 'routing-live',
        definition: parsePipelineDefinition({
          schemaVersion: 1,
          version: 1,
          name: 'Runtime routes',
          enabled: true,
          target: { role },
          sources: split
            ? ['a', 'b'].map((name, index) => ({
                name,
                kind: 'syslog',
                format: 'rfc5424',
                protocol: 'tcp',
                listenPort: 15514 + index,
              }))
            : [{ name: 'in', kind: 'otlp' }],
          processors:
            typeof parser === 'string' ? [{ preset: parser }] : (parser ?? []),
          destinations: ['a', 'b'].map((name, index) => ({
            destinationId: `60000000-0000-4000-8000-00000000000${index + 1}`,
            name,
            kind: 'otlp-http',
            endpoint: 'managed-gateway',
            enabled: true,
            signals: ['logs'],
          })),
          routes: split
            ? [
                { from: 'a', to: 'a' },
                { from: 'b', to: 'b' },
              ]
            : [
                {
                  from: 'in',
                  to: 'a',
                  when: {
                    scope: 'record',
                    attribute: routeLiteral ?? 'route',
                    values: routeLiteral ? [routeLiteral] : ['both', 'a'],
                  },
                  continueMatching: !stop,
                },
                {
                  from: 'in',
                  to: 'a',
                  when: {
                    scope: 'record',
                    attribute: 'route',
                    values: ['both'],
                  },
                },
                {
                  from: 'in',
                  to: 'b',
                  when: {
                    scope: 'record',
                    attribute: 'route',
                    values: ['both', 'b'],
                  },
                },
              ],
        }),
      },
    ],
    mode: 'delivery',
  });
