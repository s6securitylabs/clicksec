import { EventEmitter } from 'node:events';
import { stat } from 'node:fs/promises';
import https from 'node:https';
import { dirname } from 'node:path';

import type express from 'express';
import mongoose, { type ClientSession } from 'mongoose';

import { createCertificateFixture } from '@/fleet/__tests__/certificateFixture';
import { admitAgentCertificate } from '@/fleet/agentConnection';
import { revokeAgentCertificate } from '@/fleet/certificateManagement';
import { captureAgentIssuer, signAgentCSR } from '@/fleet/certificateSigner';
import * as config from '@/fleet/connectionConfig';
import { buildAgentConnectionOffer } from '@/fleet/connectionOffers';
import {
  createPrivateOpampServer,
  nativeClientFingerprint,
} from '@/fleet/connectionServer';
import {
  assertRootRolloverAdvance,
  getRootRolloverMember,
  nextRootRolloverOffer,
  validateRootRolloverJob,
} from '@/fleet/rootRollover';
import {
  advanceRootRollover,
  withRootRolloverFence,
} from '@/fleet/rootRollover';
import { previewRootRolloverTLS } from '@/fleet/rootRolloverPolicy';
import {
  ROOT_ROLLOVER_HEADER,
  ROOT_ROLLOVER_RECEIPT,
} from '@/fleet/rootRolloverReceipt';
import * as audit from '@/governance/audit';
import { AgentModel } from '@/models/agent';
import {
  type AgentConnectionIdentity,
  AgentConnectionModel,
} from '@/models/agentConnection';
import type {
  RootRolloverJob,
  RootRolloverMember,
} from '@/models/rootRollover';
import {
  RootRolloverGuardModel,
  RootRolloverModel,
} from '@/models/rootRollover';
import type { Agent } from '@/opamp/models/agent';

const fp = (byte: string) => Array(32).fill(byte).join(':');
const identity = {
  teamId: '1'.repeat(24),
  enrollmentId: '2'.repeat(24),
  instanceUid: '3'.repeat(32),
  role: 'edge' as const,
};
const now = new Date('2026-10-08T00:00:10Z');
function state(): RootRolloverJob {
  const member: RootRolloverMember = {
    ...identity,
    initialGeneration: 1,
    initialFingerprint: fp('AA'),
    offer: {
      version: 1,
      operationId: '11111111-1111-4111-8111-111111111111',
      stage: 'overlap',
      stageGeneration: 1,
      policyDigest: 'a'.repeat(64),
      requestedIssuerGeneration: 10,
      nonce: 'b'.repeat(64),
      offerHash: 'c'.repeat(64),
      issuedAt: new Date(now.getTime() - 1000),
      expiresAt: new Date(now.getTime() + 1000),
      certificateGeneration: 1,
      certificateFingerprint: fp('AA'),
      issuerGeneration: 10,
      settingsDigest: 'd'.repeat(64),
    },
    receipt: {
      offerHash: 'c'.repeat(64),
      nonce: 'b'.repeat(64),
      receivedAt: now,
      certificateGeneration: 1,
      certificateFingerprint: fp('AA'),
      issuerGeneration: 10,
    },
  };
  return {
    _id: '11111111-1111-4111-8111-111111111111',
    revision: 0,
    policyDigest: 'a'.repeat(64),
    endpoint: 'https://127.0.0.1/v1/opamp',
    stage: 'overlap',
    stageGeneration: 1,
    state: 'active',
    members: [member],
    deadline: new Date(now.getTime() + 60000),
    receiptMaxAgeMs: 5000,
    issuerGenerations: { old: 10, next: 20 },
    roots: {
      old: { server: fp('AA'), client: fp('BB') },
      next: { server: fp('CC'), client: fp('DD') },
    },
    createdAt: new Date(now.getTime() - 2000),
    audits: [],
  };
}
function cloneMockRolloverJob(job: RootRolloverJob): RootRolloverJob {
  const copied = structuredClone(job);
  // Node's structuredClone returns Dates outside Jest's validating realm.
  // Recreate the declared durable Date fields while retaining deep isolation.
  copied.deadline = new Date(copied.deadline.getTime());
  copied.createdAt = new Date(copied.createdAt.getTime());
  if (copied.completedAt)
    copied.completedAt = new Date(copied.completedAt.getTime());
  for (const member of copied.members) {
    if (member.offer) {
      member.offer.issuedAt = new Date(member.offer.issuedAt.getTime());
      member.offer.expiresAt = new Date(member.offer.expiresAt.getTime());
    }
    if (member.receipt)
      member.receipt.receivedAt = new Date(member.receipt.receivedAt.getTime());
  }
  return copied;
}

