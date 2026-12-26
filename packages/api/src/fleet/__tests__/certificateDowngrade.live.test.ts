import { createCertificateLifecycleHarness } from '@/fleet/__tests__/certificateLifecycleHarness';
import { AgentModel } from '@/models/agent';

const uri = process.env.CLICKSEC_CERTIFICATE_PROOF_MONGO;
const live = uri ? describe : describe.skip;
live('durable certificate admission policy', () => {
  jest.setTimeout(45_000);
  let harness: Awaited<ReturnType<typeof createCertificateLifecycleHarness>>;
  beforeAll(async () => {
    harness = await createCertificateLifecycleHarness(uri!);
  });
  afterAll(async () => {
    if (harness) await harness.close();
  });
  it('keeps an issued incarnation bound to mTLS when the issuer policy is omitted or disabled', async () => {
    const item = await harness.enroll('gateway', 'durable-gateway');
    const identity = item.identity;
    expect(
      (
        await harness.post({
          uid: identity.instanceUid,
          role: identity.role,
          token: identity.token,
          certificate: item.receipt.certificate,
          key: item.client.key,
        })
      ).status,
    ).toBe(200);
    const before = await AgentModel.findOne({
      instanceUid: identity.instanceUid,
    })
      .lean()
      .orFail();
    expect(before.requiresClientCertificate).toBe(true);
    const policyFile = harness.certificates.path('policy.json');
    const encoded = await harness.certificates.files.read(policyFile);
    try {
      const policy = JSON.parse(encoded);
      delete policy.issuer;
      await harness.certificates.files.write(
        policyFile,
        JSON.stringify(policy),
      );
      expect(
        (
          await harness.post({
            uid: identity.instanceUid,
            role: identity.role,
            token: identity.token,
          })
        ).status,
      ).toBe(401);
      delete process.env.CLICKSEC_OPAMP_CONNECTION_CONFIG_FILE;
      expect(
        (
          await harness.post({
            uid: identity.instanceUid,
            role: identity.role,
            token: identity.token,
          })
        ).status,
      ).toBe(401);
      expect(
        await AgentModel.findOne({ instanceUid: identity.instanceUid })
          .lean()
          .orFail(),
      ).toEqual(before);
    } finally {
      process.env.CLICKSEC_OPAMP_CONNECTION_CONFIG_FILE = policyFile;
      await harness.certificates.files.write(policyFile, encoded);
    }
  });
});
