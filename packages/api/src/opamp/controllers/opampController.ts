import * as config from '@/config';
import { listPipelines } from '@/controllers/pipelines';
import {
  authenticateEnrollmentToken,
  getTeamByApiKey,
  markEnrollmentTokenUsed,
} from '@/controllers/team';
import { admitAgentCertificate } from '@/fleet/agentConnection';
import { isAgentHealthCurrent } from '@/fleet/agentStatus';
import { getConnectionConfig } from '@/fleet/connectionConfig';
import { buildAgentConnectionOffer } from '@/fleet/connectionOffers';
import { nativeClientFingerprint } from '@/fleet/connectionServer';
import type { FleetConfigContent } from '@/fleet/fleetConfigSchema';
import { getOrCreateFleetConfig } from '@/fleet/fleetConfigService';
import { isRolloutMember } from '@/fleet/rolloutMembership';
import {
  getRolloutDeliveryVersion,
  resolveFleetConfigVersion,
} from '@/fleet/rolloutService';
import {
  recordLifecycleConfigApplied,
  recordLifecycleConfigOffer,
} from '@/lifecycle/pipelineLifecycleCoordinator';
import { overlayLifecycleCandidatePipelines } from '@/lifecycle/pipelineLifecycleOverlay';
import { AgentModel } from '@/models/agent';
import type { ITeam } from '@/models/team';
import Team from '@/models/team';
import type {
  Agent,
  PipelineRefusal,
  PipelineRefusalReason,
} from '@/opamp/models/agent';
import { agentService } from '@/opamp/services/agentService';
import * as agentStore from '@/opamp/services/agentStore';
import { lifecycleReceiptBridge } from '@/opamp/services/lifecycleReceiptService';
import {
  availableComponentsHash,
  decodeAgentCapabilities,
  getAgentAttribute,
  remoteConfigStatusName,
  sanitizeAgentLabels,
  sanitizeAvailableComponents,
  toSafeNumber,
  truncateAttr,
} from '@/opamp/utils/agentTelemetry';
import {
  createRemoteConfig,
  decodeAgentToServer,
  encodeServerToAgent,
  REPORT_AVAILABLE_COMPONENTS_FLAG,
  REPORT_FULL_STATE_FLAG,
  serverCapabilities,
} from '@/opamp/utils/protobuf';
import type { CollectorWriter } from '@/pipelines/baseline';
import {
  type AgentRole,
  compileCollectorConfig,
  type CompiledCollectorConfig,
  type PipelineCompilerInput,
} from '@/pipelines/compiler';
import {
  deriveRequiredComponents,
  type RequiredComponents,
  stableSerialize,
} from '@/pipelines/compilerConfig';
import {
  assertConfigHasNoLakeFirehose,
  LakeFirehoseUnavailableError,
} from '@/pipelines/lakeFirehoseAvailability';
import {
  assertManagedConfigContract,
  ManagedConfigConflictError,
} from '@/pipelines/managedConfigContract';
import {
  getClicksecManagedWriterBinding,
  isClicksecManagedWriterConfigured,
  ManagedWriterBindingError,
} from '@/services/clicksecManagedWriterBinding';
import {
  getCounter,
  setBusinessContext,
  SpanKind,
  SpanStatusCode,
  withSpan,
} from '@/utils/instrumentation';
import logger from '@/utils/logger';

// OTel resource keys from the agent's AgentDescription that we surface as span
// attributes, so a single trace can be sliced by collector version, OS, etc.
const AGENT_DESCRIPTION_SPAN_ATTRS: ReadonlyArray<readonly [string, string]> = [
  ['opamp.agent.service_name', 'service.name'],
  ['opamp.agent.service_version', 'service.version'],
  ['opamp.agent.os_type', 'os.type'],
  ['opamp.agent.host_arch', 'host.arch'],
];

type DecodedAgentToServer = ReturnType<typeof decodeAgentToServer> & {
  instanceUid?: Buffer;
  sequenceNum?: unknown;
  health?: {
    healthy?: unknown;
    lastError?: unknown;
    status?: unknown;
    startTimeUnixNano?: unknown;
  };
  agentDescription?: Agent['agentDescription'];
  capabilities?: unknown;
  remoteConfigStatus?: Agent['remoteConfigStatus'];
  availableComponents?: Parameters<typeof sanitizeAvailableComponents>[0];
  customMessage?: {
    capability?: string;
    type?: string;
    data?: Buffer | Uint8Array;
  };
  connectionSettingsRequest?: {
    opamp?: { certificateRequest?: { csr?: Buffer } };
  };
};

const hasDecodedAgentFields = (
  message: ReturnType<typeof decodeAgentToServer>,
): message is DecodedAgentToServer => typeof message === 'object';

