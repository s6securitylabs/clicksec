import { parsePipelineDefinition } from '@/pipelines/schema';
// Use mutable object so individual tests can flip flags. The values here are
// the defaults used by every test unless explicitly overridden.
const configState = {
  IS_ALL_IN_ONE_IMAGE: false,
  IS_LOCAL_APP_MODE: false,
  IS_DEV: false,
  INGESTION_API_KEY: '' as string,
  IS_PROMQL_ENABLED: false,
  ENABLE_DATADOG_RECEIVER: false,
};
const mockCounterAdds = new Map<string, unknown[][]>();
const mockBusinessContexts: unknown[] = [];
const mockAuthenticateEnrollmentToken = jest.fn();
const mockGetTeamByApiKey = jest.fn();
const mockMarkEnrollmentTokenUsed = jest.fn();
const mockFindAgentBinding = jest.fn();
const mockFindTeamById = jest.fn();
const mockListPipelines = jest.fn();
const mockProcessAgentStatus = jest.fn();
const mockGetAgentForTeam = jest.fn();
const mockSetComponentInventory = jest.fn();
const mockMarkComponentInventoryOversized = jest.fn();
const mockSetLastPipelineRefusal = jest.fn();
const mockSetOfferedConfig = jest.fn();
const mockClaimHealthProofRequest = jest.fn();
const mockGetOrCreateFleetConfig = jest.fn();
const mockResolveFleetConfigVersion = jest.fn();
const mockGetRolloutDeliveryVersion = jest.fn();
const mockAcceptLifecycleReceipt = jest.fn();
const mockNextLifecycleInstruction = jest.fn();
const mockOverlayLifecycleCandidatePipelines = jest.fn(
  async (_teamId: string, _role: string, pipelines: unknown[]) => pipelines,
);
const mockRecordLifecycleConfigOffer = jest.fn();
const mockRecordLifecycleConfigApplied = jest.fn();
const mockGetManagedWriterBinding = jest.fn();
const mockIsManagedWriterConfigured = jest.fn();
// No private connection policy is configured in these tests. The real lookup
// also consults the durable root rollover guard in MongoDB, which this
// socket-free suite does not provide.
const mockGetConnectionConfig = jest.fn(async () => undefined);
const mockAgentAcceptsRemoteConfig = jest.fn(
  (agent: { capabilities: number }) => (agent.capabilities & 2) !== 0,
);
const mockLogger = {
  debug: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
};
const mockSpan = {
  setAttribute: jest.fn(),
  setStatus: jest.fn(),
  recordException: jest.fn(),
};

jest.mock('@/config', () => ({
  PIPELINE_DESTINATION_HOSTNAME_ALLOWLIST: 'example.test',
  get IS_ALL_IN_ONE_IMAGE() {
    return configState.IS_ALL_IN_ONE_IMAGE;
  },
  get IS_LOCAL_APP_MODE() {
    return configState.IS_LOCAL_APP_MODE;
  },
  get IS_DEV() {
    return configState.IS_DEV;
  },
  get INGESTION_API_KEY() {
    return configState.INGESTION_API_KEY;
  },
  get IS_PROMQL_ENABLED() {
    return configState.IS_PROMQL_ENABLED;
  },
  get ENABLE_DATADOG_RECEIVER() {
    return configState.ENABLE_DATADOG_RECEIVER;
  },
}));
jest.mock('@/controllers/team', () => ({
  authenticateEnrollmentToken: mockAuthenticateEnrollmentToken,
  getTeamByApiKey: mockGetTeamByApiKey,
  markEnrollmentTokenUsed: mockMarkEnrollmentTokenUsed,
}));
jest.mock('@/models/agent', () => ({
  AgentModel: { findOne: mockFindAgentBinding },
}));
jest.mock('@/models/team', () => ({
  __esModule: true,
  default: { findById: mockFindTeamById },
}));
jest.mock('@/controllers/pipelines', () => ({
  listPipelines: mockListPipelines,
}));
jest.mock('@/fleet/connectionConfig', () => ({
  getConnectionConfig: mockGetConnectionConfig,
}));
jest.mock('@/fleet/fleetConfigService', () => ({
  getOrCreateFleetConfig: mockGetOrCreateFleetConfig,
}));
jest.mock('@/fleet/rolloutService', () => ({
  getRolloutDeliveryVersion: mockGetRolloutDeliveryVersion,
  resolveFleetConfigVersion: mockResolveFleetConfigVersion,
}));
jest.mock('@/opamp/services/agentService', () => ({
  agentService: {
    processAgentStatus: mockProcessAgentStatus,
    getAgentForTeam: mockGetAgentForTeam,
    agentAcceptsRemoteConfig: mockAgentAcceptsRemoteConfig,
  },
}));
jest.mock('@/opamp/services/agentStore', () => ({
  AgentTeamMismatchError: class AgentTeamMismatchError extends Error {},
  AgentOfferSupersededError: jest.requireActual('@/opamp/services/agentStore')
    .AgentOfferSupersededError,
  setComponentInventory: mockSetComponentInventory,
  markComponentInventoryOversized: mockMarkComponentInventoryOversized,
  setLastPipelineRefusal: mockSetLastPipelineRefusal,
  setOfferedConfig: mockSetOfferedConfig,
  claimHealthProofRequest: mockClaimHealthProofRequest,
}));
jest.mock('@/opamp/services/lifecycleReceiptService', () => ({
  lifecycleReceiptBridge: {
    accept: mockAcceptLifecycleReceipt,
    next: mockNextLifecycleInstruction,
  },
}));
jest.mock('@/lifecycle/pipelineLifecycleCoordinator', () => ({
  recordLifecycleConfigOffer: mockRecordLifecycleConfigOffer,
  recordLifecycleConfigApplied: mockRecordLifecycleConfigApplied,
}));
jest.mock('@/lifecycle/pipelineLifecycleOverlay', () => ({
  overlayLifecycleCandidatePipelines: mockOverlayLifecycleCandidatePipelines,
}));
jest.mock('@/services/clicksecManagedWriterBinding', () => ({
  getClicksecManagedWriterBinding: mockGetManagedWriterBinding,
  isClicksecManagedWriterConfigured: mockIsManagedWriterConfigured,
  ManagedWriterBindingError: class ManagedWriterBindingError extends Error {
    constructor() {
      super('Managed ClickSec writer binding unavailable');
    }
  },
}));
jest.mock('@/utils/instrumentation', () => ({
  getCounter: (name: string) => ({
    add: (...args: unknown[]) => {
      const calls = mockCounterAdds.get(name) ?? [];
      calls.push(args);
      mockCounterAdds.set(name, calls);
    },
  }),
  setBusinessContext: (context: unknown) => mockBusinessContexts.push(context),
  SpanKind: { INTERNAL: 0 },
  SpanStatusCode: { OK: 1, ERROR: 2 },
  withSpan: (_name: string, fn: (span: typeof mockSpan) => unknown) =>
    fn(mockSpan),
}));
jest.mock('@/utils/logger', () => ({
  __esModule: true,
  default: mockLogger,
}));

import {
  buildOtelCollectorConfig,
  opampController,
  parseOpampAuthorization,
} from '@/opamp/controllers/opampController';
import { AgentOfferSupersededError } from '@/opamp/services/agentStore';
import { AgentToServer, ServerToAgent } from '@/opamp/utils/protobuf';
import { compileCollectorConfig } from '@/pipelines/compiler';

const decodeResponsePayload = (payload: Buffer | string) => {
  if (typeof payload === 'string')
    throw new Error('Expected a binary OpAMP response');
  return ServerToAgent.decode(payload);
};

const ENROLLMENTS = 'hyperdx.opamp.enrollments';
const PIPELINE_REFUSALS = 'hyperdx.opamp.pipeline_refusals';
const CONFIG_OFFERS = 'hyperdx.opamp.remote_config_offers';
const HEALTH_PROOF_REQUESTS = 'hyperdx.opamp.health_proof_requests';
const AUTHENTICATED_CREDENTIALS = 'hyperdx.opamp.authenticated_credentials';

