import {
  createHash,
  randomBytes,
  randomUUID,
  X509Certificate,
} from 'node:crypto';

import mongoose, { type ClientSession } from 'mongoose';
import { z } from 'zod';

import type { RootRolloverDescriptor } from '@/fleet/connectionConfig';
import {
  previewRootRolloverTLS,
  rootRolloverLeafIssuer,
  type RootRolloverTLSPreview,
} from '@/fleet/rootRolloverPolicy';
import {
  parseRootRolloverReceipt,
  type RootRolloverControl,
  validateRootRolloverReceipt,
} from '@/fleet/rootRolloverReceipt';
import { auditReason, beginAudit, completeAudit } from '@/governance/audit';
import { AgentModel } from '@/models/agent';
import {
  type AgentCertificateReceipt,
  AgentConnectionModel,
} from '@/models/agentConnection';
import {
  RootRolloverGuardModel,
  type RootRolloverJob,
  type RootRolloverMember,
  RootRolloverModel,
  type RootRolloverOffer,
} from '@/models/rootRollover';
import type { AgentAttribute } from '@/opamp/models/agent';

const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const hex = z.string().regex(/^[0-9a-f]{64}$/);
const fingerprint = z.string().regex(/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/);
const memberIdentity = z.strictObject({
  teamId: z.string().regex(/^[0-9a-f]{24}$/),
  enrollmentId: z.string().regex(/^[0-9a-f]{24}$/),
  instanceUid: z.string().regex(/^[0-9a-f]{32}$/),
  role: z.enum(['edge', 'gateway']),
});
export type RootRolloverIdentity = z.infer<typeof memberIdentity>;
const stageGeneration = { overlap: 1, converge: 2, retire: 3 } as const;
const offerSchema = z.strictObject({
  version: z.literal(1),
  operationId: z.string().uuid(),
  stage: z.enum(['overlap', 'converge', 'retire']),
  stageGeneration: positive,
  policyDigest: hex,
  requestedIssuerGeneration: positive,
  nonce: hex,
  offerHash: hex,
  issuedAt: z.date(),
  expiresAt: z.date(),
  certificateGeneration: positive,
  certificateFingerprint: fingerprint,
  issuerGeneration: positive,
  settingsDigest: hex,
});
const rootsSchema = z.strictObject({
  server: fingerprint,
  client: fingerprint,
});
const jobSchema = z.strictObject({
  _id: z.string().uuid(),
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  policyDigest: hex,
  endpoint: z.string().url(),
  stage: z.enum(['overlap', 'converge', 'retire']),
  stageGeneration: positive,
  state: z.enum(['active', 'blocked', 'complete']),
  members: z
    .array(
      memberIdentity
        .extend({
          initialGeneration: positive,
          initialFingerprint: fingerprint,
          offer: offerSchema.optional(),
          receipt: z
            .strictObject({
              offerHash: hex,
              nonce: hex,
              receivedAt: z.date(),
              certificateGeneration: positive,
              certificateFingerprint: fingerprint,
              issuerGeneration: positive,
            })
            .optional(),
        })
        .strict(),
    )
    .min(1)
    .max(10000),
  deadline: z.date(),
  receiptMaxAgeMs: positive,
  issuerGenerations: z.strictObject({ old: positive, next: positive }),
  roots: z.strictObject({ old: rootsSchema, next: rootsSchema }),
  blockedReason: z.string().max(256).optional(),
  createdAt: z.date(),
  completedAt: z.date().optional(),
  audits: z
    .array(
      z.strictObject({
        teamId: z.string().regex(/^[0-9a-f]{24}$/),
        correlationId: z.string().uuid(),
        stageGeneration: positive,
        action: z.enum(['begin', 'advance', 'complete']),
      }),
    )
    .max(40000),
});
export function validateRootRolloverJob(input: unknown): RootRolloverJob {
  const job = jobSchema.parse(input);
  if (
    job.stageGeneration !== stageGeneration[job.stage] ||
    job.issuerGenerations.next <= job.issuerGenerations.old ||
    job.deadline <= job.createdAt ||
    job.receiptMaxAgeMs > 3_600_000 ||
    new Set(job.members.map(member => member.instanceUid)).size !==
      job.members.length ||
    new Set(job.members.map(member => member.enrollmentId)).size !==
      job.members.length ||
    (job.state === 'complete' && (job.stage !== 'retire' || !job.completedAt))
  )
    throw new Error('Invalid durable root rollover state');
  return job;
}
export function assertRootRolloverActive(
  job: RootRolloverJob,
  now = new Date(),
) {
  if (job.state !== 'active' || now >= job.deadline || now < job.createdAt)
    throw new Error('Root rollover is blocked, expired or not active');
}
const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const certificateCensusDigest = (
  records: {
    _id: { toString(): string };
    team: { toString(): string };
    enrollmentId: { toString(): string };
    instanceUid: string;
    role: string;
    generation: number;
    active?: AgentCertificateReceipt;
    pending?: AgentCertificateReceipt;
    revokedAt?: Date;
    revocation?: unknown;
  }[],
) =>
  digest(
    records
      .map(record => [
        record._id.toString(),
        record.team.toString(),
        record.enrollmentId.toString(),
        record.instanceUid,
        record.role,
        record.generation,
        record.active?.fingerprint,
        record.active?.certificate
          ? digest(record.active.certificate)
          : undefined,
        record.pending?.correlationId,
        record.revokedAt?.toISOString(),
        !!record.revocation,
      ])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  );
