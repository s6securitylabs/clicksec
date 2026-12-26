import { finishCertificateAudit } from '@/fleet/certificateAudit';
import { getConnectionConfig } from '@/fleet/connectionConfig';
import {
  acceptRootRolloverReceipt,
  getRootRolloverAuthority,
  type RootRolloverIdentity,
  withRootRolloverFence,
} from '@/fleet/rootRollover';
import { rootRolloverLeafIssuer } from '@/fleet/rootRolloverPolicy';
import {
  type AgentConnectionIdentity,
  AgentConnectionModel,
} from '@/models/agentConnection';
import type { AgentAttribute } from '@/opamp/models/agent';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';

export type CertificateIdentity = {
  teamId: string;
  enrollmentId?: string;
  instanceUid: string;
  role: string;
};
const connections = getCounter('hyperdx.opamp.client_certificate_admissions', {
  description: 'Owned client certificate admission outcomes.',
});

export function assertConnectionOwner(
  identity: CertificateIdentity,
  record:
    | Pick<
        AgentConnectionIdentity,
        'team' | 'enrollmentId' | 'instanceUid' | 'role'
      >
    | {
        team: { toString(): string };
        enrollmentId: { toString(): string };
        instanceUid: string;
        role: string;
      },
) {
  if (
    record.team.toString() !== identity.teamId ||
    record.enrollmentId.toString() !== identity.enrollmentId ||
    record.instanceUid !== identity.instanceUid ||
    record.role !== identity.role
  )
    throw new Error('OpAMP certificate ownership mismatch');
}

export function isPatchedConnectionAgent(input: {
  capabilities: number;
  attributes?: AgentAttribute[];
}) {
  const versions =
    input.attributes?.filter(
      attribute => attribute.key === 'clicksec.supervisor.connection.version',
    ) ?? [];
  return (
    (input.capabilities & 256) === 256 &&
    versions.length === 1 &&
    Object.keys(versions[0].value).length === 1 &&
    versions[0].value.stringValue === '1'
  );
}

/** Existing bearer/role admission supplies identity; no HTTP header is certificate authority. */
export async function admitAgentCertificate(
  input: CertificateIdentity & {
    fingerprint?: string;
    enrolledByToken: boolean;
    requireIssuer?: boolean;
    /** Only attributes from the current authenticated AgentToServer message. */
    currentAttributes?: AgentAttribute[];
  },
  _attempt = 0,
): Promise<void> {
  const policy = await getConnectionConfig();
  if (!policy || (policy.version === 1 && !policy.issuer)) {
    if (input.requireIssuer)
      throw new Error(
        'Owned certificate enrollment requires its private issuer policy',
      );
    return;
  }
  const authority =
    policy.version === 2 ? await getRootRolloverAuthority(policy) : undefined;
  const identity: RootRolloverIdentity | undefined =
    input.enrollmentId && (input.role === 'edge' || input.role === 'gateway')
      ? {
          teamId: input.teamId,
          enrollmentId: input.enrollmentId,
          instanceUid: input.instanceUid,
          role: input.role,
        }
      : undefined;
  setBusinessContext({
    teamId: input.teamId,
    userId: `agent:${input.instanceUid}`,
  });
  await withRootRolloverFence(
    {
      operation: 'promote',
      identity,
      operationId: authority?.job._id,
      policyDigest: authority?.job.policyDigest,
      stageGeneration: authority?.job.stageGeneration,
      policy: policy.version === 2 ? policy : undefined,
    },
    async ({ session, job }) => {
      const record = await AgentConnectionModel.findOne({
        team: input.teamId,
        instanceUid: input.instanceUid,
      })
        .session(session)
        .lean();
      if (!record) {
        if (job?.state === 'active')
          throw new Error(
            'New certificate enrollment refused during frozen root rollover',
          );
        if (
          await AgentConnectionModel.exists({
            instanceUid: input.instanceUid,
          }).session(session)
        )
          throw new Error('OpAMP certificate ownership mismatch');
        if (input.fingerprint || !input.enrolledByToken)
          throw new Error('OpAMP client certificate is not bound');
        return;
      }
      assertConnectionOwner(input, record);
      if (record.revokedAt || record.revocation)
        throw new Error(
          'OpAMP client certificate enrollment revoked or requires reconciliation',
        );
      const pending = record.pending;
      const candidate =
        input.fingerprint && pending?.fingerprint === input.fingerprint
          ? pending
          : record.active;
      if (!input.fingerprint && !record.active && input.enrolledByToken) return;
      if (
        !input.fingerprint ||
        !candidate?.certificate ||
        candidate.fingerprint !== input.fingerprint ||
        !candidate.expiresAt ||
        candidate.expiresAt <= new Date()
      )
        throw new Error('OpAMP requires its current owned client certificate');
      if (authority && job) {
        if (
          job.stage === 'retire' &&
          candidate.issuerGeneration !== job.issuerGenerations.next
        )
          throw new Error('Retired client root refused');
        rootRolloverLeafIssuer(
          authority.tls,
          candidate.certificate,
          candidate.issuerGeneration,
        );
        if (
          candidate === pending &&
          (candidate.rootOperationId !== job._id ||
            candidate.rootPolicyDigest !== job.policyDigest ||
            candidate.rootStageGeneration !== job.stageGeneration)
        )
          throw new Error('Pending root certificate intent is stale');
      }
      if (candidate === pending) {
        await finishCertificateAudit(
          input.teamId,
          input.instanceUid,
          candidate,
          session,
        );
        const promoted = await AgentConnectionModel.updateOne(
          {
            team: input.teamId,
            enrollmentId: input.enrollmentId,
            instanceUid: input.instanceUid,
            generation: record.generation,
            'pending.correlationId': candidate.correlationId,
            'pending.fingerprint': input.fingerprint,
            revokedAt: { $exists: false },
            revocation: { $exists: false },
          },
          {
            $set: {
              active: {
                ...candidate,
                observedAt: new Date(),
                auditCompleted: true,
              },
            },
            $unset: { pending: '' },
          },
          { session },
        );
        if (promoted.modifiedCount !== 1)
          throw new Error('Owned certificate promotion changed');
      } else if (!candidate.auditCompleted) {
        await finishCertificateAudit(
          input.teamId,
          input.instanceUid,
          candidate,
          session,
        );
        const audited = await AgentConnectionModel.updateOne(
          {
            team: input.teamId,
            enrollmentId: input.enrollmentId,
            instanceUid: input.instanceUid,
            'active.correlationId': candidate.correlationId,
            revokedAt: { $exists: false },
            revocation: { $exists: false },
          },
          { $set: { 'active.auditCompleted': true } },
          { session },
        );
        if (audited.modifiedCount !== 1)
          throw new Error('Owned certificate audit binding changed');
      }
      if (job?.state === 'active' && authority && identity) {
        const outcome = await acceptRootRolloverReceipt(
          {
            ...identity,
            fingerprint: input.fingerprint,
            attributes: input.currentAttributes,
          },
          job,
          authority.tls,
          session,
        );
        connections.add(1, { outcome: `rollover_receipt_${outcome}` });
      }
      connections.add(1, {
        outcome: candidate === pending ? 'accepted' : 'current',
      });
    },
  );
}