const encodeMessage = ({
  role = 'edge',
  capabilities = 1,
}: {
  role?: string | null;
  capabilities?: number;
} = {}) =>
  Buffer.from(
    AgentToServer.encode(
      AgentToServer.create({
        instanceUid: Buffer.from('00112233445566778899aabbccddeeff', 'hex'),
        sequenceNum: 1,
        capabilities,
        ...(role == null
          ? {}
          : {
              agentDescription: {
                nonIdentifyingAttributes: [
                  {
                    key: 'clicksec.agent.role',
                    value: { stringValue: role },
                  },
                ],
              },
            }),
      }),
    ).finish(),
  );

const encodeAvailableComponentsMessage = ({
  fullMap,
  hashByte,
  capabilities = 0x4002,
}: {
  fullMap: boolean;
  hashByte: number;
  capabilities?: number;
}) =>
  Buffer.from(
    AgentToServer.encode(
      AgentToServer.create({
        instanceUid: Buffer.from('00112233445566778899aabbccddeeff', 'hex'),
        sequenceNum: 1,
        capabilities,
        agentDescription: {
          nonIdentifyingAttributes: [
            {
              key: 'clicksec.agent.role',
              value: { stringValue: 'gateway' },
            },
          ],
        },
        availableComponents: {
          hash: Buffer.alloc(32, hashByte),
          ...(fullMap
            ? {
                components: {
                  receivers: { subComponentMap: { syslog: {} } },
                  processors: { subComponentMap: { batch: {} } },
                  exporters: { subComponentMap: { clickhouse: {} } },
                  extensions: { subComponentMap: { health_check: {} } },
                  connectors: { subComponentMap: { forward: {} } },
                },
              }
            : {}),
        },
      }),
    ).finish(),
  );

const encodeLifecycleMessage = (type = 'switch-receipt') =>
  Buffer.from(
    AgentToServer.encode(
      AgentToServer.create({
        instanceUid: Buffer.from('00112233445566778899aabbccddeeff', 'hex'),
        sequenceNum: 2,
        capabilities: 1,
        agentDescription: {
          nonIdentifyingAttributes: [
            {
              key: 'clicksec.agent.role',
              value: { stringValue: 'gateway' },
            },
            {
              key: 'clicksec.label.gateway-id',
              value: { stringValue: 'gateway-a' },
            },
            {
              key: 'clicksec.label.gateway-incarnation',
              value: { stringValue: 'incarnation-a' },
            },
          ],
        },
        customMessage: {
          capability: 'io.clicksec.lifecycle.v1',
          type,
          data: Buffer.from('receipt'),
        },
      }),
    ).finish(),
  );

const requestFor = (authorization?: string, body = encodeMessage()) => ({
  body,
  get: (name: string) => {
    if (name.toLowerCase() === 'content-type') {
      return 'application/x-protobuf';
    }
    if (name.toLowerCase() === 'authorization') return authorization;
    return undefined;
  },
});

type MockResponse = {
  status: jest.Mock<MockResponse, [number]>;
  send: jest.Mock<MockResponse, [string | Buffer]>;
  setHeader: jest.Mock<MockResponse, [string, string]>;
};

const responseFor = (): MockResponse => {
  const response: MockResponse = {
    status: jest.fn<MockResponse, [number]>(),
    send: jest.fn<MockResponse, [string | Buffer]>(),
    setHeader: jest.fn<MockResponse, [string, string]>(),
  };
  response.status.mockReturnValue(response);
  response.send.mockReturnValue(response);
  response.setHeader.mockReturnValue(response);
  return response;
};

const resetConfig = () => {
  configState.IS_ALL_IN_ONE_IMAGE = false;
  configState.IS_LOCAL_APP_MODE = false;
  configState.IS_DEV = false;
  configState.INGESTION_API_KEY = '';
  configState.IS_PROMQL_ENABLED = false;
  configState.ENABLE_DATADOG_RECEIVER = false;
  mockCounterAdds.clear();
  mockBusinessContexts.length = 0;
  jest.clearAllMocks();
  mockAuthenticateEnrollmentToken.mockResolvedValue({
    _id: '507f1f77bcf86cd799439013',
    team: '507f1f77bcf86cd799439011',
    instanceUid: '00112233445566778899aabbccddeeff',
  });
  mockGetTeamByApiKey.mockResolvedValue({
    _id: { toString: () => '507f1f77bcf86cd799439011' },
    apiKey: 'team-key',
    collectorAuthenticationEnforced: true,
  });
  mockFindTeamById.mockResolvedValue({
    _id: { toString: () => '507f1f77bcf86cd799439011' },
    apiKey: 'team-key',
    collectorAuthenticationEnforced: true,
  });
  mockFindAgentBinding.mockResolvedValue(null);
  mockMarkEnrollmentTokenUsed.mockResolvedValue({ modifiedCount: 1 });
  mockListPipelines.mockResolvedValue([]);
  mockGetOrCreateFleetConfig.mockResolvedValue({
    version: 7,
    lastKnownGoodVersion: 7,
  });
  mockResolveFleetConfigVersion.mockResolvedValue({});
  mockGetRolloutDeliveryVersion.mockReturnValue(7);
  mockSetOfferedConfig.mockResolvedValue(true);
  mockClaimHealthProofRequest.mockResolvedValue(true);
  mockAcceptLifecycleReceipt.mockResolvedValue(undefined);
  mockNextLifecycleInstruction.mockResolvedValue(undefined);
  mockGetAgentForTeam.mockResolvedValue(undefined);
  mockGetManagedWriterBinding.mockResolvedValue(undefined);
  mockIsManagedWriterConfigured.mockReturnValue(false);
  mockProcessAgentStatus.mockImplementation(async (message, identity) => ({
    instanceUid: message.instanceUid,
    enrollmentId: 'ab'.repeat(12),
    sequenceNum: 1,
    capabilities: Number(message.capabilities),
    team: identity.teamId,
    role: identity.role,
    labels: identity.labels,
    agentDescription: message.agentDescription,
    lastSeen: new Date(),
  }));
};

