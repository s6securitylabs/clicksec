import { compileSplPreview } from '@hyperdx/common-utils/dist/splPreview';

import { NOW } from '@/config';

export const range: [Date, Date] = [
  new Date('2026-10-19T00:00:00.000Z'),
  new Date('2026-10-19T01:00:00.000Z'),
];
export const query = 'index=authentication | stats count';
const translation = compileSplPreview(
  { query, from: range[0].toISOString(), to: range[1].toISOString() },
  {
    sourceId: 'source-a',
    revision: 1,
    boundTo: {
      connection: 'connection-a',
      databaseName: 'my',
      tableName: 'auth',
      timestampValueExpression: 'Time',
    },
    mappings: {
      version: 1,
      index: 'authentication',
      source: 'Origin',
      sourcetype: 'Format',
      _time: 'Time',
      _raw: {
        column: 'Original',
        retention: 'verbatim',
        evidence: 'Fixture declaration',
      },
    },
    columns: [
      { name: 'Time', type: "DateTime64(3, 'UTC')" },
      { name: 'Origin', type: 'String' },
      { name: 'Format', type: 'String' },
      { name: 'Original', type: 'String' },
    ],
  },
);
export const compiled = {
  ...translation,
  provenance: {
    version: 1,
    language: 'spl',
    originalQuery: query,
    compilerVersion: translation.compilerVersion,
    serializerVersion: translation.serializerVersion,
    sourceId: 'source-a',
    connectionId: 'connection-a',
    dataset: translation.dataset,
    mappingVersion: 1,
    mappingRevision: 1,
    mapping: translation.mapping,
    binding: translation.binding,
    schemaHash: 'a'.repeat(64),
    sqlHash: 'b'.repeat(64),
    connectionHash: 'c'.repeat(64),
    time: translation.time,
    rowLimit: translation.rowLimit,
    rowSemantics: translation.rowSemantics,
  },
  inspection: { expiresAt: NOW + 600000, token: 'd'.repeat(64) },
};
