import { randomUUID } from 'node:crypto';

import type { createCertificateLifecycleHarness } from '@/fleet/__tests__/certificateLifecycleHarness';
import { AgentConnectionModel } from '@/models/agentConnection';

/** Simulate a hard interruption after durable intent but before revoke effect. */
export async function provePendingRevocationRefusal(
  harness: Awaited<ReturnType<typeof createCertificateLifecycleHarness>>,
  identity: (typeof harness.identities)[number],
  reason: string,
) {
  const active = await AgentConnectionModel.findOne({
    instanceUid: identity.instanceUid,
  }).orFail();
  await AgentConnectionModel.updateOne(
    { _id: active._id },
    {
      $set: {
        revocation: {
          correlationId: randomUUID(),
          reason,
          fromGeneration: active.generation,
          toGeneration: active.generation + 1,
          auditCompleted: false,
        },
      },
    },
  );
  try {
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
  } finally {
    await AgentConnectionModel.updateOne(
      { _id: active._id },
      { $unset: { revocation: '' } },
    );
  }
}