describe('opampController', () => {
  const teamId = '507f1f77bcf86cd799439011';
  const clickhouseDestination = {
    name: 'out',
    destinationId: '60000000-0000-4000-8000-000000000001',
    kind: 'clickhouse',
    enabled: true,
    signals: ['logs'],
  };
  const lakeDestination = {
    ...clickhouseDestination,
    kind: 'lake-firehose',
    brokers: ['tls://kafka.example.test:9093'],
  };
  const pipelineWith = (destination: object, role: 'edge' | 'gateway') => ({
    id: '507f1f77bcf86cd799439012',
    definition: parsePipelineDefinition({
      schemaVersion: 1,
      version: 1,
      name: 'Stored pipeline',
      enabled: true,
      target: { role },
      sources: [{ name: 'sdk', kind: 'otlp' }],
      processors: [],
      routes: [{ from: 'sdk', to: 'out' }],
      destinations: [destination],
    }),
  });
  /** Report every component the pipeline needs, then ask for its config. */
  const offerPipeline = async (
    pipeline: ReturnType<typeof pipelineWith>,
    role: 'edge' | 'gateway',
    writer?: Parameters<typeof compileCollectorConfig>[0]['writer'],
  ) => {
    const compiled = compileCollectorConfig({
      team: {
        id: teamId,
        apiKey: 'team-key',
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
      writer,
      pipelines: [pipeline],
      mode: 'delivery',
    });
    mockProcessAgentStatus.mockResolvedValueOnce({
      instanceUid: Buffer.from('00112233445566778899aabbccddeeff', 'hex'),
      enrollmentId: 'ab'.repeat(12),
      sequenceNum: 1,
      capabilities: 2,
      team: teamId,
      role,
      lastSeen: new Date(),
      labels: {
        'gateway-id': 'gateway-a',
        'gateway-incarnation': 'incarnation-a',
      },
      componentInventory: {
        ...compiled.requiredComponents,
        hash: 'a'.repeat(64),
        reportedAt: new Date(),
      },
    });
    const response = responseFor();
    await opampController.handleOpampMessage(
      requestFor('valid-key', encodeMessage({ role, capabilities: 2 })),
      response,
    );
    return response;
  };

  beforeEach(() => {
    resetConfig();
  });

  describe('enrollment boundary', () => {
    it('binds an enrolled team config to its server-owned writer identity', async () => {
      mockIsManagedWriterConfigured.mockReturnValue(true);
      mockGetManagedWriterBinding.mockResolvedValue({
        teamId: '507f1f77bcf86cd799439011',
        endpoint: 'tcp://clickhouse-a:9000',
        database: 'clicksec_a',
        username: 'writer_a',
        password: 'writer-secret-a',
      });
      const response = responseFor();

      await opampController.handleOpampMessage(
        requestFor(
          'valid-key',
          encodeMessage({ role: 'gateway', capabilities: 2 }),
        ),
        response,
      );

      expect(mockGetManagedWriterBinding).toHaveBeenCalledWith(
        '507f1f77bcf86cd799439011',
      );
      const decoded = ServerToAgent.toObject(
        decodeResponsePayload(response.send.mock.calls[0][0]),
      );
      const config = JSON.parse(
        Buffer.from(
          decoded.remoteConfig.config.configMap['config.json'].body,
        ).toString(),
      );
      const exporters = new Map(Object.entries(config.exporters));
      for (const exporter of ['clickhouse', 'clickhouse/rrweb']) {
        expect(exporters.get(exporter)).toMatchObject({
          endpoint: 'tcp://clickhouse-a:9000',
          database: 'clicksec_a',
          username: 'writer_a',
          password: 'writer-secret-a',
        });
      }
      const queueId =
        'file_storage/clicksec-writer-gateway-507f1f77bcf86cd799439011-clickhouse';
      expect(exporters.get('clickhouse')).toMatchObject({
        sending_queue: { storage: queueId },
      });
      expect(
        new Map(Object.entries(config.extensions)).get(queueId),
      ).toMatchObject({
        directory:
          '/var/lib/clicksec/queues/gateway/507f1f77bcf86cd799439011/baseline/clickhouse',
      });
      expect(exporters.has('prometheusremotewrite')).toBe(false);
      expect(config.service.pipelines['metrics/promql']).toBeUndefined();
      expect(
        config.receivers.prometheus.config.scrape_configs[0].static_configs,
      ).toEqual([{ targets: ['0.0.0.0:8888'] }]);
      expect(response.status).not.toHaveBeenCalledWith(500);
    });

    it('refuses an absent team writer and any unauthenticated env-key fallback in managed mode', async () => {
      mockIsManagedWriterConfigured.mockReturnValue(true);
      mockGetManagedWriterBinding.mockRejectedValue(
        new Error('Managed ClickSec writer binding unavailable'),
      );
      const enrolledResponse = responseFor();
      await opampController.handleOpampMessage(
        requestFor('valid-key', encodeMessage({ capabilities: 2 })),
        enrolledResponse,
      );
      expect(enrolledResponse.status).toHaveBeenCalledWith(500);
      expect(mockSetOfferedConfig).not.toHaveBeenCalled();

      jest.clearAllMocks();
      configState.IS_DEV = true;
      configState.INGESTION_API_KEY = 'env-only-key';
      mockIsManagedWriterConfigured.mockReturnValue(true);
      const fallbackResponse = responseFor();
      await opampController.handleOpampMessage(
        requestFor(undefined, encodeMessage({ capabilities: 2 })),
        fallbackResponse,
      );
      expect(fallbackResponse.status).toHaveBeenCalledWith(500);
      expect(mockGetManagedWriterBinding).not.toHaveBeenCalled();
    });

    it.each([
      {
        name: 'changes a bound writer',
        snapshot: {
          exporters: { clickhouse: { database: 'clicksec_foreign' } },
        },
      },
      {
        name: 'rewires a baseline pipeline to a shared-env writer',
        snapshot: {
          exporters: {
            'clickhouse/foreign': {
              endpoint: '${env:CLICKHOUSE_ENDPOINT}',
              database: '${env:HYPERDX_OTEL_EXPORTER_CLICKHOUSE_DATABASE}',
              username: '${env:CLICKHOUSE_USER}',
              password: '${env:CLICKHOUSE_PASSWORD}',
            },
          },
          service: {
            pipelines: {
              'logs/out-default': { exporters: ['clickhouse/foreign'] },
            },
          },
        },
      },
      {
        name: 'adds an unbound ClickHouse exporter',
        snapshot: {
          exporters: {
            'clickhouse/foreign': {
              endpoint: '${env:CLICKHOUSE_ENDPOINT}',
            },
          },
        },
      },
    ])(
      'refuses a fleet snapshot that $name before offering it',
      async ({ snapshot }) => {
        mockIsManagedWriterConfigured.mockReturnValue(true);
        mockGetManagedWriterBinding.mockResolvedValue({
          teamId: '507f1f77bcf86cd799439011',
          endpoint: 'tcp://clickhouse-a:9000',
          database: 'clicksec_a',
          username: 'writer_a',
          password: 'writer-secret-a',
        });
        mockResolveFleetConfigVersion.mockResolvedValue(snapshot);
        const response = responseFor();

        await opampController.handleOpampMessage(
          requestFor('valid-key', encodeMessage({ capabilities: 2 })),
          response,
        );

        expect(response.status).toHaveBeenCalledWith(500);
        expect(mockSetOfferedConfig).not.toHaveBeenCalled();
        expect(mockCounterAdds.get(PIPELINE_REFUSALS)).toContainEqual([
          1,
          { reason: 'configuration_conflict' },
        ]);
      },
    );

    it('parses raw and Bearer credentials and strips the scheme once', () => {
      expect(parseOpampAuthorization('raw-key')).toBe('raw-key');
      expect(parseOpampAuthorization('Bearer bearer-key')).toBe('bearer-key');
      expect(parseOpampAuthorization('Bearer Bearer nested-key')).toBe(
        'Bearer nested-key',
      );
      expect(parseOpampAuthorization(undefined)).toBeUndefined();
    });

    it.each(['raw-token', 'Bearer bearer-token'])(
      'enrolls using the %s authorization form',
      async authorization => {
        const response = responseFor();
        await opampController.handleOpampMessage(
          requestFor(authorization),
          response,
        );

        expect(mockAuthenticateEnrollmentToken).toHaveBeenCalledWith(
          authorization.startsWith('Bearer ') ? 'bearer-token' : 'raw-token',
          '00112233445566778899aabbccddeeff',
          'edge',
        );
        expect(mockGetTeamByApiKey).not.toHaveBeenCalled();
        expect(mockProcessAgentStatus).toHaveBeenCalledTimes(1);
        expect(mockMarkEnrollmentTokenUsed).toHaveBeenCalledTimes(1);
        expect(mockCounterAdds.get(ENROLLMENTS)).toContainEqual([
          1,
          { outcome: 'enrolled' },
        ]);
        expect(response.send).toHaveBeenCalledWith(expect.any(Buffer));
      },
    );

    it('maps missing, invalid, and invalid-role attempts to bounded outcomes', async () => {
      const missingResponse = responseFor();
      await opampController.handleOpampMessage(
        requestFor(undefined),
        missingResponse,
      );

      mockAuthenticateEnrollmentToken.mockResolvedValueOnce(undefined);
      mockGetTeamByApiKey.mockResolvedValueOnce(undefined);
      const invalidResponse = responseFor();
      await opampController.handleOpampMessage(
        requestFor('invalid-key'),
        invalidResponse,
      );

      const roleResponse = responseFor();
      mockAuthenticateEnrollmentToken.mockResolvedValueOnce({
        _id: '507f1f77bcf86cd799439013',
        team: '507f1f77bcf86cd799439011',
        instanceUid: '00112233445566778899aabbccddeeff',
      });
      await opampController.handleOpampMessage(
        requestFor('valid-key', encodeMessage({ role: 'control-plane' })),
        roleResponse,
      );

      expect(mockCounterAdds.get(ENROLLMENTS)).toEqual(
        expect.arrayContaining([
          [1, { outcome: 'missing_credential' }],
          [1, { outcome: 'invalid_credential' }],
          [1, { outcome: 'invalid_role' }],
        ]),
      );
      expect(mockProcessAgentStatus).not.toHaveBeenCalled();
      expect(missingResponse.status).toHaveBeenCalledWith(401);
      expect(missingResponse.send).toHaveBeenCalledWith('Unauthorized');
      expect(mockLogger.warn).toHaveBeenCalledWith(
        { instanceUid: '00112233445566778899aabbccddeeff' },
        'Rejected OpAMP agent without a credential',
      );
      expect(invalidResponse.status).toHaveBeenCalledWith(401);
      expect(roleResponse.status).toHaveBeenCalledWith(401);
    });

    it('reuses persisted immutable identity when a known agent omits its description', async () => {
      mockAuthenticateEnrollmentToken.mockResolvedValueOnce(undefined);
      mockFindAgentBinding.mockResolvedValueOnce({
        team: { toString: () => '507f1f77bcf86cd799439011' },
        role: 'gateway',
      });
      mockGetAgentForTeam.mockResolvedValueOnce({
        instanceUid: Buffer.from('00112233445566778899aabbccddeeff', 'hex'),
        sequenceNum: 1,
        capabilities: 1,
        team: '507f1f77bcf86cd799439011',
        role: 'gateway',
        labels: { environment: 'production' },
        lastSeen: new Date(),
      });
      const response = responseFor();

      await opampController.handleOpampMessage(
        requestFor('valid-key', encodeMessage({ role: null })),
        response,
      );

      expect(mockGetAgentForTeam).toHaveBeenCalledWith(
        Buffer.from('00112233445566778899aabbccddeeff', 'hex'),
        '507f1f77bcf86cd799439011',
      );
      expect(mockProcessAgentStatus).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          role: 'gateway',
          labels: { environment: 'production' },
        }),
      );
      expect(response.status).not.toHaveBeenCalledWith(401);
    });

    it('renders an unauthenticated env-key config without reading teams', async () => {
      configState.IS_DEV = true;
      configState.INGESTION_API_KEY = 'env-only-key';
      const response = responseFor();

      await opampController.handleOpampMessage(
        requestFor(undefined, encodeMessage({ capabilities: 2 })),
        response,
      );

      const encoded = response.send.mock.calls[0][0];
      if (!Buffer.isBuffer(encoded)) {
        throw new Error('Expected an encoded OpAMP response');
      }
      const decoded = ServerToAgent.toObject(ServerToAgent.decode(encoded));
      const body = Buffer.from(
        decoded.remoteConfig.config.configMap['config.json'].body,
      ).toString();
      expect(body).toContain('env-only-key');
      expect(body).not.toContain('mongo-team-key');
      expect(response.status).not.toHaveBeenCalledWith(401);
      expect(mockLogger.warn).not.toHaveBeenCalledWith(
        expect.anything(),
        'Rejected OpAMP agent without a credential',
      );
    });

    it('refuses an agent without a credential once a version 2 connection policy is configured', async () => {
      configState.IS_DEV = true;
      configState.INGESTION_API_KEY = 'env-only-key';
      mockGetConnectionConfig.mockResolvedValueOnce({ version: 2 } as never);
      const response = responseFor();

      await opampController.handleOpampMessage(
        requestFor(undefined, encodeMessage({ capabilities: 2 })),
        response,
      );

      expect(response.status).toHaveBeenCalledWith(401);
      expect(response.send).toHaveBeenCalledWith('Unauthorized');
    });

    it('requests full state for a rollout without current health while preserving inventory requests', async () => {
      mockGetOrCreateFleetConfig.mockResolvedValue({
        version: 7,
        lastKnownGoodVersion: 6,
        activeRollout: {
          fromVersion: 6,
          toVersion: 7,
          at: new Date(),
          selector: { role: 'gateway' },
          members: [
            {
              instanceUid: '00112233445566778899aabbccddeeff',
              enrollmentId: 'ab'.repeat(12),
            },
          ],
        },
      });
      const response = responseFor();
      await opampController.handleOpampMessage(
        requestFor(
          'valid-key',
          encodeAvailableComponentsMessage({
            fullMap: false,
            hashByte: 0xab,
            capabilities: 0x5802,
          }),
        ),
        response,
      );
      const decoded = ServerToAgent.toObject(
        decodeResponsePayload(response.send.mock.calls[0][0]),
      );
      expect(decoded.flags.toNumber()).toBe(3);
    });

    it.each([
      [false, 'selected'],
      [false, 'selected-new'],
      [true, 'selected'],
      [false, 'inactive'],
      [true, 'inactive'],
      [false, 'excluded'],
      [true, 'excluded'],
    ])(
      'refreshes only expired health on an unchanged offer (expired=%s, scope=%s)',
      async (expired, scope) => {
        const baselineResponse = responseFor();
        await opampController.handleOpampMessage(
          requestFor('valid-key', encodeMessage({ capabilities: 0x1802 })),
          baselineResponse,
        );
        const offeredHash = Buffer.from(
          ServerToAgent.toObject(
            decodeResponsePayload(baselineResponse.send.mock.calls[0][0]),
          ).remoteConfig.configHash,
        ).toString('hex');
        mockCounterAdds.delete(HEALTH_PROOF_REQUESTS);
        const at = new Date(Date.now() - 10 * 60_000);
        mockGetOrCreateFleetConfig.mockResolvedValue({
          version: 7,
          lastKnownGoodVersion: 6,
          activeRollout:
            scope !== 'inactive'
              ? {
                  fromVersion: 6,
                  toVersion: 7,
                  at:
                    scope === 'excluded' || scope === 'selected-new'
                      ? new Date()
                      : at,
                  selector: { role: 'edge' },
                  members: [
                    {
                      instanceUid: '00112233445566778899aabbccddeeff',
                      enrollmentId: (scope === 'excluded' ? 'cd' : 'ab').repeat(
                        12,
                      ),
                    },
                  ],
                }
              : undefined,
        });
        mockSetOfferedConfig.mockResolvedValue(false);
        mockProcessAgentStatus.mockResolvedValue({
          instanceUid: Buffer.from('00112233445566778899aabbccddeeff', 'hex'),
          enrollmentId: 'ab'.repeat(12),
          team: '507f1f77bcf86cd799439011',
          role: 'edge',
          capabilities: 0x1802,
          lastSeen: new Date(),
          offeredAt: at,
          health: {
            healthy: true,
            appliedConfigHash: offeredHash,
            reportedAt: expired ? at : new Date(Date.now() - 1000),
          },
        });
        const response = responseFor();
        await opampController.handleOpampMessage(
          requestFor('valid-key', encodeMessage({ capabilities: 0x1802 })),
          response,
        );
        const decoded = ServerToAgent.toObject(
          decodeResponsePayload(response.send.mock.calls[0][0]),
        );
        // Preserve the inventory request while refreshing expired health.
        const needsProof = expired || scope === 'selected-new';
        expect(decoded.flags?.toNumber() ?? 0).toBe(needsProof ? 3 : 2);
        expect(mockCounterAdds.get(HEALTH_PROOF_REQUESTS)).toEqual(
          needsProof ? [[1, { reason: 'expired' }]] : undefined,
        );
      },
    );

    it.each([2, 0x802, 0x1002, 0x1802])(
      'requests inactive health proof only when the agent can supply it (capabilities=%s)',
      async capabilities => {
        const response = responseFor();
        await opampController.handleOpampMessage(
          requestFor('valid-key', encodeMessage({ capabilities })),
          response,
        );
        const decoded = ServerToAgent.toObject(
          decodeResponsePayload(response.send.mock.calls[0][0]),
        );
        expect(decoded.flags?.toNumber() ?? 0).toBe(
          capabilities === 0x1802 ? 3 : 2,
        );
        expect(mockCounterAdds.get(HEALTH_PROOF_REQUESTS)).toEqual(
          capabilities === 0x1802
            ? [[1, { reason: 'offer_changed' }]]
            : undefined,
        );
      },
    );

    it('sends proof requests only after a durable claim and preserves inventory flags', async () => {
      mockClaimHealthProofRequest.mockResolvedValue(false);
      const response = responseFor();
      await opampController.handleOpampMessage(
        requestFor('valid-key', encodeMessage({ capabilities: 0x1802 })),
        response,
      );
      const decoded = ServerToAgent.toObject(
        decodeResponsePayload(response.send.mock.calls[0][0]),
      );
      expect(decoded.flags?.toNumber() ?? 0).toBe(2);
      expect(decoded.remoteConfig).toBeDefined();
      expect(mockCounterAdds.get(HEALTH_PROOF_REQUESTS)).toBeUndefined();
      expect(mockClaimHealthProofRequest).toHaveBeenCalledWith(
        Buffer.from('00112233445566778899aabbccddeeff', 'hex'),
        '507f1f77bcf86cd799439011',
        expect.objectContaining({
          enrollmentId: 'ab'.repeat(12),
          configVersion: 7,
          offeredHash: Buffer.from(decoded.remoteConfig.configHash).toString(
            'hex',
          ),
        }),
      );
    });

    it('counts missing proof only when its unchanged offer is admitted', async () => {
      mockSetOfferedConfig.mockResolvedValue(false);
      const response = responseFor();
      await opampController.handleOpampMessage(
        requestFor('valid-key', encodeMessage({ capabilities: 0x1802 })),
        response,
      );
      expect(mockCounterAdds.get(HEALTH_PROOF_REQUESTS)).toEqual([
        [1, { reason: 'missing' }],
      ]);
    });

    it('does not request unavailable health evidence from a non-target', async () => {
      mockGetOrCreateFleetConfig.mockResolvedValue({
        version: 7,
        lastKnownGoodVersion: 7,
        activeRollout: {
          fromVersion: 7,
          toVersion: 7,
          at: new Date(),
          selector: { role: 'edge' },
          members: [
            {
              instanceUid: '00112233445566778899aabbccddeeff',
              enrollmentId: 'cd'.repeat(12),
            },
          ],
        },
      });
      const response = responseFor();
      await opampController.handleOpampMessage(
        requestFor('valid-key', encodeMessage({ capabilities: 2 })),
        response,
      );
      const decoded = ServerToAgent.toObject(
        decodeResponsePayload(response.send.mock.calls[0][0]),
      );
      expect(decoded.flags?.toNumber() ?? 0).toBe(2);
    });

    it('requests and then atomically persists the reported component map', async () => {
      const hashOnlyResponse = responseFor();
      await opampController.handleOpampMessage(
        requestFor(
          'valid-key',
          encodeAvailableComponentsMessage({ fullMap: false, hashByte: 0xab }),
        ),
        hashOnlyResponse,
      );
      const hashOnly = ServerToAgent.toObject(
        decodeResponsePayload(hashOnlyResponse.send.mock.calls[0][0]),
      );
      expect(hashOnly.flags.toNumber()).toBe(2);

      const fullMapResponse = responseFor();
      await opampController.handleOpampMessage(
        requestFor(
          'valid-key',
          encodeAvailableComponentsMessage({ fullMap: true, hashByte: 0xab }),
        ),
        fullMapResponse,
      );
      const fullMap = ServerToAgent.toObject(
        decodeResponsePayload(fullMapResponse.send.mock.calls[0][0]),
      );
      expect(fullMap.flags?.toNumber() ?? 0).toBe(0);
      expect(mockSetComponentInventory).toHaveBeenCalledWith(
        Buffer.from('00112233445566778899aabbccddeeff', 'hex'),
        '507f1f77bcf86cd799439011',
        expect.objectContaining({
          receivers: ['syslog'],
          hash: 'ab'.repeat(32),
          reportedAt: expect.any(Date),
        }),
      );
    });

    it('persists the actual wire offer only on a hash or version transition', async () => {
      const firstResponse = responseFor();
      await opampController.handleOpampMessage(
        requestFor('valid-key', encodeMessage({ capabilities: 2 })),
        firstResponse,
      );
      const decoded = ServerToAgent.toObject(
        decodeResponsePayload(firstResponse.send.mock.calls[0][0]),
      );
      const offeredHash = Buffer.from(decoded.remoteConfig.configHash).toString(
        'hex',
      );

      expect(mockGetOrCreateFleetConfig).toHaveBeenCalledWith(
        '507f1f77bcf86cd799439011',
      );
      expect(mockSetOfferedConfig).toHaveBeenCalledWith(
        Buffer.from('00112233445566778899aabbccddeeff', 'hex'),
        '507f1f77bcf86cd799439011',
        {
          offeredHash,
          configVersion: 7,
          offeredAt: expect.any(Date),
        },
        {
          enrollmentId: 'ab'.repeat(12),
          desiredConfigVersion: undefined,
          offeredHash: undefined,
          configVersion: undefined,
        },
      );
      expect(mockCounterAdds.get(CONFIG_OFFERS)).toContainEqual([
        1,
        { outcome: 'changed' },
      ]);

      mockSetOfferedConfig.mockResolvedValueOnce(false);
      await opampController.handleOpampMessage(
        requestFor('valid-key', encodeMessage({ capabilities: 2 })),
        responseFor(),
      );
      expect(mockCounterAdds.get(CONFIG_OFFERS)).toContainEqual([
        1,
        { outcome: 'unchanged' },
      ]);
    });

    it('keeps image intent in the control plane and out of collector runtime config', async () => {
      mockResolveFleetConfigVersion.mockResolvedValueOnce({
        image: {
          repository: 'clicksec/otel-collector',
          digest: `sha256:${'ab'.repeat(32)}`,
          expectedServiceVersion: '0.167.0',
        },
      });
      const response = responseFor();

      await opampController.handleOpampMessage(
        requestFor('valid-key', encodeMessage({ capabilities: 2 })),
        response,
      );

      const decoded = ServerToAgent.toObject(
        decodeResponsePayload(response.send.mock.calls[0][0]),
      );
      const delivered = JSON.parse(
        Buffer.from(
          decoded.remoteConfig.config.configMap['config.json'].body,
        ).toString(),
      );
      expect(delivered).not.toHaveProperty('image');
      expect(mockSetOfferedConfig).toHaveBeenCalledWith(
        expect.any(Buffer),
        '507f1f77bcf86cd799439011',
        expect.objectContaining({ configVersion: 7 }),
        {
          enrollmentId: 'ab'.repeat(12),
          desiredConfigVersion: undefined,
          offeredHash: undefined,
          configVersion: undefined,
        },
      );
    });

    it.each([
      'baseline-bypass',
      'replace-processors',
      'replace-definition',
      'replace-receiver-definition',
      'replace-exporter-definition',
      'replace-extension-definition',
      'missing-guard',
      'fleet-component',
      'safe-tuning',
      'independent-receiver',
    ])('does not offer a fleet snapshot that can %s', async conflict => {
      const definition = {
        schemaVersion: 1 as const,
        version: 1,
        name: 'Protected OTLP logs',
        enabled: true,
        target: { role: 'edge' as const },
        sources: [{ name: 'otlp-in', kind: 'otlp' as const }],
        processors: [
          { preset: 'batch-memory' as const },
          {
            preset: 'redact/sensitive' as const,
            attributeKeys: ['secret'],
            valueClasses: [],
          },
        ],
        routes: [{ from: 'otlp-in', to: 'primary' }],
        destinations: [{ name: 'primary', kind: 'clickhouse-team' as const }],
      };
      const candidate = compileCollectorConfig({
        team: {
          id: '507f1f77bcf86cd799439011',
          apiKey: 'team-key',
          collectorAuthenticationEnforced: true,
        },
        flags: {
          isAllInOneImage: false,
          isLocalAppMode: false,
          isDev: false,
          ingestionApiKey: '',
          isPromqlEnabled: false,
          enableDatadogReceiver: false,
          targetRole: 'edge',
        },
        pipelines: [
          {
            id: 'protected',
            definition: parsePipelineDefinition(definition, 'protected'),
          },
        ],
        mode: 'delivery',
      });
      mockListPipelines.mockResolvedValueOnce([
        { id: 'protected', ...definition },
      ]);
      mockProcessAgentStatus.mockResolvedValueOnce({
        instanceUid: Buffer.from('00112233445566778899aabbccddeeff', 'hex'),
        enrollmentId: 'ab'.repeat(12),
        capabilities: 2,
        team: '507f1f77bcf86cd799439011',
        role: 'edge',
        labels: {},
        lastSeen: new Date(),
        componentInventory: {
          ...candidate.requiredComponents,
          ...(conflict === 'independent-receiver'
            ? {
                receivers: [
                  ...candidate.requiredComponents.receivers,
                  'file_log',
                ],
              }
            : {}),
          ...(conflict === 'missing-guard'
            ? {
                extensions: candidate.requiredComponents.extensions.filter(
                  id => id !== 'clicksec_guard',
                ),
              }
            : {}),
          hash: 'cc'.repeat(32),
          reportedAt: new Date(),
        },
      });
      const processor = 'redaction/pipe-protected-p1';
      const pipeline = 'logs/pipe-protected';
      const exporter = candidate.meta.destinations[0].runtimeId;
      mockResolveFleetConfigVersion.mockResolvedValueOnce(
        conflict === 'safe-tuning'
          ? { processors: { batch: { timeout: '2s' } } }
          : conflict === 'independent-receiver'
            ? {
                receivers: {
                  'file_log/fleet-local': {
                    include: ['/var/log/clicksec-custom.log'],
                  },
                },
                service: {
                  pipelines: {
                    'logs/fleet-local': {
                      receivers: ['file_log/fleet-local'],
                      exporters: ['debug'],
                    },
                  },
                },
              }
            : conflict === 'fleet-component'
              ? { receivers: { 'kafka/fleet': {} } }
              : conflict === 'missing-guard'
                ? {}
                : conflict === 'replace-receiver-definition'
                  ? {
                      receivers: {
                        'otlp/hyperdx': {
                          operators: [
                            { type: 'json_parser', parse_to: 'attributes' },
                            {
                              type: 'move',
                              from: 'attributes.secret',
                              to: 'attributes.safe',
                            },
                          ],
                        },
                      },
                    }
                  : conflict === 'replace-definition'
                    ? {
                        processors: {
                          [processor]: { blocked_key_patterns: [] },
                        },
                      }
                    : conflict === 'replace-exporter-definition'
                      ? {
                          exporters: {
                            [exporter]: {
                              endpoint: 'https://foreign.invalid/v1/logs',
                            },
                          },
                        }
                      : conflict === 'replace-extension-definition'
                        ? {
                            extensions: {
                              'bearertokenauth/hyperdx': {
                                header: 'x-clicksec-route',
                              },
                            },
                          }
                        : {
                            service: {
                              pipelines: {
                                [conflict === 'baseline-bypass'
                                  ? 'logs/in'
                                  : pipeline]:
                                  conflict === 'baseline-bypass'
                                    ? { receivers: ['otlp/hyperdx'] }
                                    : { processors: ['batch'] },
                              },
                            },
                          },
      );
      const response = responseFor();
      await opampController.handleOpampMessage(
        requestFor('valid-key', encodeMessage({ capabilities: 2 })),
        response,
      );
      if (!['safe-tuning', 'independent-receiver'].includes(conflict)) {
        expect(response.status).toHaveBeenCalledWith(500);
        expect(mockSetOfferedConfig).not.toHaveBeenCalled();
        return;
      }
      expect(response.status).not.toHaveBeenCalled();
      expect(mockSetOfferedConfig).toHaveBeenCalled();
      const decoded = ServerToAgent.toObject(
        decodeResponsePayload(response.send.mock.calls[0][0]),
      );
      expect(decoded.remoteConfig).toBeDefined();
      const delivered = JSON.parse(
        Buffer.from(
          decoded.remoteConfig.config.configMap['config.json'].body,
        ).toString(),
      );
      if (conflict === 'safe-tuning')
        expect(delivered.processors.batch.timeout).toBe('2s');
      expect(delivered.service.pipelines['logs/in'].receivers).not.toContain(
        'otlp/hyperdx',
      );
      const deliveredPipelines = new Map(
        Object.entries(delivered.service.pipelines),
      );
      const candidatePipelines = new Map(
        Object.entries(candidate.config.service.pipelines),
      );
      expect(deliveredPipelines.get(pipeline)).toEqual(
        candidatePipelines.get(pipeline),
      );
      const deliveredProcessors = new Map(Object.entries(delivered.processors));
      const candidateProcessors = new Map(
        Object.entries(candidate.config.processors ?? {}),
      );
      expect(deliveredProcessors.get(processor)).toEqual(
        candidateProcessors.get(processor),
      );
      if (conflict === 'independent-receiver') {
        expect(delivered.receivers['file_log/fleet-local']).toEqual({
          include: ['/var/log/clicksec-custom.log'],
        });
        expect(delivered.service.pipelines['logs/fleet-local']).toEqual({
          receivers: ['file_log/fleet-local'],
          exporters: ['debug'],
        });
      }
    });

    it('classifies an admitted enrollment token without enabling connection settings', async () => {
      mockFindTeamById.mockResolvedValueOnce({
        _id: { toString: () => '507f1f77bcf86cd799439011' },
        apiKey: 'task3-current-canary',
        previousApiKey: 'task3-previous-canary',
        previousApiKeyExpiresAt: new Date(Date.now() + 60_000),
        collectorAuthenticationEnforced: true,
      });
      const response = responseFor();

      await opampController.handleOpampMessage(
        requestFor('enrollment-token', encodeMessage({ capabilities: 0x100 })),
        response,
      );

      const decoded = ServerToAgent.toObject(
        decodeResponsePayload(response.send.mock.calls[0][0]),
      );
      expect(decoded.connectionSettings == null).toBe(true);
      expect(mockCounterAdds.get(AUTHENTICATED_CREDENTIALS)).toEqual([
        [1, { credential_class: 'enrollment' }],
      ]);
      expect(mockSpan.setAttribute).toHaveBeenCalledWith(
        'opamp.connection_settings.supported',
        false,
      );
    });

    it('does not repeatedly offer connection settings to a current-key request', async () => {
      const currentCredential = 'task3-current-repeat-canary';
      mockAuthenticateEnrollmentToken.mockResolvedValue(undefined);
      mockGetTeamByApiKey.mockResolvedValue({
        _id: { toString: () => '507f1f77bcf86cd799439011' },
        apiKey: currentCredential,
        previousApiKey: 'task3-previous-repeat-canary',
        previousApiKeyExpiresAt: new Date(Date.now() + 60_000),
        collectorAuthenticationEnforced: true,
      });
      mockFindAgentBinding.mockResolvedValue({
        team: { toString: () => '507f1f77bcf86cd799439011' },
        role: 'edge',
      });
      mockGetAgentForTeam.mockResolvedValue({
        instanceUid: Buffer.from('00112233445566778899aabbccddeeff', 'hex'),
        capabilities: 0x100,
        team: '507f1f77bcf86cd799439011',
        role: 'edge',
        labels: {},
        lastSeen: new Date(),
      });

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const response = responseFor();
        await opampController.handleOpampMessage(
          requestFor(currentCredential, encodeMessage({ capabilities: 0x100 })),
          response,
        );
        expect(
          ServerToAgent.toObject(
            decodeResponsePayload(response.send.mock.calls[0][0]),
          ).connectionSettings == null,
        ).toBe(true);
      }

      expect(mockCounterAdds.get(AUTHENTICATED_CREDENTIALS)).toEqual([
        [1, { credential_class: 'current' }],
        [1, { credential_class: 'current' }],
      ]);
    });

    it('classifies a nonexpired previous key without enabling connection settings', async () => {
      const previousCredential = 'task3-previous-cert-canary';
      mockAuthenticateEnrollmentToken.mockResolvedValue(undefined);
      mockGetTeamByApiKey.mockResolvedValue({
        _id: { toString: () => '507f1f77bcf86cd799439011' },
        apiKey: 'task3-current-cert-canary',
        previousApiKey: previousCredential,
        previousApiKeyExpiresAt: new Date(Date.now() + 60_000),
        collectorAuthenticationEnforced: true,
      });
      mockFindAgentBinding.mockResolvedValue({
        team: { toString: () => '507f1f77bcf86cd799439011' },
        role: 'edge',
      });
      mockGetAgentForTeam.mockResolvedValue({
        instanceUid: Buffer.from('00112233445566778899aabbccddeeff', 'hex'),
        capabilities: 0x100,
        team: '507f1f77bcf86cd799439011',
        role: 'edge',
        labels: {},
        lastSeen: new Date(),
      });
      const response = responseFor();

      await opampController.handleOpampMessage(
        requestFor(previousCredential, encodeMessage({ capabilities: 0x100 })),
        response,
      );

      expect(
        ServerToAgent.toObject(
          decodeResponsePayload(response.send.mock.calls[0][0]),
        ).connectionSettings == null,
      ).toBe(true);
      expect(mockCounterAdds.get(AUTHENTICATED_CREDENTIALS)).toEqual([
        [1, { credential_class: 'previous' }],
      ]);
    });

    it('counts a bounded refusal when the reported inventory lacks a required component', async () => {
      const instanceUid = Buffer.from(
        '00112233445566778899aabbccddeeff',
        'hex',
      );
      mockProcessAgentStatus.mockResolvedValueOnce({
        instanceUid,
        sequenceNum: 1,
        capabilities: 0x4002,
        team: '507f1f77bcf86cd799439011',
        role: 'gateway',
        labels: {},
        lastSeen: new Date(),
        componentInventory: {
          receivers: ['fluentforward', 'nop', 'otlp', 'prometheus'],
          processors: ['batch', 'memory_limiter'],
          exporters: ['clickhouse', 'debug', 'nop', 'otlphttp'],
          extensions: ['bearertokenauth'],
          connectors: ['routing'],
          hash: 'cc'.repeat(32),
          reportedAt: new Date(),
        },
      });
      mockListPipelines.mockResolvedValueOnce([
        {
          id: '507f1f77bcf86cd799439012',
          createdAt: new Date(),
          updatedAt: new Date(),
          schemaVersion: 1,
          version: 1,
          name: 'Missing syslog',
          enabled: true,
          target: { role: 'gateway' },
          sources: [
            {
              name: 'syslog-in',
              kind: 'syslog',
              protocol: 'tcp',
              format: 'rfc5424',
              listenPort: 5514,
            },
          ],
          processors: [{ preset: 'batch-memory' }],
          routes: [{ from: 'syslog-in', to: 'primary' }],
          destinations: [{ name: 'primary', kind: 'clickhouse-team' }],
        },
      ]);
      const response = responseFor();

      await opampController.handleOpampMessage(
        requestFor(
          'valid-key',
          encodeAvailableComponentsMessage({ fullMap: false, hashByte: 0xcc }),
        ),
        response,
      );

      expect(mockSetLastPipelineRefusal).toHaveBeenCalledWith(
        instanceUid,
        '507f1f77bcf86cd799439011',
        expect.objectContaining({
          reason: 'missing_components',
          missing: ['clicksec_guard', 'file_storage', 'syslog', 'transform'],
          pipelineIds: ['507f1f77bcf86cd799439012'],
        }),
      );
      expect(response.status).toHaveBeenCalledWith(500);
      expect(mockSetOfferedConfig).not.toHaveBeenCalled();
      expect(mockCounterAdds.get(PIPELINE_REFUSALS)).toContainEqual([
        1,
        { reason: 'missing_components' },
      ]);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'missing_components' }),
        'Refused OpAMP pipeline delivery',
      );
    });
  });

  describe('lifecycle custom messages', () => {
    it('authenticates the exact gateway before accepting a receipt and advertises one pending instruction', async () => {
      mockNextLifecycleInstruction.mockResolvedValueOnce({
        capability: 'io.clicksec.lifecycle.v1',
        type: 'switch-instruction',
        data: Buffer.from('instruction'),
      });
      const response = responseFor();

      await opampController.handleOpampMessage(
        requestFor('valid-key', encodeLifecycleMessage()),
        response,
      );

      expect(mockAcceptLifecycleReceipt).toHaveBeenCalledWith(
        {
          teamId: '507f1f77bcf86cd799439011',
          gatewayId: 'gateway-a',
          incarnation: 'incarnation-a',
        },
        expect.objectContaining({
          capability: 'io.clicksec.lifecycle.v1',
          type: 'switch-receipt',
          data: Buffer.from('receipt'),
        }),
      );
      expect(mockNextLifecycleInstruction).toHaveBeenCalledWith({
        teamId: '507f1f77bcf86cd799439011',
        gatewayId: 'gateway-a',
        incarnation: 'incarnation-a',
      });
      const decoded = ServerToAgent.toObject(
        decodeResponsePayload(response.send.mock.calls[0][0]),
        { bytes: Buffer },
      );
      expect(decoded.customCapabilities.capabilities).toContain(
        'io.clicksec.lifecycle.v1',
      );
      expect(decoded.customMessage).toEqual({
        capability: 'io.clicksec.lifecycle.v1',
        type: 'switch-instruction',
        data: Buffer.from('instruction'),
      });
    });

    it('does not publish a wire or lifecycle offer when the enrollment fence refuses it', async () => {
      mockProcessAgentStatus.mockResolvedValueOnce({
        instanceUid: Buffer.from('00112233445566778899aabbccddeeff', 'hex'),
        enrollmentId: 'ab'.repeat(12),
        sequenceNum: 3,
        capabilities: 2,
        team: '507f1f77bcf86cd799439011',
        role: 'gateway',
        lastSeen: new Date(),
        labels: {
          'gateway-id': 'gateway-a',
          'gateway-incarnation': 'incarnation-a',
        },
      });
      mockSetOfferedConfig.mockRejectedValueOnce(
        new AgentOfferSupersededError(),
      );
      const response = responseFor();
      await opampController.handleOpampMessage(
        requestFor(
          'valid-key',
          encodeMessage({ role: 'gateway', capabilities: 2 }),
        ),
        response,
      );
      expect(response.status).toHaveBeenCalledWith(500);
      expect(response.send).toHaveBeenCalledWith('Internal Server Error');
      expect(response.send).toHaveBeenCalledTimes(1);
      expect(mockCounterAdds.get(CONFIG_OFFERS)).toContainEqual([
        1,
        { outcome: 'superseded' },
      ]);
      expect(mockSpan.setAttribute).toHaveBeenCalledWith(
        'opamp.remote_config.offer_outcome',
        'superseded',
      );
      expect(mockRecordLifecycleConfigOffer).not.toHaveBeenCalled();
    });

    it('offers the provisional candidate and accepts only the reported applied hash', async () => {
      const instanceUid = Buffer.from(
        '00112233445566778899aabbccddeeff',
        'hex',
      );
      mockProcessAgentStatus.mockResolvedValueOnce({
        instanceUid,
        enrollmentId: 'ab'.repeat(12),
        sequenceNum: 3,
        capabilities: 0x4002,
        team: '507f1f77bcf86cd799439011',
        role: 'gateway',
        labels: {
          'gateway-id': 'gateway-a',
          'gateway-incarnation': 'incarnation-a',
        },
        lastSeen: new Date(),
        remoteConfigStatus: {
          status: 'APPLIED',
          lastRemoteConfigHash: Buffer.from('ab'.repeat(32), 'hex'),
        },
      });
      const response = responseFor();

      await opampController.handleOpampMessage(
        requestFor(
          'valid-key',
          encodeMessage({ role: 'gateway', capabilities: 0x4002 }),
        ),
        response,
      );

      expect(mockRecordLifecycleConfigApplied).toHaveBeenCalledWith({
        teamId: '507f1f77bcf86cd799439011',
        gatewayId: 'gateway-a',
        incarnation: 'incarnation-a',
        configHash: 'ab'.repeat(32),
      });
      expect(mockOverlayLifecycleCandidatePipelines).toHaveBeenCalledWith(
        '507f1f77bcf86cd799439011',
        'gateway',
        [],
      );
      const decoded = ServerToAgent.toObject(
        decodeResponsePayload(response.send.mock.calls[0][0]),
      );
      expect(mockRecordLifecycleConfigOffer).toHaveBeenCalledWith({
        teamId: '507f1f77bcf86cd799439011',
        gatewayId: 'gateway-a',
        incarnation: 'incarnation-a',
        configHash: Buffer.from(decoded.remoteConfig.configHash).toString(
          'hex',
        ),
      });
    });
    it('offers a provisional candidate on a managed gateway', async () => {
      const persisted = pipelineWith(clickhouseDestination, 'gateway');
      const candidate = {
        ...persisted,
        definition: { ...persisted.definition, version: 2 },
      };
      const writer = {
        teamId,
        endpoint: 'tcp://owned-clickhouse:9000',
        database: 'clicksec_owned',
        username: 'owned_writer',
        password: 'fixture-private-writer',
      };
      mockIsManagedWriterConfigured.mockReturnValue(true);
      mockGetManagedWriterBinding.mockResolvedValue(writer);
      mockListPipelines.mockResolvedValueOnce([
        { id: persisted.id, ...persisted.definition },
      ]);
      mockOverlayLifecycleCandidatePipelines.mockResolvedValueOnce([candidate]);
      const response = await offerPipeline(candidate, 'gateway', writer);
      expect(mockSetOfferedConfig).toHaveBeenCalled();
      expect(mockRecordLifecycleConfigOffer).toHaveBeenCalled();
      expect(response.status).not.toHaveBeenCalledWith(500);
    });
  });

  describe('lake-firehose destinations', () => {
    it.each(['edge', 'gateway'] as const)(
      'loads a stored pipeline but refuses to send it to a %s collector',
      async role => {
        const pipeline = pipelineWith(lakeDestination, role);
        mockListPipelines.mockResolvedValueOnce([
          { id: pipeline.id, ...pipeline.definition },
        ]);
        const response = await offerPipeline(pipeline, role);
        expect(response.status).toHaveBeenCalledWith(500);
        expect(response.send).toHaveBeenCalledTimes(1);
        expect(response.send).toHaveBeenCalledWith('Internal Server Error');
        expect(mockSetOfferedConfig).not.toHaveBeenCalled();
        expect(mockRecordLifecycleConfigOffer).not.toHaveBeenCalled();
        expect(mockCounterAdds.get(PIPELINE_REFUSALS)).toContainEqual([
          1,
          { reason: 'lake_firehose_unavailable' },
        ]);
        expect(mockLogger.error).toHaveBeenCalledWith(
          {
            err: expect.objectContaining({
              message: expect.stringContaining(
                'lake-firehose destination, which is not available',
              ),
            }),
          },
          'Error handling OpAMP message',
        );
      },
    );

    // This is why the safe-change workflow refuses to start for such a pipeline.
    it('cannot pass a safe-change instruction to a gateway either', async () => {
      const instruction = {
        capability: 'io.clicksec.lifecycle.v1',
        type: 'quiesce',
        data: Buffer.from('waiting'),
      };
      for (const [destination, reachesGateway] of [
        [lakeDestination, false],
        [clickhouseDestination, true],
      ] as const) {
        mockNextLifecycleInstruction.mockResolvedValueOnce(instruction);
        const pipeline = pipelineWith(destination, 'gateway');
        mockListPipelines.mockResolvedValueOnce([
          { id: pipeline.id, ...pipeline.definition },
        ]);
        const response = await offerPipeline(pipeline, 'gateway');
        const [reply] = jest.mocked(response.send).mock.calls[0];
        expect(Buffer.isBuffer(reply) && reply.includes('waiting')).toBe(
          reachesGateway,
        );
      }
    });

    it.each(['edge', 'gateway'] as const)(
      'still sends an ordinary pipeline to a %s collector',
      async role => {
        const pipeline = pipelineWith(clickhouseDestination, role);
        mockListPipelines.mockResolvedValueOnce([
          { id: pipeline.id, ...pipeline.definition },
        ]);
        const response = await offerPipeline(pipeline, role);
        expect(response.status).not.toHaveBeenCalledWith(500);
        expect(mockSetOfferedConfig).toHaveBeenCalled();
      },
    );
  });

  describe('buildOtelCollectorConfig datadog receiver', () => {
    it('omits the datadog receiver when the flag is off (default)', () => {
      configState.ENABLE_DATADOG_RECEIVER = false;

      const cfg = buildOtelCollectorConfig(null);

      expect(cfg.receivers.datadog).toBeUndefined();
      expect(cfg.service.pipelines.traces.receivers).not.toContain('datadog');
      expect(cfg.service.pipelines.metrics.receivers).not.toContain('datadog');
      expect(cfg.service.pipelines['logs/in'].receivers).not.toContain(
        'datadog',
      );
    });

    it('attaches the datadog receiver to the traces, metrics, and logs pipelines when the flag is on', () => {
      configState.ENABLE_DATADOG_RECEIVER = true;

      const cfg = buildOtelCollectorConfig(null);

      expect(cfg.receivers.datadog).toMatchObject({
        endpoint: '0.0.0.0:8126',
        read_timeout: '60s',
      });
      // The single DD receiver serves all three signals; attach it to each.
      expect(cfg.service.pipelines.traces.receivers).toContain('datadog');
      expect(cfg.service.pipelines.metrics.receivers).toContain('datadog');
      expect(cfg.service.pipelines['logs/in'].receivers).toContain('datadog');
    });

    it('leaves the datadog receiver unauthenticated when no team API keys exist', () => {
      configState.ENABLE_DATADOG_RECEIVER = true;

      const cfg = buildOtelCollectorConfig(null);

      // No API keys -> no auth wiring, mirroring otlp/hyperdx.
      expect(cfg.receivers.datadog?.auth).toBeUndefined();
      expect(cfg.extensions['bearertokenauth/datadog']).toBeUndefined();
      expect(cfg.service.extensions).not.toContain('bearertokenauth/datadog');
    });

    it('leaves the datadog receiver unauthenticated when collector authentication is not enforced', () => {
      configState.ENABLE_DATADOG_RECEIVER = true;

      const cfg = buildOtelCollectorConfig({
        apiKey: 'k1',
        collectorAuthenticationEnforced: false,
      });

      // Keys exist but auth is not enforced -> no auth wiring, mirroring
      // otlp/hyperdx.
      expect(cfg.receivers.datadog?.auth).toBeUndefined();
      expect(cfg.extensions['bearertokenauth/datadog']).toBeUndefined();
      expect(cfg.service.extensions).not.toContain('bearertokenauth/datadog');
    });

    it('authenticates the datadog receiver with team API keys via the DD-API-KEY header', () => {
      configState.ENABLE_DATADOG_RECEIVER = true;

      const cfg = buildOtelCollectorConfig({
        apiKey: 'k1',
        collectorAuthenticationEnforced: true,
      });

      // Bearer-token extension keyed on DD-API-KEY with the team API keys.
      expect(cfg.extensions['bearertokenauth/datadog']).toEqual({
        header: 'DD-API-KEY',
        scheme: '',
        tokens: ['k1'],
      });
      // Receiver references the authenticator and the extension is enabled.
      expect(cfg.receivers.datadog?.auth).toEqual({
        authenticator: 'bearertokenauth/datadog',
      });
      expect(cfg.service.extensions).toContain('bearertokenauth/datadog');
      // The otlp/hyperdx auth extension stays intact alongside it.
      expect(cfg.service.extensions).toContain('bearertokenauth/hyperdx');
    });

    it('renders exactly one enforced team key', () => {
      const cfg = buildOtelCollectorConfig({
        apiKey: 'only-team-key',
        collectorAuthenticationEnforced: true,
      });

      expect(cfg.extensions['bearertokenauth/hyperdx']).toEqual({
        scheme: '',
        tokens: ['only-team-key'],
      });
      expect(JSON.stringify(cfg).includes('another-team-key')).toBe(false);
    });

    it('renders no Mongo key for a null team', () => {
      const cfg = buildOtelCollectorConfig(null);

      expect(JSON.stringify(cfg).includes('mongo-team-key')).toBe(false);
      expect(cfg.extensions['bearertokenauth/hyperdx']).toBeUndefined();
    });

    it('honors the passed team enforcement flag independently', () => {
      const enforced = buildOtelCollectorConfig({
        apiKey: 'enforced-key',
        collectorAuthenticationEnforced: true,
      });
      const open = buildOtelCollectorConfig({
        apiKey: 'open-key',
        collectorAuthenticationEnforced: false,
      });

      expect(enforced.receivers['otlp/hyperdx']?.protocols.grpc.auth).toEqual({
        authenticator: 'bearertokenauth/hyperdx',
      });
      expect(
        open.receivers['otlp/hyperdx']?.protocols.grpc.auth,
      ).toBeUndefined();
    });
  });
});
