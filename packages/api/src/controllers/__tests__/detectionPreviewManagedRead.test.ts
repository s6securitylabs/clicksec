jest.retryTimes(0);

const mockQuery = jest.fn();
const mockClient = jest.fn(() => ({ query: mockQuery }));
const mockResolutionAdd = jest.fn();
const mockSavedSearchFind = jest.fn();
const mockSourceFind = jest.fn();

jest.mock('@hyperdx/common-utils/dist/clickhouse/node', () => ({
  ClickhouseClient: mockClient,
}));
jest.mock('@hyperdx/common-utils/dist/core/metadata', () => ({
  getMetadata: jest.fn(() => ({})),
}));
jest.mock('@hyperdx/common-utils/dist/core/renderChartConfig', () => ({
  renderChartConfig: jest.fn(),
}));
jest.mock('@/controllers/connection', () => ({ getConnectionById: jest.fn() }));
jest.mock('@/storage/dashboards', () => ({
  getSavedSearch: mockSavedSearchFind,
}));
jest.mock('@/storage/sources', () => ({ getSource: mockSourceFind }));
jest.mock('@/services/clicksecManagedReadBinding', () => ({
  getClicksecManagedReadBinding: jest.fn(),
  ManagedReadBindingError: class ManagedReadBindingError extends Error {},
}));
jest.mock('@/utils/instrumentation', () => ({
  getCounter: () => ({ add: mockResolutionAdd }),
  getHistogram: () => ({ record: jest.fn() }),
  setBusinessContext: jest.fn(),
}));
jest.mock('@/utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn() },
}));

import { renderChartConfig } from '@hyperdx/common-utils/dist/core/renderChartConfig';
import {
  AlertThresholdType,
  SourceKind,
} from '@hyperdx/common-utils/dist/types';
import mongoose from 'mongoose';

import { getConnectionById } from '@/controllers/connection';
import {
  LivePreviewUnavailableError,
  previewDetectionLive,
} from '@/controllers/detectionPreviewLive';
import {
  getClicksecManagedReadBinding,
  ManagedReadBindingError,
} from '@/services/clicksecManagedReadBinding';

const team = '507f1f77bcf86cd799439011';
const connectionId = '507f1f77bcf86cd799439012';
const sourceId = '507f1f77bcf86cd799439013';
const savedSearchId = '507f1f77bcf86cd799439014';
const binding = {
  teamId: team,
  connectionId,
  database: 'clicksec_team_a',
  host: 'http://127.0.0.1:8123',
  username: 'reader_a',
  password: 'server-secret',
};
const connection = {
  _id: new mongoose.Types.ObjectId(connectionId),
  id: connectionId,
  name: 'Client editable',
  team,
  host: 'http://127.0.0.1:1',
  username: 'default',
  password: 'client-secret',
};
const source = {
  _id: sourceId,
  team,
  connection: connectionId,
  kind: SourceKind.Log,
  from: { databaseName: binding.database, tableName: 'mcp_logs' },
  timestampValueExpression: 'Timestamp',
};
const input = {
  team,
  savedSearchId,
  detection: {
    threshold: 1,
    thresholdType: AlertThresholdType.ABOVE,
    interval: '1m' as const,
  },
  from: new Date('2026-09-30T08:00:00Z'),
  to: new Date('2026-09-30T09:00:00Z'),
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(binding);
  jest.mocked(getConnectionById).mockResolvedValue(connection);
  mockSavedSearchFind.mockResolvedValue({
    source: sourceId,
    where: '',
    whereLanguage: 'sql',
  });
  mockSourceFind.mockResolvedValue(source);
  jest
    .mocked(renderChartConfig)
    .mockResolvedValue({ sql: 'SELECT count()', params: {} });
  mockQuery.mockResolvedValue({
    json: async () => ({
      data: [{ __hdx_time_bucket: '2026-09-30T08:30:00Z', __hdx_value: 1 }],
    }),
  });
});

it('binds a team-scoped preview to one server reader snapshot', async () => {
  const result = await previewDetectionLive(input);
  expect(result.wouldFireCount).toBe(1);
  expect(mockSavedSearchFind).toHaveBeenCalledWith(team, savedSearchId);
  expect(mockSourceFind).toHaveBeenCalledWith(team, sourceId);
  expect(getClicksecManagedReadBinding).toHaveBeenCalledTimes(1);
  expect(getClicksecManagedReadBinding).toHaveBeenCalledWith(team);
  expect(getConnectionById).toHaveBeenCalledWith(team, connectionId, false);
  expect(mockClient).toHaveBeenCalledWith({
    host: binding.host,
    database: binding.database,
    username: binding.username,
    password: binding.password,
  });
  expect(mockResolutionAdd).toHaveBeenCalledWith(1, {
    outcome: 'query_succeeded',
  });
});