// OpAMP messages come from collector agents, not authenticated users, so there
// is no team/user context to attach. We instead track delivery outcomes with a
// low-cardinality `outcome` enum (see agent_docs/observability.md).
const opampMessagesCounter = getCounter('hyperdx.opamp.messages', {
  description:
    'Count of OpAMP AgentToServer messages handled, labeled by outcome (processed, unsupported_media_type, error).',
});
const opampRemoteConfigsCounter = getCounter('hyperdx.opamp.remote_configs', {
  description:
    'Count of OpAMP remote collector configs sent back to agents in a ServerToAgent response.',
});
const opampRemoteConfigOffersCounter = getCounter(
  'hyperdx.opamp.remote_config_offers',
  {
    description:
      'Count of durable OpAMP remote config offer observations, labeled by bounded outcome (changed, unchanged, superseded).',
  },
);
const opampHealthProofRequestsCounter = getCounter(
  'hyperdx.opamp.health_proof_requests',
  {
    description:
      'Count of full-state requests for Collector health proof, labeled by bounded reason (offer_changed, missing, expired).',
  },
);
const opampEnrollmentsCounter = getCounter('hyperdx.opamp.enrollments', {
  description:
    'Count of OpAMP enrollment attempts, labeled by bounded outcome (enrolled, invalid_credential, missing_credential, team_mismatch, invalid_role).',
});
const opampPipelineRefusalsCounter = getCounter(
  'hyperdx.opamp.pipeline_refusals',
  {
    description:
      'Count of refused OpAMP pipeline deliveries, labeled by bounded reason.',
  },
);
const opampAuthenticatedCredentialsCounter = getCounter(
  'hyperdx.opamp.authenticated_credentials',
  {
    description:
      'Count of authenticated OpAMP requests, labeled by bounded credential class.',
  },
);

type PresentedCredentialClass = 'enrollment' | 'previous' | 'current';

const classifyPresentedCredential = ({
  admittedEnrollmentToken,
  credential,
  currentApiKey,
}: {
  admittedEnrollmentToken: boolean;
  credential: string | undefined;
  currentApiKey: string | undefined;
}): PresentedCredentialClass => {
  if (admittedEnrollmentToken) return 'enrollment';
  return credential != null && credential === currentApiKey
    ? 'current'
    : 'previous';
};

export const parseOpampAuthorization = (
  authorization: string | undefined,
): string | undefined => {
  if (authorization == null) return undefined;
  const value = authorization.trim();
  const bearer = /^Bearer\s+/i.exec(value);
  return (bearer ? value.slice(bearer[0].length) : value) || undefined;
};

const envKeyConfigEnabled = () =>
  (config.IS_ALL_IN_ONE_IMAGE || config.IS_LOCAL_APP_MODE || config.IS_DEV) &&
  Boolean(config.INGESTION_API_KEY);

type ComponentInventory = Partial<{
  [Category in keyof RequiredComponents]: readonly string[];
}>;

export const missingComponents = (
  required: RequiredComponents,
  inventory: ComponentInventory | null | undefined,
): string[] => {
  const missing = new Set<string>();
  const byCategory = [
    [required.receivers, inventory?.receivers ?? []],
    [required.processors, inventory?.processors ?? []],
    [required.exporters, inventory?.exporters ?? []],
    [required.extensions, inventory?.extensions ?? []],
    [required.connectors, inventory?.connectors ?? []],
  ];
  for (const [requiredComponents, availableComponents] of byCategory) {
    const available = new Set(availableComponents);
    for (const component of requiredComponents) {
      if (!available.has(component)) missing.add(component);
    }
  }
  return [...missing].sort();
};

const inventoryRefusalReason = (
  agent: Agent,
  reportedHash: string | undefined,
): PipelineRefusalReason | undefined => {
  if (agent.componentInventoryUnknownReason === 'oversized_report') {
    return 'oversized_report';
  }
  if (!agent.componentInventory) return 'inventory_unknown';
  if (reportedHash != null && agent.componentInventory.hash !== reportedHash) {
    return 'inventory_stale';
  }
  return undefined;
};

type ConfigTeam =
  | (Pick<
      ITeam,
      | 'apiKey'
      | 'collectorAuthenticationEnforced'
      | 'previousApiKey'
      | 'previousApiKeyExpiresAt'
    > & { _id?: { toString(): string } })
  | null;

const compileCurrentCollectorConfig = (
  team: ConfigTeam,
  pipelines: PipelineCompilerInput[] = [],
  targetRole: AgentRole = 'edge',
  writer?: CollectorWriter,
) => {
  const previousApiKey =
    team?.previousApiKey != null &&
    team.previousApiKeyExpiresAt != null &&
    team.previousApiKeyExpiresAt > new Date()
      ? team.previousApiKey
      : undefined;
  return compileCollectorConfig({
    team:
      team == null
        ? null
        : {
            ...(team._id == null ? {} : { id: team._id.toString() }),
            apiKey: team.apiKey,
            collectorAuthenticationEnforced:
              team.collectorAuthenticationEnforced,
          },
    flags: {
      isAllInOneImage: config.IS_ALL_IN_ONE_IMAGE,
      isLocalAppMode: config.IS_LOCAL_APP_MODE,
      isDev: config.IS_DEV || previousApiKey != null,
      ingestionApiKey: previousApiKey ?? config.INGESTION_API_KEY,
      isPromqlEnabled: config.IS_PROMQL_ENABLED,
      enableDatadogReceiver: config.ENABLE_DATADOG_RECEIVER,
      targetRole,
    },
    writer,
    pipelines,
    mode: 'delivery',
  });
};

const loadTeamPipelines = async (
  teamId: string,
  role: AgentRole,
): Promise<PipelineCompilerInput[]> => {
  const current = (await listPipelines(teamId))
    .filter(pipeline => pipeline.enabled && pipeline.target.role === role)
    .map(
      ({
        id,
        createdAt: _createdAt,
        updatedAt: _updatedAt,
        ...definition
      }) => ({
        id,
        definition,
      }),
    );
  return current;
};

