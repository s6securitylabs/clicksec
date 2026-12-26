import {
  createHash,
  randomBytes,
  randomUUID,
  X509Certificate,
} from 'node:crypto';

import {
  assertConnectionOwner,
  type CertificateIdentity,
} from '@/fleet/agentConnection';
import { beginCertificateAudit } from '@/fleet/certificateAudit';
import {
  captureAgentIssuer,
  signAgentCSR,
  verifyAgentCSR,
} from '@/fleet/certificateSigner';
import type {
  ConnectionConfig,
  RootRolloverDescriptor,
} from '@/fleet/connectionConfig';
import {
  getRootRolloverAuthority,
  withRootRolloverFence,
} from '@/fleet/rootRollover';
import { rootRolloverIssuerSnapshot } from '@/fleet/rootRolloverPolicy';
import { AgentModel } from '@/models/agent';
import {
  type AgentCertificateReceipt,
  AgentConnectionModel,
} from '@/models/agentConnection';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';

const issuance = getCounter('hyperdx.opamp.client_certificate_issuance', {
  description: 'Durable client CSR issuance outcomes.',
});

export async function prepareAgentCertificate(
  input: CertificateIdentity & {
    role: 'edge' | 'gateway';
    csr: Buffer;
    issuer: NonNullable<ConnectionConfig['issuer']>;
    rootPolicy?: RootRolloverDescriptor;
  },
): Promise<AgentCertificateReceipt> {
  if (!input.enrollmentId || !/^[0-9a-f]{24}$/.test(input.enrollmentId))
    throw new Error('Certificate requires a durable enrollment incarnation');
  const identity = {
    teamId: input.teamId,
    enrollmentId: input.enrollmentId,
    instanceUid: input.instanceUid,
    role: input.role,
  };
  setBusinessContext({
    teamId: input.teamId,
    userId: `agent:${input.instanceUid}`,
  });
  await verifyAgentCSR(input.csr);
  const authority = input.rootPolicy
    ? await getRootRolloverAuthority(input.rootPolicy)
    : undefined;
  const signer = authority
    ? rootRolloverIssuerSnapshot(authority.tls)
    : await captureAgentIssuer(input.issuer);
  if (
    signer.generation !== input.issuer.generation ||
    signer.lifetimeHours !== input.issuer.lifetimeHours
  )
    throw new Error(
      'Requested issuer does not match the authoritative frozen signer',
    );
  const fence = {
    operation: 'issue' as const,
    identity,
    operationId: authority?.job._id,
    policyDigest: authority?.job.policyDigest,
    stageGeneration: authority?.job.stageGeneration,
    policy: input.rootPolicy,
  };
  const csrHash = createHash('sha256').update(input.csr).digest('hex');
  await AgentConnectionModel.init();
  const reserved = await withRootRolloverFence(
    fence,
    async ({ session, job }) => {
      let record = await AgentConnectionModel.findOneAndUpdate(
        { team: identity.teamId, instanceUid: identity.instanceUid },
        {
          $setOnInsert: {
            team: identity.teamId,
            enrollmentId: identity.enrollmentId,
            instanceUid: identity.instanceUid,
            role: identity.role,
            generation: 0,
          },
        },
        { upsert: true, new: true, session },
      ).lean();
      if (!record) throw new Error('Certificate identity unavailable');
      assertConnectionOwner(identity, record);
      if (record.revokedAt || record.revocation)
        throw new Error(
          'Certificate enrollment revoked or requires reconciliation',
        );
      if (record.active?.csrHash === csrHash) {
        if (
          !record.active.expiresAt ||
          record.active.expiresAt <= new Date() ||
          record.active.issuerGeneration !== signer.generation
        )
          throw new Error('Certificate renewal requires a fresh CSR');
        return { receipt: record.active, active: true };
      }
      if (!record.pending) {
        if (
          !Number.isSafeInteger(record.generation) ||
          record.generation >= Number.MAX_SAFE_INTEGER
        )
          throw new Error('Certificate generation exhausted');
        const serial = randomBytes(20);
        serial[0] = (serial[0] & 0x7f) | 0x01;
        const receipt: AgentCertificateReceipt = {
          generation: record.generation + 1,
          issuerGeneration: signer.generation,
          csrHash,
          correlationId: randomUUID(),
          serial: serial.toString('hex'),
          auditCompleted: false,
          ...(job
            ? {
                rootOperationId: job._id,
                rootPolicyDigest: job.policyDigest,
                rootStageGeneration: job.stageGeneration,
              }
            : {}),
        };
        record = await AgentConnectionModel.findOneAndUpdate(
          {
            team: identity.teamId,
            instanceUid: identity.instanceUid,
            enrollmentId: identity.enrollmentId,
            generation: record.generation,
            pending: { $exists: false },
            revokedAt: { $exists: false },
            revocation: { $exists: false },
          },
          { $set: { pending: receipt, generation: receipt.generation } },
          { new: true, session },
        ).lean();
      }
      const pending = record?.pending;
      if (
        !record ||
        !pending ||
        pending.csrHash !== csrHash ||
        pending.issuerGeneration !== signer.generation ||
        (job &&
          (pending.rootOperationId !== job._id ||
            pending.rootPolicyDigest !== job.policyDigest ||
            pending.rootStageGeneration !== job.stageGeneration))
      )
        throw new Error(
          'Another owned certificate intent requires reconciliation',
        );
      const pinned = await AgentModel.collection.updateOne(
        {
          _id: record.enrollmentId,
          team: record.team,
          instanceUid: identity.instanceUid,
          role: identity.role,
        },
        { $set: { requiresClientCertificate: true } },
        { session },
      );
      if (pinned.matchedCount !== 1)
        throw new Error('Owned certificate binding remains unacknowledged');
      return { receipt: pending, active: false };
    },
  );
  if (reserved.active) return reserved.receipt;
  const pending = reserved.receipt;
  await beginCertificateAudit(identity.teamId, identity.instanceUid, pending);
  // Signing is outside the transaction and uses only this frozen memory snapshot.
  const result = pending.certificate
    ? undefined
    : await signAgentCSR({
        ...input,
        serial: pending.serial,
        frozenIssuer: signer,
      });
  return withRootRolloverFence(fence, async ({ session }) => {
    if (!authority) {
      const current = await captureAgentIssuer(input.issuer);
      if (current.materialDigest !== signer.materialDigest)
        throw new Error('Private issuer material changed before publication');
    }
    if (result) {
      const leaf = new X509Certificate(result.certificate);
      const ca = new X509Certificate(signer.certificate);
      if (
        leaf.fingerprint256 !== result.fingerprint ||
        !leaf.checkIssued(ca) ||
        !leaf.verify(ca.publicKey)
      )
        throw new Error(
          'Frozen signer output does not match its reserved issuer',
        );
      const stored = await AgentConnectionModel.updateOne(
        {
          team: identity.teamId,
          instanceUid: identity.instanceUid,
          enrollmentId: identity.enrollmentId,
          generation: pending.generation,
          'pending.correlationId': pending.correlationId,
          'pending.certificate': { $exists: false },
          revokedAt: { $exists: false },
          revocation: { $exists: false },
        },
        {
          $set: {
            'pending.certificate': result.certificate,
            'pending.fingerprint': result.fingerprint,
            'pending.expiresAt': result.expiresAt,
          },
        },
        { session },
      );
      if (stored.modifiedCount !== 1)
        throw new Error('Certificate publication changed');
    }
    const published = await AgentConnectionModel.findOne({
      team: identity.teamId,
      instanceUid: identity.instanceUid,
      enrollmentId: identity.enrollmentId,
    })
      .session(session)
      .lean();
    const latest = published?.pending;
    if (
      !published ||
      published.revokedAt ||
      published.revocation ||
      !latest ||
      latest.correlationId !== pending.correlationId ||
      !latest.certificate ||
      latest.issuerGeneration !== signer.generation ||
      !new X509Certificate(latest.certificate).verify(
        new X509Certificate(signer.certificate).publicKey,
      )
    )
      throw new Error('Certificate publication remains unacknowledged');
    issuance.add(1, { outcome: 'published' });
    return latest;
  });
}