describe('durable root rollover invariants (source-only)', () => {
  it('keeps mocked persistence dates in the validating realm and isolates nested evidence', () => {
    const original = state();
    const copied = cloneMockRolloverJob(original);
    expect(Object.prototype.toString.call(copied.deadline)).toBe(
      '[object Date]',
    );
    expect(copied.deadline).toBeInstanceOf(Date);
    expect(copied.createdAt).toBeInstanceOf(Date);
    expect(copied.members[0].offer!.issuedAt).toBeInstanceOf(Date);
    expect(copied.members[0].offer!.expiresAt).toBeInstanceOf(Date);
    expect(copied.members[0].receipt!.receivedAt).toBeInstanceOf(Date);
    expect(validateRootRolloverJob(copied)).toEqual(original);
    copied.deadline.setTime(0);
    copied.members[0].receipt!.receivedAt.setTime(0);
    expect(original.deadline.getTime()).toBeGreaterThan(0);
    expect(original.members[0].receipt!.receivedAt.getTime()).toBeGreaterThan(
      0,
    );
    expect(() =>
      validateRootRolloverJob({ ...original, deadline: new Date(NaN) }),
    ).toThrow();
  });
  it('validates bounded durable data rather than trusting model casts', () => {
    expect(validateRootRolloverJob(state())).toEqual(state());
    expect(() =>
      validateRootRolloverJob({ ...state(), stageGeneration: 2 }),
    ).toThrow('Invalid');
    expect(() =>
      validateRootRolloverJob({
        ...state(),
        members: [state().members[0], state().members[0]],
      }),
    ).toThrow('Invalid');
    expect(() =>
      validateRootRolloverJob({ ...state(), bypass: true }),
    ).toThrow();
  });
  it('requires the exact current team/enrollment/instance/role frozen identity', () => {
    expect(getRootRolloverMember(state(), identity).enrollmentId).toBe(
      identity.enrollmentId,
    );
    for (const change of [
      { teamId: '4'.repeat(24) },
      { enrollmentId: '4'.repeat(24) },
      { instanceUid: '4'.repeat(32) },
      { role: 'gateway' as const },
    ])
      expect(() =>
        getRootRolloverMember(state(), { ...identity, ...change }),
      ).toThrow('frozen');
  });
  it('does not advance with missing, stale, future, expired or prior-stage proof', () => {
    expect(() => assertRootRolloverAdvance(state(), now)).not.toThrow();
    for (const mutate of [
      (job: RootRolloverJob) => {
        delete job.members[0].receipt;
      },
      (job: RootRolloverJob) => {
        job.members[0].receipt!.receivedAt = new Date(now.getTime() - 5000);
      },
      (job: RootRolloverJob) => {
        job.members[0].receipt!.receivedAt = new Date(now.getTime() + 1);
      },
      (job: RootRolloverJob) => {
        job.deadline = now;
      },
      (job: RootRolloverJob) => {
        job.stage = 'converge';
        job.stageGeneration = 2;
      },
      (job: RootRolloverJob) => {
        job.state = 'blocked';
      },
    ]) {
      const job = state();
      mutate(job);
      expect(() => assertRootRolloverAdvance(job, now)).toThrow();
    }
  });
  it('requires actual new issuer proof through convergence and retirement', () => {
    const job = state();
    job.stage = 'converge';
    job.stageGeneration = 2;
    Object.assign(job.members[0].offer!, {
      stage: 'converge',
      stageGeneration: 2,
      requestedIssuerGeneration: 20,
    });
    expect(() => assertRootRolloverAdvance(job, now)).toThrow(
      'native leaf proof',
    );
    job.members[0].offer!.issuerGeneration = 20;
    job.members[0].receipt!.issuerGeneration = 20;
    expect(() => assertRootRolloverAdvance(job, now)).not.toThrow();
  });
  it('keeps exact pending offer nonce on replay and rotates it for new settings, leaf or expiry', () => {
    const job = state();
    const member = job.members[0];
    const certificate = {
      generation: 1,
      issuerGeneration: 10,
      csrHash: 'e'.repeat(64),
      correlationId: 'intent',
      serial: 'f'.repeat(40),
      certificate: 'public certificate',
      fingerprint: fp('AA'),
      expiresAt: job.deadline,
      auditCompleted: true,
    };
    const replay = nextRootRolloverOffer(
      job,
      member,
      certificate,
      'd'.repeat(64),
      now,
    );
    expect(replay.control.nonce).toBe(member.offer!.nonce);
    expect(replay.replay).toBe(member.offer);
    for (const [cert, hash, time] of [
      [certificate, 'e'.repeat(64), now],
      [
        {
          ...certificate,
          generation: 2,
          fingerprint: fp('BB'),
          issuerGeneration: 20,
        },
        'd'.repeat(64),
        now,
      ],
      [certificate, 'd'.repeat(64), new Date(now.getTime() + 1000)],
    ] as const) {
      const result = nextRootRolloverOffer(job, member, cert, hash, time);
      expect(result.control.nonce).not.toBe(member.offer!.nonce);
      expect(result.replay).toBeUndefined();
      expect(result.control.stageGeneration).toBe(1);
    }
  });
  it('offers the next phase despite old receipt and requests new issuer before new leaf exists', () => {
    const job = state();
    job.stage = 'converge';
    job.stageGeneration = 2;
    const certificate = {
      generation: 1,
      issuerGeneration: 10,
      csrHash: 'e'.repeat(64),
      correlationId: 'intent',
      serial: 'f'.repeat(40),
      certificate: 'old leaf',
      fingerprint: fp('AA'),
      expiresAt: job.deadline,
      auditCompleted: true,
    };
    const result = nextRootRolloverOffer(
      job,
      job.members[0],
      certificate,
      'd'.repeat(64),
      now,
    );
    expect(result.control.stage).toBe('converge');
    expect(result.control.requestedIssuerGeneration).toBe(20);
    expect(result.control.nonce).not.toBe(job.members[0].offer!.nonce);
    expect(job.members[0].receipt!.issuerGeneration).toBe(10);
  });
});