const sameIdentity = (a: RootRolloverIdentity, b: RootRolloverIdentity) =>
  a.teamId === b.teamId &&
  a.enrollmentId === b.enrollmentId &&
  a.instanceUid === b.instanceUid &&
  a.role === b.role;
export function getRootRolloverMember(
  job: RootRolloverJob,
  raw: RootRolloverIdentity,
) {
  const identity = memberIdentity.parse(raw);
  const member = job.members.find(value => sameIdentity(value, identity));
  if (!member)
    throw new Error('Agent is outside the frozen owned root rollover cohort');
  return member;
}
export function assertRootRolloverAdvance(
  job: RootRolloverJob,
  now = new Date(),
) {
  assertRootRolloverActive(job, now);
  for (const member of job.members) {
    const { offer, receipt } = member;
    if (
      !offer ||
      !receipt ||
      offer.operationId !== job._id ||
      offer.policyDigest !== job.policyDigest ||
      offer.stage !== job.stage ||
      offer.stageGeneration !== job.stageGeneration ||
      receipt.offerHash !== offer.offerHash ||
      receipt.nonce !== offer.nonce ||
      receipt.receivedAt < offer.issuedAt ||
      receipt.receivedAt >= offer.expiresAt ||
      receipt.receivedAt > now ||
      now.getTime() - receipt.receivedAt.getTime() >= job.receiptMaxAgeMs ||
      receipt.certificateFingerprint !== offer.certificateFingerprint ||
      receipt.certificateGeneration !== offer.certificateGeneration ||
      receipt.issuerGeneration !== offer.issuerGeneration ||
      offer.requestedIssuerGeneration !==
        (job.stage === 'overlap'
          ? job.issuerGenerations.old
          : job.issuerGenerations.next) ||
      (job.stage !== 'overlap' &&
        receipt.issuerGeneration !== job.issuerGenerations.next)
    )
      throw new Error(
        'Every frozen member requires fresh exact stage and native leaf proof',
      );
  }
}
export async function getRootRolloverAuthority(policy: RootRolloverDescriptor) {
  const guard = await RootRolloverGuardModel.findById('deployment').lean();
  if (!guard?.operationId || guard.operationId !== policy.operationId)
    throw new Error('Root rollover requires an authoritative durable job');
  const job = validateRootRolloverJob(
    await RootRolloverModel.findById(guard.operationId).lean(),
  );
  if (
    job.state === 'blocked' ||
    (job.state === 'active' && new Date() >= job.deadline)
  )
    throw new Error('Root rollover authority is blocked or expired');
  const tls = await previewRootRolloverTLS(policy, job.stage);
  if (
    tls.policyDigest !== job.policyDigest ||
    policy.endpoint !== job.endpoint ||
    digest(tls.roots) !== digest(job.roots)
  )
    throw new Error('Frozen root rollover material changed');
  return { job, tls };
}
export async function refuseRootRolloverPolicyOmission() {
  const guard = await RootRolloverGuardModel.findById('deployment').lean();
  if (guard?.operationId)
    throw new Error(
      'Durable root rollover requires its exact version 2 policy',
    );
}

