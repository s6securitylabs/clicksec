import { createCertificateLifecycleHarness } from '@/fleet/__tests__/certificateLifecycleHarness';
import { provePendingRevocationRefusal } from '@/fleet/__tests__/certificateRevocationFixture';
import { prepareAgentCertificate } from '@/fleet/certificateIssuance';
import {
  previewAgentCertificateRevocation,
  revokeAgentCertificate,
} from '@/fleet/certificateManagement';
import { AgentModel } from '@/models/agent';
import { AgentConnectionModel } from '@/models/agentConnection';
import PrivilegedAudit from '@/models/privilegedAudit';

const uri = process.env.CLICKSEC_CERTIFICATE_PROOF_MONGO;
const live = uri ? describe : describe.skip;
live('native HTTPS durable client certificate lifecycle', () => {
  jest.setTimeout(45_000);
  let harness: Awaited<ReturnType<typeof createCertificateLifecycleHarness>>;
  beforeAll(async () => {
    harness = await createCertificateLifecycleHarness(uri!);
  });
  afterAll(async () => {
    if (harness) await harness.close();
  });
  it('binds two independently enrolled agents only after verified reconnect and refuses missing/foreign/invalid/expired certificates without mutations', async () => {
    const { certificates, post, enroll, teams } = harness;
    const a = await enroll('edge', 'agent-a');
    const b = await enroll('gateway', 'agent-b');
    for (const item of [a, b]) {
      expect(
        (
          await post({
            uid: item.identity.instanceUid,
            role: item.identity.role,
            token: item.identity.token,
            certificate: item.receipt.certificate,
            key: item.client.key,
          })
        ).status,
      ).toBe(200);
      const active = await AgentConnectionModel.findOne({
        instanceUid: item.identity.instanceUid,
      }).orFail();
      expect(active.active?.fingerprint).toBe(item.receipt.fingerprint);
      expect(active.pending).toBeUndefined();
      expect(
        await PrivilegedAudit.findOne({
          correlationId: item.receipt.correlationId,
          teamId: item.identity.teamId,
        }).lean(),
      ).toMatchObject({ outcome: 'allowed' });
    }
    const before = await AgentModel.findOne({
      instanceUid: a.identity.instanceUid,
    })
      .lean()
      .orFail();
    const auditCount = await PrivilegedAudit.countDocuments({
      teamId: { $in: teams },
    });
    expect(
      (
        await post({
          uid: a.identity.instanceUid,
          role: 'edge',
          token: a.identity.token,
          forgedFingerprint: a.receipt.fingerprint,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await post({
          uid: a.identity.instanceUid,
          role: 'edge',
          token: a.identity.token,
          certificate: b.receipt.certificate,
          key: b.client.key,
        })
      ).status,
    ).toBe(401);
    const expired = await certificates.client('expired-client', true);
    expect(
      (
        await post({
          uid: a.identity.instanceUid,
          role: 'edge',
          token: a.identity.token,
          certificate: expired.certificate,
          key: expired.key,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await post({
          uid: a.identity.instanceUid,
          role: 'edge',
          token: a.identity.token,
          certificate: await certificates.files.read(
            certificates.path('foreign-ca.crt'),
          ),
          key: await certificates.files.read(
            certificates.path('foreign-ca.key'),
          ),
        })
      ).status,
    ).toBe(401);
    await expect(
      post({
        uid: a.identity.instanceUid,
        role: 'edge',
        token: a.identity.token,
        certificate: a.receipt.certificate,
        key: a.client.key,
        ca: await certificates.files.read(certificates.path('client-ca.crt')),
      }),
    ).rejects.toThrow();
    expect(
      await AgentModel.findOne({ instanceUid: a.identity.instanceUid })
        .lean()
        .orFail(),
    ).toEqual(before);
    expect(
      await PrivilegedAudit.countDocuments({ teamId: { $in: teams } }),
    ).toBe(auditCount);
  });
  it('recovers one persisted CSR intent after issuer failure/restart, then retires the prior fingerprint after authenticated rotation', async () => {
    const { certificates, post, identities } = harness;
    const identity = identities[0];
    const old = await AgentConnectionModel.findOne({
      instanceUid: identity.instanceUid,
    }).orFail();
    const renewal = await certificates.client('agent-a-renewal');
    const keyFile = certificates.path('client-ca.key');
    const key = await certificates.files.read(keyFile);
    await certificates.files.write(keyFile, 'invalid issuer key');
    await expect(
      prepareAgentCertificate({
        ...identity,
        csr: renewal.csr,
        issuer: certificates.issuer,
      }),
    ).rejects.toThrow();
    const interrupted = await AgentConnectionModel.findOne({
      instanceUid: identity.instanceUid,
    }).orFail();
    expect(interrupted.pending?.generation).toBe(2);
    expect(interrupted.pending?.certificate).toBeUndefined();
    expect(
      await PrivilegedAudit.findOne({
        correlationId: interrupted.pending?.correlationId,
      }).lean(),
    ).toMatchObject({ outcome: 'pending' });
    await certificates.files.write(keyFile, key);
    await harness.restart();
    const receipts = await Promise.all(
      [1, 2].map(() =>
        prepareAgentCertificate({
          ...identity,
          csr: renewal.csr,
          issuer: certificates.issuer,
        }),
      ),
    );
    expect(receipts[0]).toEqual(receipts[1]);
    expect(receipts[0].correlationId).toBe(interrupted.pending?.correlationId);
    expect(
      await PrivilegedAudit.countDocuments({
        correlationId: receipts[0].correlationId,
        teamId: identity.teamId,
      }),
    ).toBe(1);
    expect(
      (
        await post({
          uid: identity.instanceUid,
          role: identity.role,
          token: identity.token,
          certificate: receipts[0].certificate,
          key: renewal.key,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await post({
          uid: identity.instanceUid,
          role: identity.role,
          token: identity.token,
          certificate: old.active?.certificate,
          key: identity.key,
        })
      ).status,
    ).toBe(401);
    identity.key = renewal.key;
    expect(
      await PrivilegedAudit.findOne({
        correlationId: receipts[0].correlationId,
        teamId: identity.teamId,
      }).lean(),
    ).toMatchObject({ outcome: 'allowed' });
    await expect(
      prepareAgentCertificate({
        ...identity,
        teamId: identities[1].teamId,
        csr: renewal.csr,
        issuer: certificates.issuer,
      }),
    ).rejects.toThrow();
  });
  it('previews without writes and audits one owned generation revocation which immediately refuses the current certificate', async () => {
    const identity = harness.identities[0];
    const active = await AgentConnectionModel.findOne({
      instanceUid: identity.instanceUid,
    }).orFail();
    const input = {
      teamId: identity.teamId,
      instanceUid: identity.instanceUid,
      expectedGeneration: active.generation,
      reason: 'Retire this independently owned agent credential',
    };
    const count = await PrivilegedAudit.countDocuments({
      teamId: identity.teamId,
    });
    expect(await previewAgentCertificateRevocation(input)).toMatchObject({
      generation: active.generation,
      state: 'active',
    });
    expect(
      await PrivilegedAudit.countDocuments({ teamId: identity.teamId }),
    ).toBe(count);
    await expect(
      revokeAgentCertificate({
        ...input,
        teamId: harness.identities[1].teamId,
      }),
    ).rejects.toThrow();
    await expect(
      revokeAgentCertificate({ ...input, expectedGeneration: 0 }),
    ).rejects.toThrow();
    await provePendingRevocationRefusal(harness, identity, input.reason);
    const results = await Promise.all([
      revokeAgentCertificate(input),
      revokeAgentCertificate(input),
    ]);
    expect(results[0]).toEqual(results[1]);
    expect(results[0]).toMatchObject({
      state: 'revoked',
      generation: active.generation + 1,
    });
    expect(
      await PrivilegedAudit.findOne({
        teamId: identity.teamId,
        correlationId: results[0].correlationId,
      }).lean(),
    ).toMatchObject({
      outcome: 'allowed',
      actorId: 'system:opamp-certificate-operator',
      reason: input.reason,
    });
    expect(
      (
        await harness.post({
          uid: identity.instanceUid,
          role: identity.role,
          token: identity.token,
          certificate: active.active?.certificate,
          key: identity.key,
        })
      ).status,
    ).toBe(401);
    const request = await harness.certificates.client('revoked-renewal');
    await expect(
      prepareAgentCertificate({
        ...identity,
        csr: request.csr,
        issuer: harness.certificates.issuer,
      }),
    ).rejects.toThrow('revoked');
    expect(
      await PrivilegedAudit.countDocuments({ teamId: identity.teamId }),
    ).toBe(count + 1);
  });
});