// This adapter exercises source call order and CAS predicates only. It cannot
// establish Mongo snapshot isolation, replication, rollback or transaction races.
describe('initial API rollover integration with mocked persistence', () => {
  const fixtures: Awaited<ReturnType<typeof createCertificateFixture>>[] = [];
  let policy: config.RootRolloverDescriptor;
  let job: RootRolloverJob;
  let record: AgentConnectionIdentity;
  let guard = { _id: 'deployment', revision: 0, operationId: state()._id };
  const session = {
    startTransaction: jest.fn(),
    commitTransaction: jest.fn(async () => undefined),
    abortTransaction: jest.fn(async () => undefined),
    endSession: jest.fn(async () => undefined),
    inTransaction: jest.fn(() => true),
  };
  const capabilities = [
    {
      key: 'clicksec.supervisor.connection.version',
      value: { stringValue: '1' },
    },
    {
      key: 'clicksec.supervisor.certificates',
      value: { stringValue: 'enabled' },
    },
    {
      key: 'clicksec.supervisor.root_rollover.version',
      value: { stringValue: '1' },
    },
  ];
  const agent: Agent = {
    instanceUid: Buffer.from(identity.instanceUid, 'hex'),
    enrollmentId: identity.enrollmentId,
    team: identity.teamId,
    role: 'edge',
    labels: {},
    capabilities: 256,
    sequenceNum: 1,
    lastSeen: new Date(),
    agentDescription: {
      identifyingAttributes: [],
      nonIdentifyingAttributes: capabilities,
    },
  };
  function query<T>(get: () => T) {
    const value = {
      session: (_session?: unknown) => value,
      lean: async () => get(),
      then: (
        resolve: (result: T) => unknown,
        reject: (error: unknown) => unknown,
      ) => Promise.resolve(get()).then(resolve, reject),
    };
    return value;
  }
  function getPath(object: unknown, path: string): unknown {
    let value = object;
    for (const part of path.split('.')) {
      if (!value || typeof value !== 'object') return undefined;
      value = (value as Record<string, unknown>)[part];
    }
    return value;
  }
  function setPath(object: object, path: string, value: unknown) {
    const parts = path.split('.');
    let current = object as Record<string, unknown>;
    for (const key of parts.slice(0, -1)) {
      if (!current[key] || typeof current[key] !== 'object') current[key] = {};
      current = current[key] as Record<string, unknown>;
    }
    current[parts[parts.length - 1]] = value;
  }
  function fixtureObject(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('Mock persistence requires an explicit object');
    return Object.fromEntries(Object.entries(value));
  }
  function matches(object: object, filter: unknown) {
    return Object.entries(fixtureObject(filter)).every(([key, expected]) => {
      const actual = getPath(object, key);
      if (expected && typeof expected === 'object' && '$exists' in expected)
        return (actual !== undefined) === expected.$exists;
      return String(actual) === String(expected);
    });
  }
  function mutate(object: object, input: unknown) {
    const update = fixtureObject(input);
    for (const [key, value] of Object.entries(fixtureObject(update.$set ?? {})))
      setPath(object, key, value);
    for (const [key, value] of Object.entries(
      fixtureObject(update.$inc ?? {}),
    )) {
      if (typeof value !== 'number' || !Number.isFinite(value))
        throw new Error('Mock persistence requires finite numeric increments');
      setPath(object, key, Number(getPath(object, key)) + value);
    }
    for (const key of Object.keys(fixtureObject(update.$unset ?? {}))) {
      const parts = key.split('.');
      const parent =
        parts.length === 1
          ? object
          : getPath(object, parts.slice(0, -1).join('.'));
      if (parent && typeof parent === 'object')
        Reflect.deleteProperty(parent, parts[parts.length - 1]);
    }
  }
  beforeAll(async () => {
    fixtures.push(
      await createCertificateFixture(),
      await createCertificateFixture(),
    );
    const material = (
      fixture: (typeof fixtures)[number],
      generation: number,
    ) => ({
      server: {
        generation,
        caFile: fixture.path('server-ca.crt'),
        certificateFile: fixture.path('server.crt'),
        keyFile: fixture.path('server.key'),
      },
      client: { ...fixture.issuer, generation },
    });
    policy = {
      version: 2,
      endpoint: 'https://127.0.0.1/v1/opamp',
      operationId: state()._id,
      materials: {
        old: material(fixtures[0], 10),
        next: material(fixtures[1], 20),
      },
    };
  });
  afterAll(async () => {
    for (const fixture of fixtures) {
      const directory = dirname(fixture.path('server.crt'));
      await fixture.files.close();
      await expect(stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });
  beforeEach(async () => {
    const initialCSR = await fixtures[0].client('initial');
    const leaf = await signAgentCSR({
      ...identity,
      csr: initialCSR.csr,
      serial: '1'.repeat(40),
      issuer: policy.materials.old.client,
    });
    const selected = await previewRootRolloverTLS(policy, 'overlap');
    job = {
      ...state(),
      policyDigest: selected.policyDigest,
      roots: selected.roots,
      deadline: new Date(Date.now() + 60000),
      createdAt: new Date(Date.now() - 1000),
      receiptMaxAgeMs: 10000,
      members: [
        {
          ...identity,
          initialGeneration: 1,
          initialFingerprint: leaf.fingerprint,
        },
      ],
      audits: [],
    };
    record = {
      team: new mongoose.Types.ObjectId(identity.teamId),
      enrollmentId: new mongoose.Types.ObjectId(identity.enrollmentId),
      instanceUid: identity.instanceUid,
      role: identity.role,
      generation: 1,
      active: {
        ...leaf,
        generation: 1,
        issuerGeneration: 10,
        csrHash: 'f'.repeat(64),
        correlationId: '22222222-2222-4222-8222-222222222222',
        serial: '1'.repeat(40),
        observedAt: new Date(),
        auditCompleted: true,
      },
    };
    guard = { _id: 'deployment', revision: 0, operationId: job._id };
    jest.spyOn(config, 'getConnectionConfig').mockResolvedValue(policy);
    jest
      .spyOn(mongoose, 'startSession')
      .mockResolvedValue(session as unknown as ClientSession);
    jest
      .spyOn(RootRolloverGuardModel, 'findById')
      .mockImplementation(
        () =>
          query(() => ({ ...guard })) as unknown as ReturnType<
            typeof RootRolloverGuardModel.findById
          >,
      );
    jest
      .spyOn(RootRolloverModel, 'findById')
      .mockImplementation(
        () =>
          query(() => cloneMockRolloverJob(job)) as unknown as ReturnType<
            typeof RootRolloverModel.findById
          >,
      );
    jest
      .spyOn(RootRolloverGuardModel, 'updateOne')
      .mockImplementation((filter, update) => {
        if (!matches(guard, filter))
          return Promise.resolve({ modifiedCount: 0 }) as unknown as ReturnType<
            typeof RootRolloverGuardModel.updateOne
          >;
        mutate(guard, update);
        return Promise.resolve({ modifiedCount: 1 }) as unknown as ReturnType<
          typeof RootRolloverGuardModel.updateOne
        >;
      });
    jest
      .spyOn(RootRolloverModel, 'updateOne')
      .mockImplementation((filter, update) => {
        if (!matches(job, filter))
          return Promise.resolve({ modifiedCount: 0 }) as unknown as ReturnType<
            typeof RootRolloverModel.updateOne
          >;
        mutate(job, update);
        return Promise.resolve({ modifiedCount: 1 }) as unknown as ReturnType<
          typeof RootRolloverModel.updateOne
        >;
      });
    jest.spyOn(AgentConnectionModel, 'findOne').mockImplementation(
      () =>
        query(() => ({
          ...record,
          active: record.active ? { ...record.active } : undefined,
          pending: record.pending ? { ...record.pending } : undefined,
        })) as unknown as ReturnType<typeof AgentConnectionModel.findOne>,
    );
    jest
      .spyOn(AgentConnectionModel, 'exists')
      .mockImplementation(
        () =>
          query(() => true) as unknown as ReturnType<
            typeof AgentConnectionModel.exists
          >,
      );
    jest
      .spyOn(AgentConnectionModel, 'init')
      .mockResolvedValue(new AgentConnectionModel(record));
    jest
      .spyOn(AgentConnectionModel, 'findOneAndUpdate')
      .mockImplementation((filter, update) => {
        if (matches(record, filter)) mutate(record, update);
        return query(() => ({ ...record })) as unknown as ReturnType<
          typeof AgentConnectionModel.findOneAndUpdate
        >;
      });
    jest
      .spyOn(AgentConnectionModel, 'updateOne')
      .mockImplementation((filter, update) => {
        if (!matches(record, filter))
          return Promise.resolve({
            matchedCount: 0,
            modifiedCount: 0,
          }) as unknown as ReturnType<typeof AgentConnectionModel.updateOne>;
        mutate(record, update);
        return Promise.resolve({
          matchedCount: 1,
          modifiedCount: 1,
        }) as unknown as ReturnType<typeof AgentConnectionModel.updateOne>;
      });
    jest
      .spyOn(AgentModel, 'exists')
      .mockImplementation(
        () =>
          query(() => true) as unknown as ReturnType<typeof AgentModel.exists>,
      );
    jest.spyOn(AgentModel.collection, 'updateOne').mockImplementation(filter =>
      Promise.resolve({
        acknowledged: true,
        matchedCount:
          String(filter._id) === identity.enrollmentId &&
          String(filter.team) === identity.teamId &&
          filter.instanceUid === identity.instanceUid &&
          filter.role === identity.role
            ? 1
            : 0,
        modifiedCount: 1,
        upsertedCount: 0,
        upsertedId: null,
      }),
    );
    jest
      .spyOn(audit, 'beginAudit')
      .mockImplementation(async input => input.correlationId!);
    jest.spyOn(audit, 'completeAudit').mockResolvedValue(undefined);
    Object.values(session).forEach(value => value.mockClear());
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });
  const receiptAttrs = (offer: {
    hash: Buffer;
    opamp: { headers: { headers: { key: string; value: string }[] } };
  }) => {
    const encoded = offer.opamp.headers.headers.find(
      value => value.key === ROOT_ROLLOVER_HEADER,
    )!.value;
    return [
      {
        key: ROOT_ROLLOVER_RECEIPT,
        value: {
          stringValue: JSON.stringify({
            ...JSON.parse(encoded),
            offerHash: offer.hash.toString('hex'),
          }),
        },
      },
    ];
  };
  async function offered(csr?: Buffer) {
    const result = await buildAgentConnectionOffer({
      agent,
      credential: 'current',
      currentCredential: 'current',
      csr,
    });
    expect(result.offer).toBeDefined();
    return result.offer!;
  }
  it('keeps old native admission live after stage advance, then new CSR/promotion/fresh ACK completes all phases', async () => {
    const old = await offered();
    const oldReceipt = receiptAttrs(old);
    await admitAgentCertificate({
      ...identity,
      fingerprint: record.active!.fingerprint,
      enrolledByToken: false,
      currentAttributes: oldReceipt,
    });
    expect(job.members[0].receipt).toBeDefined();
    await advanceRootRollover(
      policy,
      true,
      {
        actorId: 'operator:test',
        reason: 'Local source rollover test',
      },
      {
        stage: job.stage,
        stageGeneration: job.stageGeneration,
        revision: job.revision,
        policyDigest: job.policyDigest,
      },
    );
    expect(job.stage).toBe('converge');
    expect(job.members[0].offer).toBeUndefined();
    await expect(
      admitAgentCertificate({
        ...identity,
        fingerprint: record.active!.fingerprint,
        enrolledByToken: false,
        currentAttributes: oldReceipt,
      }),
    ).resolves.toBeUndefined();
    expect(job.members[0].receipt).toBeUndefined();
    const transition = await offered();
    expect(transition.opamp.certificate!.caCert.toString()).toBe(
      await fixtures[0].files.read(fixtures[0].path('client-ca.crt')),
    );
    expect(
      JSON.parse(
        transition.opamp.headers.headers.find(
          value => value.key === ROOT_ROLLOVER_HEADER,
        )!.value,
      ).requestedIssuerGeneration,
    ).toBe(20);
    const next = await fixtures[1].client('replacement');
    const replacement = await offered(next.csr);
    expect(replacement.opamp.certificate!.caCert.toString()).toBe(
      await fixtures[1].files.read(fixtures[1].path('client-ca.crt')),
    );
    expect(record.pending?.issuerGeneration).toBe(20);
    expect(job.stageGeneration).toBe(2);
    expect(job.members[0].offer!.nonce).not.toBe(
      JSON.parse(
        transition.opamp.headers.headers.find(
          value => value.key === ROOT_ROLLOVER_HEADER,
        )!.value,
      ).nonce,
    );
    await admitAgentCertificate({
      ...identity,
      fingerprint: record.pending!.fingerprint,
      enrolledByToken: false,
      currentAttributes: receiptAttrs(replacement),
    });
    expect(record.pending).toBeUndefined();
    expect(job.members[0].receipt!.issuerGeneration).toBe(20);
    await advanceRootRollover(
      policy,
      true,
      {
        actorId: 'operator:test',
        reason: 'Local source rollover test',
      },
      {
        stage: job.stage,
        stageGeneration: job.stageGeneration,
        revision: job.revision,
        policyDigest: job.policyDigest,
      },
    );
    const retired = await offered();
    expect(
      retired.opamp.tls!.caPemContents.match(/BEGIN CERTIFICATE/g),
    ).toHaveLength(1);
    await admitAgentCertificate({
      ...identity,
      fingerprint: record.active!.fingerprint,
      enrolledByToken: false,
      currentAttributes: receiptAttrs(retired),
    });
    await advanceRootRollover(
      policy,
      true,
      {
        actorId: 'operator:test',
        reason: 'Local source rollover test',
      },
      {
        stage: job.stage,
        stageGeneration: job.stageGeneration,
        revision: job.revision,
        policyDigest: job.policyDigest,
      },
    );
    expect(job.state).toBe('complete');
    expect(job.audits).toHaveLength(3);
    expect(session.startTransaction).toHaveBeenCalledWith({
      readConcern: { level: 'snapshot' },
      writeConcern: { w: 'majority' },
    });
  });
  it('does not turn duplicate or missing current-message proof into convergence or an authentication deadlock', async () => {
    const offer = await offered();
    const receipt = receiptAttrs(offer);
    await expect(
      admitAgentCertificate({
        ...identity,
        fingerprint: record.active!.fingerprint,
        enrolledByToken: false,
        currentAttributes: [...receipt, ...receipt],
      }),
    ).resolves.toBeUndefined();
    expect(job.members[0].receipt).toBeUndefined();
    await expect(
      admitAgentCertificate({
        ...identity,
        fingerprint: record.active!.fingerprint,
        enrolledByToken: false,
      }),
    ).resolves.toBeUndefined();
    expect(job.members[0].receipt).toBeUndefined();
  });
  it('serializes urgent revocation and blocks the frozen job instead of rejecting revocation', async () => {
    await revokeAgentCertificate({
      teamId: identity.teamId,
      instanceUid: identity.instanceUid,
      expectedGeneration: 1,
      reason: 'Local compromised leaf test',
    });
    expect(record.revokedAt).toBeInstanceOf(Date);
    expect(job.state).toBe('blocked');
    expect(record.revocation?.auditCompleted).toBe(true);
    await expect(
      admitAgentCertificate({
        ...identity,
        fingerprint: record.active!.fingerprint,
        enrolledByToken: false,
      }),
    ).rejects.toThrow('blocked');
  });
  it('aborts a single aggregate CAS failure without retrying the callback', async () => {
    jest
      .mocked(RootRolloverGuardModel.updateOne)
      .mockResolvedValueOnce({ modifiedCount: 0 } as Awaited<
        ReturnType<typeof RootRolloverGuardModel.updateOne>
      >);
    const work = jest.fn();
    await expect(
      withRootRolloverFence({ operation: 'revoke', identity }, work),
    ).rejects.toThrow('aggregate changed');
    expect(work).not.toHaveBeenCalled();
    expect(session.abortTransaction).toHaveBeenCalledTimes(1);
    expect(session.commitTransaction).not.toHaveBeenCalled();
  });
  it('refuses stale preview stage/revision and unfenced v1 issuance during the frozen job', async () => {
    const offer = await offered();
    await admitAgentCertificate({
      ...identity,
      fingerprint: record.active!.fingerprint,
      enrolledByToken: false,
      currentAttributes: receiptAttrs(offer),
    });
    const revision = job.revision;
    await expect(
      advanceRootRollover(
        policy,
        true,
        { actorId: 'operator:test', reason: 'Local source rollover test' },
        {
          stage: 'converge',
          stageGeneration: 2,
          revision,
          policyDigest: job.policyDigest,
        },
      ),
    ).rejects.toThrow('operator preview changed');
    expect(job.stage).toBe('overlap');
    expect(job.revision).toBe(revision);
    const work = jest.fn();
    await expect(
      withRootRolloverFence({ operation: 'issue', identity }, work),
    ).rejects.toThrow('policy or enrollment boundary');
    expect(work).not.toHaveBeenCalled();
  });
  it('uses frozen memory issuer material after private paths change', async () => {
    const signer = await captureAgentIssuer(policy.materials.old.client);
    const path = policy.materials.old.client.keyFile;
    const original = await fixtures[0].files.read(path);
    try {
      await fixtures[0].files.write(path, 'changed private path');
      const csr = await fixtures[0].client('snapshot');
      const leaf = await signAgentCSR({
        ...identity,
        csr: csr.csr,
        serial: '2'.repeat(40),
        issuer: policy.materials.old.client,
        frozenIssuer: signer,
      });
      expect(leaf.fingerprint).toBeDefined();
      expect(JSON.stringify(leaf)).not.toContain('PRIVATE KEY');
    } finally {
      await fixtures[0].files.write(path, original);
    }
  });

  it('refreshes each server context before application admission without binding a listener', async () => {
    const contexts = new EventEmitter();
    const setSecureContext = jest.fn();
    Object.assign(contexts, { setSecureContext });
    jest
      .spyOn(https, 'createServer')
      .mockReturnValue(
        contexts as unknown as ReturnType<typeof https.createServer>,
      );
    jest
      .spyOn(config, 'loadConnectionTLS')
      .mockImplementation(async () =>
        previewRootRolloverTLS(policy, job.stage),
      );
    let applied: () => void = () => undefined;
    const delivered = new Promise<void>(resolve => {
      applied = resolve;
    });
    const app = jest.fn(() => applied());
    const server = await createPrivateOpampServer(
      app as unknown as express.Express,
    );
    try {
      job.stage = 'converge';
      job.stageGeneration = 2;
      contexts.emit('request', {}, { end: jest.fn() });
      await delivered;
      expect(app).toHaveBeenCalledTimes(1);
      const next = await previewRootRolloverTLS(policy, 'converge');
      expect(setSecureContext).toHaveBeenCalledWith({
        cert: next.cert,
        key: next.key,
        ca: next.clientCA,
        minVersion: 'TLSv1.2',
      });
      expect(
        nativeClientFingerprint({
          authorized: true,
          headers: { 'X-Client-Cert': record.active!.certificate },
        }),
      ).toBeUndefined();
    } finally {
      server.emit('close');
    }
  });
});
