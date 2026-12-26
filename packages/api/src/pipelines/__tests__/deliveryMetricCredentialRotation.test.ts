import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import { MetricsDataType } from '@hyperdx/common-utils/dist/types';

import Connection from '@/models/connection';
import { MetricSource } from '@/models/source';
import { ClickHouseDeliveryMetricReader } from '@/pipelines/deliveryMetrics';
import {
  getClicksecManagedReadBinding,
  ManagedReadBindingError,
} from '@/services/clicksecManagedReadBinding';
import * as credentials from '@/services/connectionCredentials';

jest.mock('@hyperdx/common-utils/dist/clickhouse/node', () => ({
  createNativeClient: jest.fn(),
}));
jest.mock('@/models/connection', () => ({
  __esModule: true,
  default: { findOne: jest.fn() },
}));
jest.mock('@/models/source', () => ({
  MetricSource: { findOne: jest.fn() },
}));
jest.mock('@/utils/instrumentation', () => ({
  getCounter: jest.fn(() => ({ add: jest.fn() })),
  setBusinessContext: jest.fn(),
  withOperationMetrics: async (
    _name: string,
    operation: () => Promise<unknown>,
  ) => operation(),
  withSpan: async (
    _name: string,
    operation: (span: {
      setAttributes: ReturnType<typeof jest.fn>;
      setAttribute: ReturnType<typeof jest.fn>;
    }) => Promise<unknown>,
  ) => operation({ setAttributes: jest.fn(), setAttribute: jest.fn() }),
}));

jest.mock('@/services/clicksecManagedReadBinding', () => ({
  ...jest.requireActual('@/services/clicksecManagedReadBinding'),
  getClicksecManagedReadBinding: jest.fn(),
}));

jest.retryTimes(0);
beforeEach(() => {
  jest
    .mocked(getClicksecManagedReadBinding)
    .mockReset()
    .mockResolvedValue(undefined);
});

describe('delivery metric credential rotation', () => {
  it('uses the changed password for the same Connection ID on the next snapshot and closes both clients', async () => {
    const teamId = '507f1f77bcf86cd799439011';
    const connectionId = '507f1f77bcf86cd799439012';
    const source = {
      connection: connectionId,
      from: { databaseName: 'default' },
      metricTables: {
        [MetricsDataType.Gauge]: 'otel_metrics_gauge',
        [MetricsDataType.Sum]: 'otel_metrics_sum',
      },
    };
    const connection = {
      _id: connectionId,
      id: connectionId,
      team: teamId,
      host: 'http://clickhouse.example.test:8123',
      username: 'reader',
      password: 'first-unit-credential',
    };
    jest.spyOn(MetricSource, 'findOne').mockReturnValue({
      sort: () => ({ lean: async () => source }),
    } as unknown as ReturnType<typeof MetricSource.findOne>);
    jest.spyOn(Connection, 'findOne').mockImplementation(
      () =>
        ({
          select: async () => ({ ...connection }),
        }) as unknown as ReturnType<typeof Connection.findOne>,
    );
    const clients = Array.from({ length: 2 }, () => ({
      query: jest.fn(async () => ({ json: async () => [] })),
      close: jest.fn(async () => undefined),
    }));
    jest
      .mocked(createNativeClient)
      .mockReturnValueOnce(
        clients[0] as unknown as ReturnType<typeof createNativeClient>,
      )
      .mockReturnValueOnce(
        clients[1] as unknown as ReturnType<typeof createNativeClient>,
      );
    const input = {
      teamId,
      pipelines: [
        {
          role: 'edge' as const,
          pipelineId: 'pipeline-a',
          destinations: [
            {
              destinationId: '40000000-0000-4000-8000-000000000001',
              destinationKind: 'otlp-http' as const,
              signals: ['logs'] as const,
            },
          ],
        },
      ],
      window: {
        start: '2026-08-31T12:00:00.000Z',
        end: '2026-08-31T12:05:00.000Z',
        sampleIntervalSeconds: 15,
      },
    };
    const reader = new ClickHouseDeliveryMetricReader();
    await expect(reader.readSnapshot(input)).resolves.toEqual({
      status: 'unavailable',
      reason: 'missing',
    });
    connection.password = 'second-unit-credential';
    await expect(reader.readSnapshot(input)).resolves.toEqual({
      status: 'unavailable',
      reason: 'missing',
    });

    expect(
      jest
        .mocked(createNativeClient)
        .mock.calls.map(([options]) => options?.password),
    ).toEqual(['first-unit-credential', 'second-unit-credential']);
    expect(clients[0].query).toHaveBeenCalledTimes(1);
    expect(clients[1].query).toHaveBeenCalledTimes(1);
    expect(clients[0].close).toHaveBeenCalledTimes(1);
    expect(clients[1].close).toHaveBeenCalledTimes(1);
    expect(Connection.findOne).toHaveBeenCalledWith({
      _id: connectionId,
      team: teamId,
      isPrometheusEndpoint: { $ne: true },
    });
  });
});