type Fence = {
  session: ClientSession;
  job?: RootRolloverJob;
  guardRevision: number;
};
/** One manual snapshot/majority transaction; callers must not retry this callback.
 * All enrollment/certificate writers must participate in this deployment fence.
 */
export async function withRootRolloverFence<T>(
  input: {
    operation:
      | 'begin'
      | 'stage'
      | 'offer'
      | 'ack'
      | 'issue'
      | 'promote'
      | 'revoke'
      | 'enroll';
    operationId?: string;
    identity?: RootRolloverIdentity;
    policyDigest?: string;
    stageGeneration?: number;
    policy?: RootRolloverDescriptor;
  },
  work: (fence: Fence) => Promise<T>,
): Promise<T> {
  const session = await mongoose.startSession();
  session.startTransaction({
    readConcern: { level: 'snapshot' },
    writeConcern: { w: 'majority' },
  });
  try {
    let guard = await RootRolloverGuardModel.findById('deployment')
      .session(session)
      .lean();
    if (!guard) {
      await RootRolloverGuardModel.create(
        [{ _id: 'deployment', revision: 0 }],
        { session },
      );
      guard = { _id: 'deployment', revision: 0 };
    }
    if (
      !Number.isSafeInteger(guard.revision) ||
      guard.revision >= Number.MAX_SAFE_INTEGER
    )
      throw new Error('Root rollover fence exhausted');
    const job = guard.operationId
      ? validateRootRolloverJob(
          await RootRolloverModel.findById(guard.operationId)
            .session(session)
            .lean(),
        )
      : undefined;
    if (job && input.operation !== 'begin' && input.operation !== 'revoke') {
      if (
        (input.operation === 'enroll' && job.state !== 'complete') ||
        input.operationId !== job._id ||
        input.policyDigest !== job.policyDigest
      )
        throw new Error(
          'Frozen root rollover policy or enrollment boundary refused',
        );
      if (job.state !== 'complete') assertRootRolloverActive(job);
      if (
        input.stageGeneration !== undefined &&
        input.stageGeneration !== job.stageGeneration
      )
        throw new Error('Root rollover stage changed');
      if (input.identity && job.state !== 'complete')
        getRootRolloverMember(job, input.identity);
      if (input.policy) {
        const frozen = await previewRootRolloverTLS(input.policy, job.stage);
        if (frozen.policyDigest !== job.policyDigest)
          throw new Error('Frozen root rollover material changed');
      }
    }
    const fenced = await RootRolloverGuardModel.updateOne(
      { _id: 'deployment', revision: guard.revision },
      { $inc: { revision: 1 } },
      { session },
    );
    if (fenced.modifiedCount !== 1)
      throw new Error('Root rollover aggregate changed');
    if (input.identity) await fenceOwnedMember(input.identity, session);
    if (job && input.operation === 'revoke' && job.state === 'active') {
      const changed = await RootRolloverModel.updateOne(
        { _id: job._id, revision: job.revision, state: 'active' },
        {
          $set: {
            state: 'blocked',
            blockedReason: 'Owned certificate revocation',
          },
          $inc: { revision: 1 },
        },
        { session },
      );
      if (changed.modifiedCount !== 1)
        throw new Error('Root rollover revocation fence changed');
      job.state = 'blocked';
    }
    const result = await work({
      session,
      job,
      guardRevision: guard.revision + 1,
    });
    if (job?.state === 'active') assertRootRolloverActive(job);
    await session.commitTransaction();
    return result;
  } catch (error) {
    if (session.inTransaction()) await session.abortTransaction();
    throw error;
  } finally {
    await session.endSession();
  }
}
async function fenceOwnedMember(
  raw: RootRolloverIdentity,
  session: ClientSession,
) {
  const identity = memberIdentity.parse(raw);
  // Raw collection avoids Mongoose stripping this private field or its guard.
  const owned = await AgentModel.collection.updateOne(
    {
      _id: new mongoose.Types.ObjectId(identity.enrollmentId),
      team: new mongoose.Types.ObjectId(identity.teamId),
      instanceUid: identity.instanceUid,
      role: identity.role,
    },
    { $set: { rootRolloverWriteNonce: randomUUID() } },
    { session },
  );
  if (owned.matchedCount !== 1)
    throw new Error('Current owned enrollment incarnation changed');
}
async function currentMemberCertificate(
  member: RootRolloverMember,
  session: ClientSession,
) {
  await fenceOwnedMember(
    {
      teamId: member.teamId,
      enrollmentId: member.enrollmentId,
      instanceUid: member.instanceUid,
      role: member.role,
    },
    session,
  );
  const record = await AgentConnectionModel.findOne({
    team: member.teamId,
    enrollmentId: member.enrollmentId,
    instanceUid: member.instanceUid,
    role: member.role,
  })
    .session(session)
    .lean();
  if (
    !record ||
    record.pending ||
    record.revokedAt ||
    record.revocation ||
    !record.active?.certificate ||
    !record.active.fingerprint ||
    !record.active.expiresAt ||
    record.active.expiresAt <= new Date() ||
    !record.active.observedAt ||
    !record.active.auditCompleted
  )
    throw new Error(
      'Frozen member is missing, pending, revoked or not natively converged',
    );
  const pinned = await AgentConnectionModel.updateOne(
    {
      _id: record._id,
      generation: record.generation,
      'active.fingerprint': record.active.fingerprint,
      pending: { $exists: false },
      revokedAt: { $exists: false },
      revocation: { $exists: false },
    },
    { $set: { rootRolloverWriteNonce: randomUUID() } },
    { session },
  );
  if (pinned.matchedCount !== 1) throw new Error('Owned certificate changed');
  return record.active;
}
export async function previewRootRolloverBegin(
  policy: RootRolloverDescriptor,
  input: { deadline: Date; receiptMaxAgeMs: number },
) {
  const now = new Date();
  if (
    !(input.deadline instanceof Date) ||
    !Number.isFinite(input.deadline.getTime()) ||
    input.deadline <= now ||
    input.deadline.getTime() - now.getTime() > 24 * 3_600_000 ||
    !Number.isSafeInteger(input.receiptMaxAgeMs) ||
    input.receiptMaxAgeMs < 1000 ||
    input.receiptMaxAgeMs > 3_600_000
  )
    throw new Error(
      'Explicit bounded root rollover deadline and receipt age required',
    );
  const tls = await previewRootRolloverTLS(policy, 'overlap');
  const records = await AgentConnectionModel.find({}).lean();
  return {
    operationId: policy.operationId,
    endpoint: policy.endpoint,
    policyDigest: tls.policyDigest,
    roots: tls.roots,
    deadline: input.deadline.toISOString(),
    receiptMaxAgeMs: input.receiptMaxAgeMs,
    cohortDigest: certificateCensusDigest(records),
    members: records.length,
  };
}
export async function beginRootRollover(
  policy: RootRolloverDescriptor,
  input: { deadline: Date; receiptMaxAgeMs: number },
  operator: RootRolloverOperator,
  expected: { policyDigest: string; cohortDigest: string },
) {
  const preview = await previewRootRolloverBegin(policy, input);
  const expectation = z
    .strictObject({ policyDigest: hex, cohortDigest: hex })
    .parse(expected);
  if (
    expectation.policyDigest !== preview.policyDigest ||
    expectation.cohortDigest !== preview.cohortDigest
  )
    throw new Error('Root rollover admission preview changed');
  const candidateRecords = await AgentConnectionModel.find({}).lean();
  const audits = await beginRootStageAudits(
    policy.operationId,
    candidateRecords.map(value => value.team.toString()),
    1,
    'begin',
    operator,
  );
  return withRootRolloverFence(
    { operation: 'begin' },
    async ({ session, job: previous, guardRevision }) => {
      if (previous && previous.state !== 'complete')
        throw new Error(
          'A frozen root rollover already requires reconciliation',
        );
      if (
        previous &&
        (previous._id === policy.operationId ||
          digest(previous.roots.next) !== digest(preview.roots.old))
      )
        throw new Error(
          'Root rollover history or prior root continuity refused',
        );
      if (
        await RootRolloverModel.exists({ _id: policy.operationId }).session(
          session,
        )
      )
        throw new Error('Root rollover operation replay refused');
      const records = await AgentConnectionModel.find({})
        .session(session)
        .lean();
      if (
        certificateCensusDigest(records) !== preview.cohortDigest ||
        certificateCensusDigest(records) !==
          certificateCensusDigest(candidateRecords)
      )
        throw new Error('Certificate-bound deployment census changed');
      if (records.length === 0 || records.length > 10000)
        throw new Error(
          'Complete deployment owned certificate cohort required',
        );
      const now = new Date();
      const material = await previewRootRolloverTLS(policy, 'overlap');
      if (material.policyDigest !== preview.policyDigest)
        throw new Error('Frozen root material changed during admission');
      const members: RootRolloverMember[] = [];
      for (const record of records) {
        const agent = await AgentModel.findOne({
          _id: record.enrollmentId,
          team: record.team,
          instanceUid: record.instanceUid,
          role: record.role,
        })
          .session(session)
          .lean();
        if (!agent)
          throw new Error('Certificate-bound enrollment ownership changed');
        const capability =
          agent.agentDescription?.nonIdentifyingAttributes.filter(
            value => value.key === 'clicksec.supervisor.root_rollover.version',
          ) ?? [];
        if (
          capability.length !== 1 ||
          capability[0].stringValue !== '1' ||
          (agent.capabilities & 256) !== 256 ||
          !agent.lastSeen ||
          agent.lastSeen > now ||
          now.getTime() - agent.lastSeen.getTime() >= input.receiptMaxAgeMs
        )
          throw new Error(
            'Every frozen agent requires current root rollover support',
          );
        const member: RootRolloverMember = {
          teamId: agent.team.toString(),
          enrollmentId: agent._id.toString(),
          instanceUid: agent.instanceUid,
          role: agent.role,
          initialGeneration: 1,
          initialFingerprint: preview.roots.old.client,
        };
        const active = await currentMemberCertificate(member, session);
        if (active.issuerGeneration !== policy.materials.old.client.generation)
          throw new Error('Initial client issuer differs from frozen old root');
        rootRolloverLeafIssuer(
          material,
          active.certificate!,
          active.issuerGeneration,
        );
        member.initialGeneration = active.generation;
        member.initialFingerprint = active.fingerprint!;
        members.push(member);
      }
      const job: RootRolloverJob = {
        _id: policy.operationId,
        revision: 0,
        policyDigest: preview.policyDigest,
        endpoint: preview.endpoint,
        stage: 'overlap',
        stageGeneration: 1,
        state: 'active',
        members,
        deadline: input.deadline,
        receiptMaxAgeMs: input.receiptMaxAgeMs,
        roots: preview.roots,
        issuerGenerations: {
          old: policy.materials.old.client.generation,
          next: policy.materials.next.client.generation,
        },
        createdAt: now,
        audits,
      };
      validateRootRolloverJob(job);
      await RootRolloverModel.create([job], { session });
      const changed = await RootRolloverGuardModel.updateOne(
        { _id: 'deployment', revision: guardRevision },
        { $set: { operationId: job._id } },
        { session },
      );
      if (changed.modifiedCount !== 1)
        throw new Error('Root rollover admission fence changed');
      for (const audit of audits)
        await completeAudit(audit.teamId, audit.correlationId, 200, session);
      return {
        ...preview,
        state: job.state,
        stage: job.stage,
        stageGeneration: job.stageGeneration,
        members: members.length,
      };
    },
  );
}
export async function advanceRootRollover(
  policy: RootRolloverDescriptor,
  execute = false,
  operator?: RootRolloverOperator,
  expected?: {
    stage: RootRolloverJob['stage'];
    stageGeneration: number;
    revision: number;
    policyDigest: string;
  },
) {
  const authority = await getRootRolloverAuthority(policy);
  assertRootRolloverAdvance(authority.job);
  const next = authority.job.stage === 'overlap' ? 'converge' : 'retire';
  const projection = {
    operationId: policy.operationId,
    fromStage: authority.job.stage,
    toStage: next,
    completes: authority.job.stage === 'retire',
    members: authority.job.members.length,
    policyDigest: authority.job.policyDigest,
    expectedStage: authority.job.stage,
    expectedStageGeneration: authority.job.stageGeneration,
    expectedRevision: authority.job.revision,
  };
  if (!execute) return projection;
  const expectation = z
    .strictObject({
      stage: z.enum(['overlap', 'converge', 'retire']),
      stageGeneration: positive,
      revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      policyDigest: hex,
    })
    .parse(expected);
  if (
    expectation.stage !== authority.job.stage ||
    expectation.stageGeneration !== authority.job.stageGeneration ||
    expectation.revision !== authority.job.revision ||
    expectation.policyDigest !== authority.job.policyDigest
  )
    throw new Error('Root rollover operator preview changed');
  if (!operator)
    throw new Error('Explicit private operator actor and reason required');
  const audits = await beginRootStageAudits(
    policy.operationId,
    authority.job.members.map(value => value.teamId),
    authority.job.stage === 'retire' ? 3 : stageGeneration[next],
    authority.job.stage === 'retire' ? 'complete' : 'advance',
    operator,
  );
  return withRootRolloverFence(
    {
      operation: 'stage',
      operationId: policy.operationId,
      policyDigest: authority.job.policyDigest,
      stageGeneration: authority.job.stageGeneration,
      policy,
    },
    async ({ session, job }) => {
      if (!job || job.revision !== authority.job.revision)
        throw new Error('Root rollover preview changed');
      assertRootRolloverAdvance(job);
      for (const member of job.members) {
        const active = await currentMemberCertificate(member, session);
        const receipt = member.receipt;
        if (
          !receipt ||
          active.fingerprint !== receipt.certificateFingerprint ||
          active.generation !== receipt.certificateGeneration ||
          active.issuerGeneration !== receipt.issuerGeneration
        )
          throw new Error('Frozen member certificate changed after receipt');
        rootRolloverLeafIssuer(
          authority.tls,
          active.certificate!,
          active.issuerGeneration,
        );
      }
      const tls = await previewRootRolloverTLS(policy, job.stage);
      if (tls.policyDigest !== job.policyDigest)
        throw new Error('Frozen root material changed');
      const completed = job.stage === 'retire';
      const updated = await RootRolloverModel.updateOne(
        { _id: job._id, revision: job.revision, state: 'active' },
        {
          $set: completed
            ? {
                state: 'complete',
                completedAt: new Date(),
                audits: [...job.audits, ...audits],
              }
            : {
                stage: next,
                stageGeneration: stageGeneration[next],
                members: job.members.map(
                  ({ offer: _offer, receipt: _receipt, ...member }) => member,
                ),
                audits: [...job.audits, ...audits],
              },
          $inc: { revision: 1 },
        },
        { session },
      );
      if (updated.modifiedCount !== 1)
        throw new Error('Root rollover stage changed');
      for (const audit of audits)
        await completeAudit(audit.teamId, audit.correlationId, 200, session);
      return projection;
    },
  );
}

