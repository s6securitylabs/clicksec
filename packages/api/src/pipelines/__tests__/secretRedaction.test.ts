import { readFileSync } from 'node:fs';
import path from 'node:path';

import {
  compileCollectorConfig,
  type CompilerMode,
} from '@/pipelines/compiler';
import {
  STANDALONE_FILENAMES,
  type StandaloneFilename,
} from '@/pipelines/renderStandalone';
import { parsePipelineDefinition } from '@/pipelines/schema';

const TEAM_API_KEY = 'CANARY_SECRET_TEAM_API_KEY_a9x';
const FOREIGN_API_KEY = 'CANARY_SECRET_FOREIGN_API_KEY_b7y';
const PASSWORD_VALUE = 'CANARY_SECRET_PASSWORD_VALUE_c8z';
const FOREIGN_PASSWORD_VALUE = 'CANARY_SECRET_FOREIGN_PASSWORD_d6w';
const PASSWORD_ENV_NAME = 'PIPELINE_CANARY_PASSWORD_A';

const forbiddenValues = [
  FOREIGN_API_KEY,
  PASSWORD_VALUE,
  FOREIGN_PASSWORD_VALUE,
];

const findMarkers = (text: string, markers: readonly string[]) =>
  markers.filter(marker => text.includes(marker));

const expectScanClean = (text: string, markers: readonly string[]) => {
  const positiveControl = markers.join('|');
  expect(findMarkers(positiveControl, markers)).toEqual(markers);
  expect(findMarkers(text, markers)).toEqual([]);
};

const definition = parsePipelineDefinition(
  {
    schemaVersion: 1,
    version: 1,
    name: 'Secret redaction matrix',
    enabled: true,
    target: { role: 'gateway' },
    sources: [
      {
        name: 'kafka-in',
        kind: 'kafka',
        brokers: ['broker.internal:9092'],
        topic: 'security-events',
        sasl: {
          mechanism: 'scram_sha_256',
          username: 'collector',
          password: {
            secretRef: { kind: 'env', name: PASSWORD_ENV_NAME },
          },
        },
      },
    ],
    processors: [{ preset: 'batch-memory' }],
    routes: [{ from: 'kafka-in', to: 'gateway' }],
    destinations: [{ name: 'gateway', kind: 'gateway-forward' }],
  },
  'secret-matrix',
);

const compile = (mode: CompilerMode) =>
  compileCollectorConfig({
    team: {
      id: '507f1f77bcf86cd799439011',
      apiKey: TEAM_API_KEY,
      collectorAuthenticationEnforced: true,
    },
    flags: {
      isAllInOneImage: false,
      isLocalAppMode: false,
      isDev: false,
      ingestionApiKey: '',
      isPromqlEnabled: false,
      enableDatadogReceiver: false,
      targetRole: 'gateway',
    },
    pipelines: [{ id: 'secret-matrix', definition }],
    mode,
  });

const stringifyThrown = (operation: () => unknown): string => {
  try {
    operation();
  } catch (error) {
    if (error instanceof Error) {
      const issuePaths =
        'issuePaths' in error && Array.isArray(error.issuePaths)
          ? error.issuePaths
          : [];
      return JSON.stringify({
        name: error.name,
        message: error.message,
        stack: error.stack,
        issuePaths,
      });
    }
    return JSON.stringify(error);
  }
  throw new Error('Expected operation to throw');
};

const nonEnvPasswordValues = (source: string): string[] =>
  source.split('\n').flatMap(line => {
    const match = /^\s*password:\s*(.+?)\s*$/.exec(line);
    if (match == null) return [];
    const value = match[1].replace(/^['"]|['"]$/g, '');
    return value.startsWith('${env:') ? [] : [value];
  });

const standaloneDirectory = path.resolve(
  __dirname,
  '../../../../../docker/otel-collector',
);

const readStandalone = (filename: StandaloneFilename) =>
  // Filenames are constrained to the four-value generated-artifact union.
  readFileSync(path.resolve(standaloneDirectory, filename), 'utf8');

describe('pipeline secret redaction reader matrix', () => {
  it('redacts display renders while preserving env references', () => {
    const display = compile('display');
    const serialized = JSON.stringify(display);

    expect(display.serializedConfig).toContain('<redacted:team-api-key>');
    expect(display.serializedConfig).toContain(`\${env:${PASSWORD_ENV_NAME}}`);
    expect(display.serializedConfig).not.toContain(TEAM_API_KEY);
    expectScanClean(serialized, [TEAM_API_KEY, ...forbiddenValues]);
  });

  it('inlines only the owning team key in delivery renders', () => {
    const delivery = compile('delivery');
    const serialized = JSON.stringify(delivery);

    expect(delivery.serializedConfig).toContain(TEAM_API_KEY);
    expect(delivery.serializedConfig).toContain(`\${env:${PASSWORD_ENV_NAME}}`);
    expectScanClean(serialized, forbiddenValues);
  });

  it('keeps compiler and schema errors free of hostile adjacent values', () => {
    const kafkaSource = definition.sources[0];
    if (kafkaSource.kind !== 'kafka') {
      throw new Error('Expected the secret matrix to use a Kafka source');
    }
    const hostilePassword = {
      secretRef: { kind: 'env', name: PASSWORD_ENV_NAME },
      value: PASSWORD_VALUE,
    };
    const hostileDefinition = {
      ...definition,
      sources: [
        {
          ...kafkaSource,
          sasl: {
            ...kafkaSource.sasl,
            password: hostilePassword,
          },
        },
      ],
    };
    const failures = [
      () => parsePipelineDefinition(hostileDefinition),
      () =>
        parsePipelineDefinition({
          ...hostileDefinition,
          schemaVersion: 2,
          marker: FOREIGN_PASSWORD_VALUE,
        }),
      () =>
        compileCollectorConfig({
          team: null,
          flags: {
            isAllInOneImage: false,
            isLocalAppMode: false,
            isDev: false,
            ingestionApiKey: '',
            isPromqlEnabled: false,
            enableDatadogReceiver: false,
            targetRole: 'gateway',
          },
          pipelines: [{ id: `invalid-${FOREIGN_API_KEY}`, definition }],
          mode: 'display',
        }),
    ];

    for (const failure of failures) {
      expectScanClean(stringifyThrown(failure), [
        TEAM_API_KEY,
        ...forbiddenValues,
      ]);
    }
  });

  it('keeps all generated standalone artifacts env-reference-only', () => {
    expect(STANDALONE_FILENAMES).toHaveLength(4);
    expect(nonEnvPasswordValues(`password: ${PASSWORD_VALUE}`)).toEqual([
      PASSWORD_VALUE,
    ]);

    for (const filename of STANDALONE_FILENAMES) {
      const source = readStandalone(filename);
      expectScanClean(source, [
        TEAM_API_KEY,
        PASSWORD_VALUE,
        FOREIGN_API_KEY,
        FOREIGN_PASSWORD_VALUE,
      ]);
      expect(nonEnvPasswordValues(source)).toEqual([]);
    }
  });
});