describe('delivery metric credential refusal and cleanup', () => {
  const teamId = '507f1f77bcf86cd799439011';
  const connectionId = '507f1f77bcf86cd799439012';
  const input = {
    teamId,
    pipelines: [
      {
        role: 'edge' as const,
        pipelineId: 'pipeline-a',
        destinations: [
          {
            destinationId: '40000000-0000-4000-8000-000000000001',
            destinationKind: 'otlp-http' as const,
            signals: ['logs'] as const,
          },
        ],
      },
    ],
    window: {
      start: '2026-08-31T12:00:00.000Z',
      end: '2026-08-31T12:05:00.000Z',
      sampleIntervalSeconds: 15,
    },
  };

  const fixture = () => {
    const connection = {
      _id: connectionId,
      id: connectionId,
      team: teamId,
      name: 'unit metrics',
      host: 'http://clickhouse.example.test:8123',
      username: 'reader',
      password: 'legacy-unit-credential',
      credentialRevision: 1,
      passwordSecret: { secretId: 'foreign-unit-reference', version: 1 },
    };
    const source = {
      connection: connectionId,
      from: { databaseName: 'default' },
      metricTables: {
        [MetricsDataType.Gauge]: 'otel_metrics_gauge',
        [MetricsDataType.Sum]: 'otel_metrics_sum',
      },
    };
    jest.mocked(MetricSource.findOne).mockReturnValue({
      sort: () => ({ lean: async () => source }),
    } as unknown as ReturnType<typeof MetricSource.findOne>);
    const select = jest.fn(async () => ({ ...connection }));
    jest
      .mocked(Connection.findOne)
      .mockReturnValue({ select } as unknown as ReturnType<
        typeof Connection.findOne
      >);
    const client = {
      query: jest.fn(async () => ({ json: async () => [] })),
      close: jest.fn(async () => undefined),
    };
    jest
      .mocked(createNativeClient)
      .mockReturnValue(
        client as unknown as ReturnType<typeof createNativeClient>,
      );
    const resolve = jest
      .spyOn(credentials, 'resolveConnectionPassword')
      .mockResolvedValue('resolved-unit-credential');
    return { client, connection, source, resolve, select };
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(createNativeClient).mockReset();
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('uses the selected private metadata and the resolved credential rather than the legacy value', async () => {
    const f = fixture();
    await new ClickHouseDeliveryMetricReader().readSnapshot(input);
    expect(f.select).toHaveBeenCalledWith(
      credentials.CONNECTION_CREDENTIAL_SELECT,
    );
    expect(f.resolve).toHaveBeenCalledWith(
      teamId,
      expect.objectContaining({
        credentialRevision: 1,
        passwordSecret: f.connection.passwordSecret,
      }),
    );
    expect(createNativeClient).toHaveBeenCalledWith(
      expect.objectContaining({ password: 'resolved-unit-credential' }),
    );
    expect(f.client.close).toHaveBeenCalledTimes(1);
  });

  it('refuses the snapshot without a legacy fallback when credential resolution rejects a foreign reference', async () => {
    const f = fixture();
    f.resolve.mockRejectedValueOnce(
      new Error('ConnectionCredentialUnavailable'),
    );
    await expect(
      new ClickHouseDeliveryMetricReader().readSnapshot(input),
    ).resolves.toEqual({ status: 'unavailable', reason: 'query-failed' });
    expect(createNativeClient).not.toHaveBeenCalled();
    expect(f.client.query).not.toHaveBeenCalled();
    expect(f.client.close).not.toHaveBeenCalled();
  });

  it('uses the managed operator binding before a malformed generic secret reference', async () => {
    const f = fixture();
    const binding = {
      teamId,
      connectionId,
      database: 'default',
      host: 'http://operator.example.test:8123',
      username: 'operator-reader',
      password: 'operator-unit-credential',
    };
    jest.mocked(getClicksecManagedReadBinding).mockResolvedValueOnce(binding);
    f.resolve.mockRejectedValueOnce(new Error('generic lookup must not run'));
    await new ClickHouseDeliveryMetricReader().readSnapshot(input);
    expect(f.resolve).not.toHaveBeenCalled();
    expect(createNativeClient).toHaveBeenCalledWith(
      expect.objectContaining({
        url: binding.host,
        username: binding.username,
        password: binding.password,
      }),
    );
    expect(f.client.query).toHaveBeenCalledTimes(1);
    expect(f.client.close).toHaveBeenCalledTimes(1);
  });

  it.each(['connection', 'database'] as const)(
    'refuses a managed %s mismatch before generic secret resolution',
    async mismatch => {
      const f = fixture();
      jest.mocked(getClicksecManagedReadBinding).mockResolvedValueOnce({
        teamId,
        connectionId:
          mismatch === 'connection' ? '507f1f77bcf86cd799439013' : connectionId,
        database: mismatch === 'database' ? 'foreign_database' : 'default',
        host: 'http://operator.example.test:8123',
        username: 'operator-reader',
        password: 'operator-unit-credential',
      });
      await expect(
        new ClickHouseDeliveryMetricReader().readSnapshot(input),
      ).resolves.toEqual({ status: 'unavailable', reason: 'unavailable' });
      expect(f.resolve).not.toHaveBeenCalled();
      expect(createNativeClient).not.toHaveBeenCalled();
      expect(f.client.query).not.toHaveBeenCalled();
    },
  );

  it('refuses an unavailable configured operator binding without a generic fallback', async () => {
    const f = fixture();
    jest
      .mocked(getClicksecManagedReadBinding)
      .mockRejectedValueOnce(new ManagedReadBindingError());
    await expect(
      new ClickHouseDeliveryMetricReader().readSnapshot(input),
    ).resolves.toEqual({ status: 'unavailable', reason: 'query-failed' });
    expect(f.resolve).not.toHaveBeenCalled();
    expect(createNativeClient).not.toHaveBeenCalled();
    expect(f.client.query).not.toHaveBeenCalled();
  });

  it('closes the scoped client after a failed query', async () => {
    const f = fixture();
    f.client.query.mockRejectedValueOnce(new Error('unit query failure'));
    await expect(
      new ClickHouseDeliveryMetricReader().readSnapshot(input),
    ).resolves.toEqual({ status: 'unavailable', reason: 'query-failed' });
    expect(f.client.close).toHaveBeenCalledTimes(1);
  });

  it('closes the scoped client after a failed response decode', async () => {
    const f = fixture();
    f.client.query.mockResolvedValueOnce({
      json: async () => {
        throw new Error('unit decode failure');
      },
    });
    await expect(
      new ClickHouseDeliveryMetricReader().readSnapshot(input),
    ).resolves.toEqual({ status: 'unavailable', reason: 'query-failed' });
    expect(f.client.close).toHaveBeenCalledTimes(1);
  });

  it('reports cleanup failure as unavailable after attempting one close', async () => {
    const f = fixture();
    f.client.close.mockRejectedValueOnce(new Error('unit close failure'));
    await expect(
      new ClickHouseDeliveryMetricReader().readSnapshot(input),
    ).resolves.toEqual({ status: 'unavailable', reason: 'query-failed' });
    expect(f.client.close).toHaveBeenCalledTimes(1);
  });

  it('resolves a fresh credential revision for each snapshot without retaining a client pool', async () => {
    const f = fixture();
    f.resolve
      .mockResolvedValueOnce('first-resolved-unit')
      .mockResolvedValueOnce('second-resolved-unit');
    const reader = new ClickHouseDeliveryMetricReader();
    await reader.readSnapshot(input);
    f.connection.credentialRevision += 1;
    await reader.readSnapshot(input);
    expect(
      jest
        .mocked(createNativeClient)
        .mock.calls.map(([options]) => options?.password),
    ).toEqual(['first-resolved-unit', 'second-resolved-unit']);
    expect(f.resolve).toHaveBeenCalledTimes(2);
    expect(f.client.query).toHaveBeenCalledTimes(2);
    expect(f.client.close).toHaveBeenCalledTimes(2);
  });
});
