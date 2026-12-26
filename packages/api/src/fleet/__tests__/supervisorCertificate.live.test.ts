import { createPrivateKey, X509Certificate } from 'node:crypto';

import { createCertificateLifecycleHarness } from '@/fleet/__tests__/certificateLifecycleHarness';
import { createSupervisorCertificateProcess } from '@/fleet/__tests__/supervisorCertificateProcess';
import { accelerateFirstSupervisorRenewal } from '@/fleet/__tests__/supervisorCertificateRenewalFixture';
import { AgentModel } from '@/models/agent';
import { AgentConnectionModel } from '@/models/agentConnection';
import PrivilegedAudit from '@/models/privilegedAudit';

const uri = process.env.CLICKSEC_CERTIFICATE_PROOF_MONGO;
const live =
  uri && process.env.CLICKSEC_SUPERVISOR_BINARY ? describe : describe.skip;
live('maintained supervisor native HTTPS connection lifecycle', () => {
  jest.setTimeout(150_000);
  let harness: Awaited<ReturnType<typeof createCertificateLifecycleHarness>>;
  const processes: Array<
    Awaited<ReturnType<typeof createSupervisorCertificateProcess>>
  > = [];
  const owned: Array<{ uid: string; teamId: string }> = [];
  const ownedByProcess = new Map<
    (typeof processes)[number],
    { uid: string; teamId: string }
  >();
  beforeAll(async () => {
    harness = await createCertificateLifecycleHarness(uri!);
  });
  afterAll(async () => {
    for (const process of processes) await process.close();
    if (harness) await harness.close();
  });

  it('enrolls two independent actual Collector processes through local CSRs and persists distinct client/server trust after authenticated reconnect', async () => {
    for (const role of ['edge', 'gateway'] as const) {
      const registration = await harness.register(role);
      const interruption =
        role === 'edge'
          ? accelerateFirstSupervisorRenewal(harness, registration.uid)
          : undefined;
      const process = await createSupervisorCertificateProcess({
        endpoint: harness.endpoint(),
        instanceUid: registration.uid,
        role,
        enrollmentToken: registration.rawToken,
        serverCA: await harness.certificates.files.read(
          harness.certificates.path('server-ca.crt'),
        ),
      });
      processes.push(process);
      owned.push({ uid: registration.uid, teamId: registration.team.id });
      ownedByProcess.set(process, {
        uid: registration.uid,
        teamId: registration.team.id,
      });
      process.start();
      if (interruption) {
        await process.waitFor(async () => interruption.interrupted());
        expect(Boolean((await process.state()).candidate)).toBe(true);
        await process.stop(true);
        interruption.releaseReply();
        await process.restart();
      }
      await process.waitFor(async () => {
        const receipt = await AgentConnectionModel.findOne({
          instanceUid: registration.uid,
        }).lean();
        if (
          !receipt?.active?.auditCompleted ||
          receipt.pending ||
          (role === 'edge' && receipt.generation < 2)
        )
          return false;
        try {
          const state = await process.state();
          return (
            !state.candidate &&
            new X509Certificate(state.active.certificate).fingerprint256 ===
              receipt.active.fingerprint
          );
        } catch {
          return false;
        }
      });
      const state = await process.state();
      expect(state.version).toBe(1);
      expect(state.instance).toBe(registration.uid);
      expect(Boolean(state.candidate)).toBe(false);
      const leaf = new X509Certificate(state.active.certificate);
      expect(leaf.subject).toBe(`CN=clicksec-instance-${registration.uid}`);
      expect(leaf.checkPrivateKey(createPrivateKey(state.active.key))).toBe(
        true,
      );
      expect(process.digest(state.active.ca)).toBe(
        process.digest(
          await harness.certificates.files.read(
            harness.certificates.path('server-ca.crt'),
          ),
        ),
      );
      expect(process.digest(state.active.ca)).not.toBe(
        process.digest(
          await harness.certificates.files.read(
            harness.certificates.path('client-ca.crt'),
          ),
        ),
      );
      expect(
        (
          await process.files.stat(
            `${process.storage}/clicksec_connection.json`,
          )
        ).mode & 0o777,
      ).toBe(0o600);
      const receipt = await AgentConnectionModel.findOne({
        instanceUid: registration.uid,
      }).orFail();
      if (role === 'edge') {
        expect(receipt.generation).toBe(2);
        expect(
          await PrivilegedAudit.countDocuments({
            teamId: registration.team.id,
            operation: 'agent_certificate.issue',
            outcome: 'allowed',
          }),
        ).toBe(2);
      }
      expect(receipt.active?.fingerprint).toBe(leaf.fingerprint256);
      expect(
        await PrivilegedAudit.findOne({
          teamId: registration.team.id,
          correlationId: receipt.active?.correlationId,
        }).lean(),
      ).toMatchObject({ outcome: 'allowed' });
      await process.waitFor(async () => {
        const agent = await AgentModel.findOne({
          instanceUid: registration.uid,
        }).lean();
        return agent?.health?.healthy === true;
      });
      interruption?.close();
    }
    const fingerprints = await Promise.all(
      owned.map(
        async item =>
          (
            await AgentConnectionModel.findOne({
              instanceUid: item.uid,
            }).orFail()
          ).active?.fingerprint,
      ),
    );
    expect(new Set(fingerprints).size).toBe(2);
  });

  it('recovers both identities from private durable credentials despite retired bootstrap tokens and API restart', async () => {
    for (const process of processes) await process.stop();
    await harness.restart();
    for (const process of processes) {
      const item = ownedByProcess.get(process);
      if (!item) throw new Error('Owned supervisor identity missing');
      const previous = await AgentModel.findOne({
        instanceUid: item.uid,
      }).orFail();
      const receipt = await AgentConnectionModel.findOne({
        instanceUid: item.uid,
      }).orFail();
      await process.restart();
      await process.waitFor(async () => {
        const agent = await AgentModel.findOne({
          instanceUid: item.uid,
        }).orFail();
        return (
          agent.lastSeen.getTime() > previous.lastSeen.getTime() &&
          agent.health?.healthy === true
        );
      });
      const recovered = await AgentConnectionModel.findOne({
        instanceUid: item.uid,
      }).orFail();
      expect(recovered.active?.fingerprint).toBe(receipt.active?.fingerprint);
      expect(recovered.generation).toBe(receipt.generation);
      expect(Boolean((await process.state()).candidate)).toBe(false);
    }
  });

  // Also needs the binaries of the release the update starts from.
  (process.env.CLICKSEC_PREVIOUS_SUPERVISOR_BINARY ? it : it.skip)(
    'keeps an enrolled identity through a supervisor update, a return to the previous release and a second update',
    async () => {
      const registration = await harness.register('edge');
      const updated = await createSupervisorCertificateProcess({
        endpoint: harness.endpoint(),
        instanceUid: registration.uid,
        role: 'edge',
        enrollmentToken: registration.rawToken,
        serverCA: await harness.certificates.files.read(
          harness.certificates.path('server-ca.crt'),
        ),
        release: 'previous',
      });
      processes.push(updated);
      let version: string | undefined;
      const seen = async (after: Date) => {
        await updated.waitFor(async () => {
          const agent = await AgentModel.findOne({
            instanceUid: registration.uid,
          }).lean();
          version = agent?.agentDescription?.identifyingAttributes.find(
            ({ key }) => key === 'service.version',
          )?.stringValue;
          return (
            version != null &&
            agent != null &&
            agent.lastSeen.getTime() > after.getTime() &&
            agent.health?.healthy === true
          );
        });
        return version;
      };
      updated.start();
      await updated.waitFor(async () => {
        const receipt = await AgentConnectionModel.findOne({
          instanceUid: registration.uid,
        }).lean();
        if (!receipt?.active?.auditCompleted || receipt.pending) return false;
        // The server is done first. Wait until the supervisor has saved the new
        // connection too, or the update would interrupt its enrollment.
        try {
          const state = await updated.state();
          return (
            !state.candidate &&
            new X509Certificate(state.active.certificate).fingerprint256 ===
              receipt.active.fingerprint
          );
        } catch {
          return false;
        }
      });
      const enrolledVersion = await seen(new Date(0));
      const enrolled = await AgentConnectionModel.findOne({
        instanceUid: registration.uid,
      }).orFail();
      const saved = await updated.state();
      const versions = [enrolledVersion];
      for (const release of ['current', 'previous', 'current'] as const) {
        await updated.stop();
        const before = new Date();
        await updated.restart(release);
        versions.push(await seen(before));
        const receipt = await AgentConnectionModel.findOne({
          instanceUid: registration.uid,
        }).orFail();
        expect(receipt.active?.fingerprint).toBe(enrolled.active?.fingerprint);
        expect(receipt.generation).toBe(enrolled.generation);
        const state = await updated.state();
        expect(state.instance).toBe(registration.uid);
        expect(state.active).toEqual(saved.active);
        expect(
          await AgentModel.countDocuments({ team: registration.team.id }),
        ).toBe(1);
      }
      // The agent really changed release each time.
      const [before, after] = versions;
      expect(after).not.toBe(before);
      expect(versions).toEqual([before, after, before, after]);
    },
  );

  it('refuses an actual supervisor with foreign server trust or another owned agent certificate before metadata effects', async () => {
    const foreign = await processes[0].state();
    for (const invalid of ['server-trust', 'foreign-client'] as const) {
      const registration = await harness.register('edge');
      const process = await createSupervisorCertificateProcess({
        endpoint: harness.endpoint(),
        instanceUid: registration.uid,
        role: 'edge',
        enrollmentToken: registration.rawToken,
        serverCA: await harness.certificates.files.read(
          harness.certificates.path(
            invalid === 'server-trust' ? 'foreign-ca.crt' : 'server-ca.crt',
          ),
        ),
        ...(invalid === 'foreign-client'
          ? {
              client: {
                certificate: foreign.active.certificate,
                key: foreign.active.key,
              },
            }
          : {}),
      });
      try {
        process.start();
        await process.waitFor(
          async () =>
            process.logMatches(
              invalid === 'server-trust'
                ? /certificate signed by unknown authority/
                : /401/,
            ),
          15_000,
        );
        expect(
          await AgentModel.countDocuments({ team: registration.team.id }),
        ).toBe(0);
        expect(
          await AgentConnectionModel.countDocuments({
            team: registration.team.id,
          }),
        ).toBe(0);
        expect(
          await PrivilegedAudit.countDocuments({
            teamId: registration.team.id,
          }),
        ).toBe(0);
      } finally {
        await process.close();
      }
    }
  });
});