export interface RootRolloverOperator {
  actorId: string;
  reason: string;
}
async function beginRootStageAudits(
  operationId: string,
  teamIds: string[],
  generation: number,
  action: RootRolloverJob['audits'][number]['action'],
  raw: RootRolloverOperator,
) {
  const operator = z
    .strictObject({
      actorId: z
        .string()
        .trim()
        .min(1)
        .max(128)
        .regex(/^[a-zA-Z0-9@._:-]+$/),
      reason: z.string().trim().min(1).max(500),
    })
    .parse(raw);
  if (auditReason(operator.reason) !== operator.reason)
    throw new Error(
      'Private operator reason contains invalid or sensitive text',
    );
  const audits: RootRolloverJob['audits'] = [];
  for (const teamId of [...new Set(teamIds)].sort()) {
    if (!/^[0-9a-f]{24}$/.test(teamId))
      throw new Error('Owned root rollover audit team invalid');
    const correlationId = randomUUID();
    await beginAudit({
      teamId,
      actorId: operator.actorId,
      role: 'system',
      permission: 'credentials:manage',
      operation: `agent_root_rollover.${action}`,
      reason: operator.reason,
      correlationId,
      version: `root-rollover:${operationId}:stage:${generation}`,
      resource: {
        type: 'agent_root_rollover',
        id: operationId,
        toVersion: generation,
      },
    });
    audits.push({ teamId, correlationId, stageGeneration: generation, action });
  }
  return audits;
}
export function nextRootRolloverOffer(
  job: RootRolloverJob,
  member: RootRolloverMember,
  certificate: AgentCertificateReceipt,
  settingsDigest: string,
  now = new Date(),
): { control: RootRolloverControl; replay?: RootRolloverOffer } {
  assertRootRolloverActive(job, now);
  if (
    !certificate.fingerprint ||
    !certificate.certificate ||
    !certificate.expiresAt ||
    certificate.expiresAt <= now
  )
    throw new Error('Owned offered certificate required');
  const old = member.offer;
  if (
    old &&
    old.stage === job.stage &&
    old.stageGeneration === job.stageGeneration &&
    old.policyDigest === job.policyDigest &&
    old.expiresAt > now &&
    old.settingsDigest === settingsDigest &&
    old.certificateFingerprint === certificate.fingerprint &&
    old.certificateGeneration === certificate.generation &&
    old.issuerGeneration === certificate.issuerGeneration
  ) {
    const {
      version,
      operationId,
      stage,
      stageGeneration: generation,
      policyDigest,
      requestedIssuerGeneration,
      nonce,
    } = old;
    return {
      control: {
        version,
        operationId,
        stage,
        stageGeneration: generation,
        policyDigest,
        requestedIssuerGeneration,
        nonce,
      },
      replay: old,
    };
  }
  return {
    control: {
      version: 1,
      operationId: job._id,
      stage: job.stage,
      stageGeneration: job.stageGeneration,
      policyDigest: job.policyDigest,
      requestedIssuerGeneration:
        job.stage === 'overlap'
          ? job.issuerGenerations.old
          : job.issuerGenerations.next,
      nonce: randomBytes(32).toString('hex'),
    },
  };
}
/** Invalid proof is an explicit negative outcome, never bearer/TLS admission authority. */
export async function acceptRootRolloverReceipt(
  input: RootRolloverIdentity & {
    attributes?: AgentAttribute[];
    fingerprint: string;
  },
  job: RootRolloverJob,
  tls: RootRolloverTLSPreview,
  session: ClientSession,
): Promise<'absent' | 'rejected' | 'accepted'> {
  let receipt;
  try {
    receipt = parseRootRolloverReceipt(input.attributes);
  } catch {
    return 'rejected';
  }
  if (!receipt) return 'absent';
  const member = getRootRolloverMember(job, {
    teamId: input.teamId,
    enrollmentId: input.enrollmentId,
    instanceUid: input.instanceUid,
    role: input.role,
  });
  if (!member.offer) return 'rejected';
  const now = new Date();
  try {
    validateRootRolloverReceipt(receipt, member.offer, now);
  } catch {
    return 'rejected';
  }
  if (
    member.offer.stage !== job.stage ||
    member.offer.stageGeneration !== job.stageGeneration ||
    member.offer.policyDigest !== job.policyDigest
  )
    return 'rejected';
  let active;
  try {
    active = await currentMemberCertificate(member, session);
  } catch {
    return 'rejected';
  }
  if (
    active.fingerprint !== input.fingerprint ||
    active.fingerprint !== member.offer.certificateFingerprint ||
    active.generation !== member.offer.certificateGeneration ||
    active.issuerGeneration !== member.offer.issuerGeneration ||
    (job.stage !== 'overlap' &&
      active.issuerGeneration !== job.issuerGenerations.next)
  )
    return 'rejected';
  const leaf = new X509Certificate(active.certificate!);
  if (
    leaf.fingerprint256 !== input.fingerprint ||
    leaf.ca ||
    !leaf.keyUsage?.includes('1.3.6.1.5.5.7.3.2') ||
    (job.stage !== 'overlap' &&
      !leaf.verify(new X509Certificate(tls.issuerCA).publicKey))
  )
    return 'rejected';
  member.receipt = {
    offerHash: receipt.offerHash,
    nonce: receipt.nonce,
    receivedAt: now,
    certificateGeneration: active.generation,
    certificateFingerprint: input.fingerprint,
    issuerGeneration: active.issuerGeneration,
  };
  const changed = await RootRolloverModel.updateOne(
    { _id: job._id, revision: job.revision, state: 'active' },
    { $set: { members: job.members }, $inc: { revision: 1 } },
    { session },
  );
  if (changed.modifiedCount !== 1)
    throw new Error('Root rollover receipt fence changed');
  job.revision++;
  return 'accepted';
}