it.each([
  ['unbound Connection', { ...source, connection: '507f1f77bcf86cd799439099' }],
  [
    'foreign database',
    { ...source, from: { ...source.from, databaseName: 'foreign' } },
  ],
])('quarantines %s before credential access', async (_label, unverified) => {
  mockSourceFind.mockResolvedValue(unverified);
  await expect(previewDetectionLive(input)).rejects.toThrow(
    'Source is outside the managed ClickSec read',
  );
  expect(getConnectionById).not.toHaveBeenCalled();
  expect(mockClient).not.toHaveBeenCalled();
  expect(renderChartConfig).not.toHaveBeenCalled();
  expect(mockResolutionAdd).toHaveBeenCalledWith(1, {
    outcome: 'source_quarantined',
  });
});

it('fails closed when the private binding is unavailable, and recovers on the next request', async () => {
  jest
    .mocked(getClicksecManagedReadBinding)
    .mockRejectedValueOnce(new ManagedReadBindingError());
  await expect(previewDetectionLive(input)).rejects.toThrow(
    'Managed ClickSec detection preview unavailable',
  );
  expect(getConnectionById).not.toHaveBeenCalled();
  expect(mockClient).not.toHaveBeenCalled();
  expect(mockResolutionAdd).toHaveBeenCalledWith(1, {
    outcome: 'binding_unavailable',
  });
  expect((await previewDetectionLive(input)).wouldFireCount).toBe(1);
});

it('does not bypass a missing team-owned bound Connection', async () => {
  jest.mocked(getConnectionById).mockResolvedValue(null);
  await expect(previewDetectionLive(input)).rejects.toThrow(
    'Unknown connection',
  );
  expect(mockClient).not.toHaveBeenCalled();
  expect(mockResolutionAdd).toHaveBeenCalledWith(1, {
    outcome: 'connection_unavailable',
  });
});

it('reports storage failure instead of empty windows, then recovers', async () => {
  mockQuery.mockRejectedValueOnce(new Error('storage denied'));
  await expect(previewDetectionLive(input)).rejects.toThrow(
    'Preview query failed; no result can be reported',
  );
  expect(mockResolutionAdd).toHaveBeenCalledWith(1, {
    outcome: 'query_failed',
  });
  expect(mockResolutionAdd).not.toHaveBeenCalledWith(1, {
    outcome: 'query_succeeded',
  });
  expect((await previewDetectionLive(input)).wouldFireCount).toBe(1);
});

it('retains generic credential behavior when managed mode is unset', async () => {
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(undefined);
  await previewDetectionLive(input);
  expect(getConnectionById).toHaveBeenCalledWith(team, connectionId, true);
  expect(mockClient).toHaveBeenCalledWith({
    host: connection.host,
    username: connection.username,
    password: connection.password,
  });
});

it('reports unusable server observations as unavailable rather than invalid operator bounds', async () => {
  mockQuery.mockResolvedValue({
    json: async () => ({
      data: [{ __hdx_time_bucket: '2026-09-30T08:30:00Z', __hdx_value: null }],
    }),
  });
  await expect(previewDetectionLive(input)).rejects.toBeInstanceOf(
    LivePreviewUnavailableError,
  );
  expect(mockResolutionAdd).toHaveBeenCalledWith(1, {
    outcome: 'query_failed',
  });
});

it.each([{}, { data: null }])(
  'refuses a missing result data array (%j)',
  async response => {
    mockQuery.mockResolvedValue({ json: async () => response });
    await expect(previewDetectionLive(input)).rejects.toBeInstanceOf(
      LivePreviewUnavailableError,
    );
    expect(mockResolutionAdd).toHaveBeenCalledWith(1, {
      outcome: 'query_failed',
    });
    expect(mockResolutionAdd).not.toHaveBeenCalledWith(1, {
      outcome: 'query_succeeded',
    });
  },
);

it.each([
  {},
  { where: '1', whereLanguage: 'sql' as const },
  {
    query: {
      sourceId,
      where: '1',
      whereLanguage: 'sql' as const,
      select: '',
      filters: [],
    },
  },
])(
  'refuses saved SPL before native rendering even with overrides %j',
  async override => {
    mockSavedSearchFind.mockResolvedValue({
      source: sourceId,
      where: '0',
      whereLanguage: 'sql',
      spl: { language: 'spl', originalQuery: 'index=security | stats count' },
    });
    await expect(
      previewDetectionLive({ ...input, ...override }),
    ).rejects.toThrow('SPL detection preview is unavailable');
    expect(mockSourceFind).not.toHaveBeenCalled();
    expect(getConnectionById).not.toHaveBeenCalled();
    expect(renderChartConfig).not.toHaveBeenCalled();
    expect(mockClient).not.toHaveBeenCalled();
    expect(mockQuery).not.toHaveBeenCalled();
  },
);