const isConfigObject = (value: unknown): value is Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value);

const applyFleetSnapshotValue = (
  baseline: unknown,
  snapshot: unknown,
): unknown => {
  if (!isConfigObject(snapshot)) return structuredClone(snapshot);
  const baselineObject = isConfigObject(baseline) ? baseline : {};
  const baselineEntries = new Map(Object.entries(baselineObject));
  const snapshotEntries = new Map(Object.entries(snapshot));
  const keys = new Set([...baselineEntries.keys(), ...snapshotEntries.keys()]);
  return Object.fromEntries(
    [...keys].map(key => [
      key,
      snapshotEntries.has(key)
        ? applyFleetSnapshotValue(
            baselineEntries.get(key),
            snapshotEntries.get(key),
          )
        : structuredClone(baselineEntries.get(key)),
    ]),
  );
};

const applyFleetConfigSnapshot = (
  compiled: CompiledCollectorConfig,
  snapshot: FleetConfigContent,
): CompiledCollectorConfig => {
  const runtimeSnapshot = structuredClone(snapshot);
  delete runtimeSnapshot.image;
  const merged = applyFleetSnapshotValue(compiled.config, runtimeSnapshot);
  if (!isConfigObject(merged)) {
    throw new Error('Fleet config snapshot did not produce an object');
  }
  const config = Object.assign(structuredClone(compiled.config), merged);
  assertManagedConfigContract(compiled.config, config);
  return {
    ...compiled,
    config,
    serializedConfig: stableSerialize(config),
    requiredComponents: deriveRequiredComponents(config),
  };
};

export const buildOtelCollectorConfig = (team: ConfigTeam) =>
  compileCurrentCollectorConfig(team).config;

type OpampHttpRequest = {
  body: Buffer;
  socket?: unknown;
  get(name: string): string | undefined;
};

type OpampHttpResponse = {
  status(code: number): OpampHttpResponse;
  send(body: string | Buffer): unknown;
  setHeader(name: string, value: string): unknown;
};

export class OpampController {
  /**
   * Handle an OpAMP message from an agent
   */
  public async handleOpampMessage(
    req: OpampHttpRequest,
    res: OpampHttpResponse,
  ): Promise<void> {
    return withSpan(
      'opamp.handle_message',
      async span => {
        try {
          let clientFingerprint: string | undefined;
          try {
            clientFingerprint = nativeClientFingerprint(req.socket);
          } catch {
            opampMessagesCounter.add(1, { outcome: 'processed' });
            res.status(401).send('Unauthorized');
            return;
          }
          // Check content type
          const contentType = req.get('Content-Type');
          if (contentType !== 'application/x-protobuf') {
            opampMessagesCounter.add(1, { outcome: 'unsupported_media_type' });
            span.setStatus({ code: SpanStatusCode.OK });
            res
              .status(415)
              .send(
                'Unsupported Media Type: Content-Type must be application/x-protobuf',
              );
            return;
          }

          if (Buffer.isBuffer(req.body)) {
            span.setAttribute('opamp.request.body_size_bytes', req.body.length);
          }

          // protobufjs exposes decoded fields dynamically on a generic Message.
          // Keep the local shape narrow while preserving its decoded payload.
          const decodedAgentToServer = decodeAgentToServer(req.body);
          if (!hasDecodedAgentFields(decodedAgentToServer)) {
            throw new Error('Decoded AgentToServer message is invalid');
          }
          const agentToServer = decodedAgentToServer;
          if (!Buffer.isBuffer(agentToServer.instanceUid)) {
            throw new Error('AgentToServer instance UID is invalid');
          }
          const csr =
            agentToServer.connectionSettingsRequest?.opamp?.certificateRequest
              ?.csr;
          if (
            csr != null &&
            (!Buffer.isBuffer(csr) || csr.length === 0 || csr.length > 16_384)
          ) {
            res.status(400).send('Invalid CSR');
            return;
          }
          logger.debug(
            `Received message from agent: ${agentToServer.instanceUid?.toString(
              'hex',
            )}`,
          );

          // instanceUid is the OpAMP correlation key — high-cardinality, so it
          // belongs on the span (not a metric) to pin a trace to one agent.
          span.setAttribute(
            'opamp.agent.instance_uid',
            agentToServer.instanceUid?.toString('hex') ?? 'unknown',
          );
          // sequenceNum is a uint64 — decodes to a Long, not a number.
          const sequenceNum = toSafeNumber(agentToServer.sequenceNum);
          if (sequenceNum != null) {
            span.setAttribute('opamp.agent.sequence_num', sequenceNum);
          }

          // Trace this message's health, even when the persisted health is
          // unchanged by a delta-only report.
          const health = agentToServer.health;
          if (health) {
            if (typeof health.healthy === 'boolean') {
              span.setAttribute('opamp.agent.healthy', health.healthy);
            }
            if (health.lastError) {
              span.setAttribute(
                'opamp.agent.health_last_error',
                truncateAttr(String(health.lastError)),
              );
            }
            if (health.status) {
              span.setAttribute(
                'opamp.agent.health_status',
                truncateAttr(String(health.status)),
              );
            }
            const startNano = toSafeNumber(health.startTimeUnixNano);
            if (startNano && startNano > 0) {
              span.setAttribute(
                'opamp.agent.uptime_ms',
                Math.max(0, Math.round(Date.now() - startNano / 1e6)),
              );
            }
          }

          const authorization = req.get('Authorization');
          const credential = parseOpampAuthorization(authorization);
          const instanceUid = agentToServer.instanceUid?.toString('hex') ?? '';
          let agent: Agent | undefined;
          let enrolled = false;
          let enrolledTeam: ConfigTeam = null;

          span.setAttribute('opamp.agent.enrolled', false);
          if (authorization == null) {
            opampEnrollmentsCounter.add(1, {
              outcome: 'missing_credential',
            });
            const connectionPolicy = await getConnectionConfig();
            if (
              !envKeyConfigEnabled() ||
              connectionPolicy?.version === 2 ||
              connectionPolicy?.issuer
            ) {
              logger.warn(
                { instanceUid },
                'Rejected OpAMP agent without a credential',
              );
              opampMessagesCounter.add(1, { outcome: 'processed' });
              span.setStatus({ code: SpanStatusCode.OK });
              res.status(401).send('Unauthorized');
              return;
            }
          } else {
            const nonIdentifyingAttributes =
              agentToServer.agentDescription?.nonIdentifyingAttributes;
            const suppliedRole = getAgentAttribute(
              nonIdentifyingAttributes,
              'clicksec.agent.role',
            );
            const enrollmentToken = credential
              ? await authenticateEnrollmentToken(
                  credential,
                  instanceUid,
                  suppliedRole,
                )
              : undefined;
            const team = enrollmentToken
              ? await Team.findById(enrollmentToken.team)
              : credential
                ? await getTeamByApiKey(credential)
                : undefined;
            if (!team) {
              opampEnrollmentsCounter.add(1, {
                outcome: 'invalid_credential',
              });
              opampMessagesCounter.add(1, { outcome: 'processed' });
              span.setStatus({ code: SpanStatusCode.OK });
              res.status(401).send('Unauthorized');
              return;
            }

            const teamId = team._id.toString();
            enrolledTeam = team;
            const credentialClass = classifyPresentedCredential({
              admittedEnrollmentToken: enrollmentToken != null,
              credential,
              currentApiKey: team.apiKey,
            });
            setBusinessContext({ teamId });
            span.setAttribute('opamp.agent.team_id', teamId);
            span.setAttribute('opamp.credential.class', credentialClass);
            opampAuthenticatedCredentialsCounter.add(1, {
              credential_class: credentialClass,
            });

            const existingBinding = await AgentModel.findOne(
              { instanceUid },
              { team: 1, role: 1 },
            );
            if (
              existingBinding != null &&
              existingBinding.team.toString() !== teamId
            ) {
              opampEnrollmentsCounter.add(1, { outcome: 'team_mismatch' });
              opampMessagesCounter.add(1, { outcome: 'processed' });
              span.setStatus({ code: SpanStatusCode.OK });
              res.status(401).send('Unauthorized');
              return;
            }
            const existingAgent = existingBinding
              ? await agentService.getAgentForTeam(
                  agentToServer.instanceUid,
                  teamId,
                )
              : undefined;
            if (enrollmentToken == null && existingAgent == null) {
              opampEnrollmentsCounter.add(1, {
                outcome: 'enrollment_token_required',
              });
              opampMessagesCounter.add(1, { outcome: 'processed' });
              span.setStatus({ code: SpanStatusCode.OK });
              res.status(401).send('Unauthorized');
              return;
            }
            const constrainedRole = enrollmentToken?.role;
            const role =
              constrainedRole ??
              (suppliedRole === 'edge' || suppliedRole === 'gateway'
                ? suppliedRole
                : existingAgent?.role);
            if (
              role == null ||
              (existingAgent != null && existingAgent.role !== role) ||
              (enrollmentToken == null &&
                suppliedRole != null &&
                suppliedRole !== existingAgent?.role)
            ) {
              opampEnrollmentsCounter.add(1, { outcome: 'invalid_role' });
              opampMessagesCounter.add(1, { outcome: 'processed' });
              span.setStatus({ code: SpanStatusCode.OK });
              res.status(401).send('Unauthorized');
              return;
            }
            const labels =
              suppliedRole === 'edge' || suppliedRole === 'gateway'
                ? sanitizeAgentLabels(nonIdentifyingAttributes)
                : (existingAgent?.labels ?? {});

            try {
              await admitAgentCertificate({
                teamId,
                instanceUid,
                enrollmentId: existingAgent?.enrollmentId,
                role,
                fingerprint: clientFingerprint,
                enrolledByToken: enrollmentToken != null,
                requireIssuer: existingAgent?.requiresClientCertificate,
                currentAttributes:
                  agentToServer.agentDescription?.nonIdentifyingAttributes,
              });
            } catch {
              opampMessagesCounter.add(1, { outcome: 'processed' });
              res.status(401).send('Unauthorized');
              return;
            }

            try {
              agent = await agentService.processAgentStatus(agentToServer, {
                teamId,
                role,
                labels,
              });
            } catch (error) {
              if (!(error instanceof agentStore.AgentTeamMismatchError)) {
                throw error;
              }
              opampEnrollmentsCounter.add(1, { outcome: 'team_mismatch' });
              logger.warn(
                {
                  instanceUid: error.instanceUid,
                  existingTeamId: error.existingTeamId,
                  requestedTeamId: error.requestedTeamId,
                },
                'Rejected OpAMP agent team rebind',
              );
              opampMessagesCounter.add(1, { outcome: 'processed' });
              span.setStatus({ code: SpanStatusCode.OK });
              res.status(401).send('Unauthorized');
              return;
            }

            if (enrollmentToken != null) {
              await markEnrollmentTokenUsed(teamId, enrollmentToken._id);
            }

            enrolled = true;
            span.setAttribute('opamp.agent.enrolled', true);
            opampEnrollmentsCounter.add(1, { outcome: 'enrolled' });
          }

          const observedAgent: Pick<
            Agent,
            | 'instanceUid'
            | 'capabilities'
            | 'agentDescription'
            | 'remoteConfigStatus'
            | 'effectiveConfigHash'
          > = agent ?? {
            instanceUid: agentToServer.instanceUid,
            capabilities: toSafeNumber(agentToServer.capabilities) ?? 0,
            agentDescription: agentToServer.agentDescription,
            remoteConfigStatus: agentToServer.remoteConfigStatus,
            effectiveConfigHash: undefined,
          };

          // capabilities is a uint64 → decodes to a Long; coerce so the OTel
          // SDK accepts it (a raw Long would be silently dropped).
          const capabilities = toSafeNumber(observedAgent.capabilities);
          if (capabilities != null) {
            span.setAttribute('opamp.agent.capabilities', capabilities);
          }
          const capabilityFlags = decodeAgentCapabilities(
            observedAgent.capabilities,
          );
          if (capabilityFlags.length > 0) {
            span.setAttribute(
              'opamp.agent.capability_flags',
              capabilityFlags.join(','),
            );
          }

          // Flatten a curated subset of the agent's self-description onto the
          // span — these are the dimensions incidents get sliced by.
          const descriptionAttributes = [
            ...(observedAgent.agentDescription?.identifyingAttributes ?? []),
            ...(observedAgent.agentDescription?.nonIdentifyingAttributes ?? []),
          ];
          for (const [spanKey, otelKey] of AGENT_DESCRIPTION_SPAN_ATTRS) {
            const value = getAgentAttribute(descriptionAttributes, otelKey);
            if (value != null) {
              // Description values are agent-supplied; cap the string ones.
              span.setAttribute(
                spanKey,
                typeof value === 'string' ? truncateAttr(value) : value,
              );
            }
          }

          // status is an enum decoded to its raw numeric value; map to a bounded
          // name (see remoteConfigStatusName). The apply-outcome counter lives in
          // the service, where the previous status is available to detect a real
          // transition rather than counting every heartbeat.
          const remoteConfigStatus = remoteConfigStatusName(
            observedAgent.remoteConfigStatus?.status,
          );
          if (remoteConfigStatus) {
            span.setAttribute(
              'opamp.agent.remote_config_status',
              remoteConfigStatus,
            );
          }
          if (observedAgent.remoteConfigStatus?.errorMessage) {
            span.setAttribute(
              'opamp.agent.remote_config_error',
              truncateAttr(observedAgent.remoteConfigStatus.errorMessage),
            );
          }
          // The config the agent last applied — compared against the hash we
          // send below, a mismatch means the agent has not yet converged.
          if (observedAgent.remoteConfigStatus?.lastRemoteConfigHash) {
            span.setAttribute(
              'opamp.agent.last_remote_config_hash',
              observedAgent.remoteConfigStatus.lastRemoteConfigHash.toString(
                'hex',
              ),
            );
          }

          if (agent?.effectiveConfigHash) {
            span.setAttribute('opamp.agent.reports_effective_config', true);
            span.setAttribute(
              'opamp.agent.effective_config.size_bytes',
              agent.effectiveConfigSizeBytes ?? 0,
            );
          }

          // Prepare the response
          const serverToAgent: any = {
            instanceUid: observedAgent.instanceUid,
            capabilities: serverCapabilities,
          };

          if (enrolled && agent?.role === 'gateway') {
            const gatewayId = agent.labels?.['gateway-id'];
            const incarnation = agent.labels?.['gateway-incarnation'];
            const identity =
              gatewayId && incarnation
                ? { teamId: agent.team, gatewayId, incarnation }
                : undefined;
            if (
              identity != null &&
              remoteConfigStatus === 'APPLIED' &&
              observedAgent.remoteConfigStatus?.lastRemoteConfigHash != null
            ) {
              await recordLifecycleConfigApplied({
                ...identity,
                configHash:
                  observedAgent.remoteConfigStatus.lastRemoteConfigHash.toString(
                    'hex',
                  ),
              });
            }
            if (agentToServer.customMessage != null) {
              if (
                identity == null ||
                typeof agentToServer.customMessage.capability !== 'string' ||
                typeof agentToServer.customMessage.type !== 'string' ||
                agentToServer.customMessage.data == null
              ) {
                throw new Error('Lifecycle custom message identity is invalid');
              }
              await lifecycleReceiptBridge.accept(identity, {
                capability: agentToServer.customMessage.capability,
                type: agentToServer.customMessage.type,
                data: Buffer.from(agentToServer.customMessage.data),
              });
            }
            if (identity != null) {
              serverToAgent.customCapabilities = {
                capabilities: ['io.clicksec.lifecycle.v1'],
              };
              const instruction = await lifecycleReceiptBridge.next(identity);
              if (instruction != null) {
                serverToAgent.customMessage = instruction;
              }
            }
          }

          const connection =
            enrolled && agent && enrolledTeam
              ? await buildAgentConnectionOffer({
                  agent,
                  credential,
                  currentCredential: enrolledTeam.apiKey,
                  csr,
                })
              : { supported: false, acceptsCSR: false, offer: undefined };
          span.setAttribute(
            'opamp.connection_settings.supported',
            connection.supported,
          );
          span.setAttribute(
            'opamp.connection_settings.sent',
            !!connection.offer,
          );
          if (connection.supported) serverToAgent.capabilities |= 0x20;
          if (connection.acceptsCSR) serverToAgent.capabilities |= 0x40;
          if (connection.offer)
            serverToAgent.connectionSettings = connection.offer;

          if (enrolled && agent != null) {
            const availableComponents = agentToServer.availableComponents;
            const reportedHash = availableComponentsHash(availableComponents);
            const hasFullMap =
              Object.keys(availableComponents?.components ?? {}).length > 0;
            let requestAvailableComponents = false;

            if (hasFullMap && availableComponents != null) {
              const sanitized =
                sanitizeAvailableComponents(availableComponents);
              if (sanitized.status === 'ok') {
                if (
                  agent.componentInventory?.hash !== sanitized.inventory.hash
                ) {
                  await agentStore.setComponentInventory(
                    agent.instanceUid,
                    agent.team,
                    sanitized.inventory,
                  );
                }
                agent.componentInventory = sanitized.inventory;
                delete agent.componentInventoryUnknownReason;
                delete agent.componentInventoryUnknownHash;
              } else {
                await agentStore.markComponentInventoryOversized(
                  agent.instanceUid,
                  agent.team,
                  sanitized.hash,
                );
                delete agent.componentInventory;
                agent.componentInventoryUnknownReason = 'oversized_report';
                if (sanitized.hash) {
                  agent.componentInventoryUnknownHash = sanitized.hash;
                } else {
                  delete agent.componentInventoryUnknownHash;
                }
                requestAvailableComponents = true;
              }
            } else if (
              agent.componentInventory == null ||
              (reportedHash != null &&
                agent.componentInventory.hash !== reportedHash)
            ) {
              requestAvailableComponents = true;
            }

            if (requestAvailableComponents) {
              serverToAgent.flags = REPORT_AVAILABLE_COMPONENTS_FLAG;
            }
            span.setAttribute(
              'opamp.agent.available_components_requested',
              requestAvailableComponents,
            );
            if (reportedHash) {
              span.setAttribute(
                'opamp.agent.component_inventory_hash_prefix',
                reportedHash.slice(0, 12),
              );
            }
            if (agent.componentInventory) {
              const {
                receivers,
                processors,
                exporters,
                extensions,
                connectors,
              } = agent.componentInventory;
              for (const [category, components] of [
                ['receivers', receivers],
                ['processors', processors],
                ['exporters', exporters],
                ['extensions', extensions],
                ['connectors', connectors],
              ] as const) {
                span.setAttribute(
                  `opamp.agent.component_inventory.${category}_count`,
                  components.length,
                );
              }
            }
          }

          const acceptsRemoteConfig =
            agentService.agentAcceptsRemoteConfig(observedAgent);
          span.setAttribute(
            'opamp.agent.accepts_remote_config',
            acceptsRemoteConfig,
          );
          span.setAttribute('opamp.remote_config.sent', false);

          // Check if we should send a remote configuration
          if (acceptsRemoteConfig && (enrolled || envKeyConfigEnabled())) {
            span.setAttribute('opamp.teams.count', enrolledTeam ? 1 : 0);
            let writer: CollectorWriter | undefined;
            const managedWriter = isClicksecManagedWriterConfigured();
            span.setAttribute('opamp.storage_writer.managed', managedWriter);
            if (managedWriter) {
              if (!enrolled || agent == null) {
                throw new ManagedWriterBindingError();
              }
              writer = await getClicksecManagedWriterBinding(agent.team);
              if (writer == null) throw new ManagedWriterBindingError();
            }
            const fleetConfig =
              enrolled && agent != null
                ? await getOrCreateFleetConfig(agent.team)
                : undefined;
            const configVersion =
              fleetConfig != null && agent != null
                ? fleetConfig.activeRollout == null
                  ? (agent.desiredConfigVersion ??
                    agent.configVersion ??
                    fleetConfig.lastKnownGoodVersion)
                  : getRolloutDeliveryVersion(
                      agent,
                      fleetConfig.activeRollout,
                      fleetConfig.lastKnownGoodVersion,
                    )
                : undefined;
            const fleetConfigContent =
              configVersion != null && agent != null
                ? await resolveFleetConfigVersion(agent.team, configVersion)
                : undefined;
            let compiledConfig = compileCurrentCollectorConfig(
              enrolledTeam,
              [],
              agent?.role ?? 'edge',
              writer,
            );
            if (enrolled && enrolledTeam != null && agent != null) {
              const currentPipelines = await loadTeamPipelines(
                agent.team,
                agent.role,
              );
              const pipelines = await overlayLifecycleCandidatePipelines(
                agent.team,
                agent.role,
                currentPipelines,
              );
              span.setAttribute(
                'opamp.pipelines.candidate_count',
                pipelines.length,
              );
              if (pipelines.length > 0) {
                const candidate = compileCurrentCollectorConfig(
                  enrolledTeam,
                  pipelines,
                  agent.role,
                  writer,
                );
                const reportedHash = availableComponentsHash(
                  agentToServer.availableComponents,
                );
                const inventoryReason = inventoryRefusalReason(
                  agent,
                  reportedHash,
                );
                const missing = inventoryReason
                  ? []
                  : missingComponents(
                      candidate.requiredComponents,
                      agent.componentInventory,
                    );
                span.setAttribute(
                  'opamp.pipelines.missing_component_count',
                  missing.length,
                );
                if (!inventoryReason && missing.length === 0) {
                  compiledConfig = candidate;
                  span.setAttribute('opamp.pipelines.merged', true);
                  if (agent.lastPipelineRefusal) {
                    await agentStore.setLastPipelineRefusal(
                      agent.instanceUid,
                      agent.team,
                      undefined,
                    );
                    delete agent.lastPipelineRefusal;
                  }
                } else {
                  const reason =
                    inventoryReason ?? ('missing_components' as const);
                  const refusal: PipelineRefusal = {
                    reason,
                    ...(missing.length > 0
                      ? { missing: missing.slice(0, 8) }
                      : {}),
                    pipelineIds: pipelines
                      .map(pipeline => pipeline.id)
                      .sort()
                      .slice(0, 16),
                    at: new Date(),
                  };
                  await agentStore.setLastPipelineRefusal(
                    agent.instanceUid,
                    agent.team,
                    refusal,
                  );
                  agent.lastPipelineRefusal = refusal;
                  opampPipelineRefusalsCounter.add(1, { reason });
                  span.setAttribute('opamp.pipelines.merged', false);
                  span.setAttribute('opamp.pipelines.refusal_reason', reason);
                  logger.warn(
                    {
                      teamId: agent.team,
                      instanceUid: agent.instanceUid.toString('hex'),
                      reason,
                      missingComponents: refusal.missing ?? [],
                      pipelineIds: refusal.pipelineIds ?? [],
                    },
                    'Refused OpAMP pipeline delivery',
                  );
                  throw new Error(
                    'Managed pipeline component admission refused',
                  );
                }
              } else if (agent.lastPipelineRefusal) {
                await agentStore.setLastPipelineRefusal(
                  agent.instanceUid,
                  agent.team,
                  undefined,
                );
                delete agent.lastPipelineRefusal;
              }
            }
            const beforeFleetComponents = compiledConfig.requiredComponents;
            if (fleetConfigContent != null) {
              compiledConfig = applyFleetConfigSnapshot(
                compiledConfig,
                fleetConfigContent,
              );
            }

            if (enrolled && agent != null && fleetConfigContent != null) {
              const afterFleet = compiledConfig.requiredComponents;
              const added = (before: string[], after: string[]) =>
                after.filter(component => !before.includes(component));
              const addedComponents = {
                receivers: added(
                  beforeFleetComponents.receivers,
                  afterFleet.receivers,
                ),
                processors: added(
                  beforeFleetComponents.processors,
                  afterFleet.processors,
                ),
                exporters: added(
                  beforeFleetComponents.exporters,
                  afterFleet.exporters,
                ),
                extensions: added(
                  beforeFleetComponents.extensions,
                  afterFleet.extensions,
                ),
                connectors: added(
                  beforeFleetComponents.connectors,
                  afterFleet.connectors,
                ),
              };
              const missing = missingComponents(
                addedComponents,
                agent.componentInventory,
              );
              const inventoryReason = Object.values(addedComponents).some(
                components => components.length > 0,
              )
                ? inventoryRefusalReason(
                    agent,
                    availableComponentsHash(agentToServer.availableComponents),
                  )
                : undefined;
              if (inventoryReason || missing.length > 0) {
                opampPipelineRefusalsCounter.add(1, {
                  reason: inventoryReason ?? 'missing_components',
                });
                span.setAttribute(
                  'opamp.pipelines.missing_component_count',
                  missing.length,
                );
                throw new Error(
                  'Merged fleet configuration component admission refused',
                );
              }
            }

            const rolloutId =
              agent != null &&
              fleetConfig?.activeRollout?.id != null &&
              isRolloutMember(agent, fleetConfig.activeRollout.members)
                ? fleetConfig.activeRollout.id
                : agent?.desiredRolloutId;
            assertConfigHasNoLakeFirehose(compiledConfig.config);
            const remoteConfig = createRemoteConfig(
              new Map([
                ['config.json', Buffer.from(compiledConfig.serializedConfig)],
              ]),
              'application/json',
              rolloutId,
            );

            if (enrolled && agent != null && configVersion != null) {
              const offeredHash = Buffer.from(remoteConfig.configHash).toString(
                'hex',
              );
              const changed = await agentStore.setOfferedConfig(
                agent.instanceUid,
                agent.team,
                {
                  offeredHash,
                  configVersion,
                  offeredAt: new Date(),
                  offeredRolloutId: rolloutId,
                },
                {
                  enrollmentId: agent.enrollmentId,
                  desiredConfigVersion: agent.desiredConfigVersion,
                  desiredRolloutId: agent.desiredRolloutId,
                  offeredRolloutId: agent.offeredRolloutId,
                  offeredHash: agent.offeredHash?.toString('hex'),
                  configVersion: agent.configVersion,
                },
              );
              // OpAMP health reports may be delta-only. Ask for fresh evidence
              // after an offer and when it expires instead of promoting cached
              // APPLIED state to last-known-good without Collector health.
              const activeRollout = fleetConfig?.activeRollout;
              const healthRequiredSince =
                activeRollout != null &&
                isRolloutMember(agent, activeRollout.members)
                  ? activeRollout.at
                  : agent.offeredAt;
              const healthProofCurrent =
                !changed &&
                isAgentHealthCurrent(
                  { ...agent, offeredHash },
                  new Date(),
                  healthRequiredSince ?? new Date(),
                );
              const requestFullState =
                capabilityFlags.includes('ReportsHealth') &&
                capabilityFlags.includes('ReportsRemoteConfig') &&
                !healthProofCurrent &&
                (await agentStore.claimHealthProofRequest(
                  agent.instanceUid,
                  agent.team,
                  {
                    enrollmentId: agent.enrollmentId,
                    desiredConfigVersion: agent.desiredConfigVersion,
                    desiredRolloutId: agent.desiredRolloutId,
                    offeredRolloutId: rolloutId,
                    offeredHash,
                    configVersion,
                  },
                ));
              span.setAttribute(
                'opamp.agent.health_proof_current',
                healthProofCurrent,
              );
              span.setAttribute(
                'opamp.remote_config.full_state_requested',
                requestFullState,
              );
              if (requestFullState) {
                opampHealthProofRequestsCounter.add(1, {
                  reason: changed
                    ? 'offer_changed'
                    : agent.health?.appliedConfigHash !== offeredHash
                      ? 'missing'
                      : 'expired',
                });
                serverToAgent.flags =
                  (serverToAgent.flags ?? 0) | REPORT_FULL_STATE_FLAG;
              }
              opampRemoteConfigOffersCounter.add(1, {
                outcome: changed ? 'changed' : 'unchanged',
              });
              span.setAttribute('opamp.remote_config.offer_changed', changed);
              span.setAttribute(
                'opamp.remote_config.config_version',
                configVersion,
              );
            }
            if (enrolled && agent?.role === 'gateway') {
              const gatewayId = agent.labels?.['gateway-id'];
              const incarnation = agent.labels?.['gateway-incarnation'];
              if (
                gatewayId != null &&
                incarnation != null &&
                remoteConfig.configHash != null
              ) {
                await recordLifecycleConfigOffer({
                  teamId: agent.team,
                  gatewayId,
                  incarnation,
                  configHash: Buffer.from(remoteConfig.configHash).toString(
                    'hex',
                  ),
                });
              }
            }
            serverToAgent.remoteConfig = remoteConfig;
            span.setAttribute('opamp.remote_config.sent', true);
            opampRemoteConfigsCounter.add(1);
            logger.debug(
              `Sending remote config to agent: ${observedAgent.instanceUid.toString(
                'hex',
              )}`,
            );
            if (remoteConfig.configHash) {
              span.setAttribute(
                'opamp.remote_config.hash',
                Buffer.from(remoteConfig.configHash).toString('hex'),
              );
            }
          }

          // Encode and send the response
          const encodedResponse = encodeServerToAgent(serverToAgent);
          span.setAttribute(
            'opamp.response.size_bytes',
            encodedResponse.length,
          );

          opampMessagesCounter.add(1, { outcome: 'processed' });
          span.setStatus({ code: SpanStatusCode.OK });
          res.setHeader('Content-Type', 'application/x-protobuf');
          res.send(encodedResponse);
        } catch (error) {
          if (error instanceof agentStore.AgentOfferSupersededError) {
            opampRemoteConfigOffersCounter.add(1, { outcome: 'superseded' });
            span.setAttribute(
              'opamp.remote_config.offer_outcome',
              'superseded',
            );
          }
          if (error instanceof ManagedConfigConflictError) {
            opampPipelineRefusalsCounter.add(1, {
              reason: 'configuration_conflict',
            });
            span.setAttribute(
              'opamp.pipelines.refusal_reason',
              'configuration_conflict',
            );
          }
          if (error instanceof LakeFirehoseUnavailableError) {
            opampPipelineRefusalsCounter.add(1, {
              reason: 'lake_firehose_unavailable',
            });
            span.setAttribute(
              'opamp.pipelines.refusal_reason',
              'lake_firehose_unavailable',
            );
          }
          opampMessagesCounter.add(1, { outcome: 'error' });
          span.recordException(
            error instanceof Error ? error : new Error(String(error)),
          );
          span.setStatus({
            code: SpanStatusCode.ERROR,
            message: error instanceof Error ? error.message : String(error),
          });
          logger.error({ err: error }, 'Error handling OpAMP message');
          res.status(500).send('Internal Server Error');
        }
      },
      { kind: SpanKind.INTERNAL, recordOkStatus: false },
    );
  }
}

// Create a singleton instance
export const opampController = new OpampController();
