import { createHash } from 'node:crypto';

import {
  assertConnectionOwner,
  isPatchedConnectionAgent,
} from '@/fleet/agentConnection';
import { prepareAgentCertificate } from '@/fleet/certificateIssuance';
import {
  getConnectionConfig,
  loadConnectionTLS,
} from '@/fleet/connectionConfig';
import {
  getRootRolloverAuthority,
  getRootRolloverMember,
  nextRootRolloverOffer,
  withRootRolloverFence,
} from '@/fleet/rootRollover';
import { rootRolloverLeafIssuer } from '@/fleet/rootRolloverPolicy';
import {
  hasRootRolloverCapability,
  ROOT_ROLLOVER_HEADER,
} from '@/fleet/rootRolloverReceipt';
import { AgentConnectionModel } from '@/models/agentConnection';
import { RootRolloverModel } from '@/models/rootRollover';
import type { Agent } from '@/opamp/models/agent';
import { getCounter } from '@/utils/instrumentation';

const offers = getCounter('hyperdx.opamp.connection_offers', {
  description: 'Pinned connection offers by bounded outcome.',
});
export async function buildAgentConnectionOffer(input: {
  agent: Agent;
  credential?: string;
  currentCredential: string;
  csr?: Buffer;
}) {
  const policy = await getConnectionConfig();
  const supported =
    !!policy &&
    isPatchedConnectionAgent({
      capabilities: input.agent.capabilities,
      attributes: input.agent.agentDescription?.nonIdentifyingAttributes,
    });
  if (!policy || !supported) return { supported: false, acceptsCSR: false };
  const attributes =
    input.agent.agentDescription?.nonIdentifyingAttributes ?? [];
  const certificatesEnabled =
    attributes.filter(
      attribute =>
        attribute.key === 'clicksec.supervisor.certificates' &&
        attribute.value.stringValue === 'enabled',
    ).length === 1;
  const acceptsCSR = !!policy.issuer && certificatesEnabled;
  if (policy.version === 2) {
    if (!certificatesEnabled || !hasRootRolloverCapability(attributes))
      return { supported: false, acceptsCSR: false };
    const identity = {
      teamId: input.agent.team,
      enrollmentId: input.agent.enrollmentId,
      instanceUid: input.agent.instanceUid.toString('hex'),
      role: input.agent.role,
    };
    if (!identity.enrollmentId)
      throw new Error('Root rollover requires owned enrollment');
    const ownedIdentity = { ...identity, enrollmentId: identity.enrollmentId };
    const authority = await getRootRolloverAuthority(policy);
    if (authority.job.state === 'active')
      getRootRolloverMember(authority.job, ownedIdentity);
    if (input.csr)
      await prepareAgentCertificate({
        ...ownedIdentity,
        csr: input.csr,
        issuer: authority.tls.issuer,
        rootPolicy: policy,
      });
    return withRootRolloverFence(
      {
        operation: 'offer',
        identity: ownedIdentity,
        operationId: authority.job._id,
        policyDigest: authority.job.policyDigest,
        stageGeneration: authority.job.stageGeneration,
        policy,
      },
      async ({ session, job }) => {
        if (!job) throw new Error('Root rollover offer authority unavailable');
        const record = await AgentConnectionModel.findOne({
          team: identity.teamId,
          instanceUid: identity.instanceUid,
        })
          .session(session)
          .lean();
        if (!record && job.state === 'complete')
          return { supported: true, acceptsCSR: true };
        if (!record || record.revokedAt || record.revocation)
          throw new Error('Owned certificate offer unavailable');
        assertConnectionOwner(ownedIdentity, record);
        const certificate = record.pending?.certificate
          ? record.pending
          : record.active;
        if (
          !certificate?.certificate ||
          !certificate.fingerprint ||
          !certificate.expiresAt ||
          certificate.expiresAt <= new Date()
        )
          throw new Error('Owned current certificate offer unavailable');
        const caCert = rootRolloverLeafIssuer(
          authority.tls,
          certificate.certificate,
          certificate.issuerGeneration,
        );
        if (
          job.stage === 'retire' &&
          certificate.issuerGeneration !== job.issuerGenerations.next
        )
          throw new Error('Retired client issuer cannot be offered');
        const opamp = {
          destinationEndpoint: policy.endpoint,
          headers: {
            headers: [
              {
                key: 'Authorization',
                value: `Bearer ${input.currentCredential}`,
              },
            ],
          },
          heartbeatIntervalSeconds: 5,
          certificate: {
            cert: Buffer.from(certificate.certificate),
            caCert: Buffer.from(caCert),
          },
          tls: {
            caPemContents: authority.tls.serverCA,
            insecureSkipVerify: false,
            minVersion: '1.2',
          },
        };
        if (job.state === 'complete') {
          if (!input.csr && input.credential === input.currentCredential)
            return { supported: true, acceptsCSR: true };
          return {
            supported: true,
            acceptsCSR: true,
            offer: {
              hash: createHash('sha256').update(JSON.stringify(opamp)).digest(),
              opamp,
            },
          };
        }
        const member = getRootRolloverMember(job, ownedIdentity);
        const settingsDigest = createHash('sha256')
          .update(JSON.stringify(opamp))
          .digest('hex');
        const now = new Date();
        const next = nextRootRolloverOffer(
          job,
          member,
          certificate,
          settingsDigest,
          now,
        );
        opamp.headers.headers.push({
          key: ROOT_ROLLOVER_HEADER,
          value: JSON.stringify(next.control),
        });
        const hash = createHash('sha256')
          .update(JSON.stringify(opamp))
          .digest();
        if (next.replay && next.replay.offerHash !== hash.toString('hex'))
          throw new Error('Pending rollover nonce cannot bind another hash');
        if (!next.replay) {
          member.offer = {
            ...next.control,
            offerHash: hash.toString('hex'),
            issuedAt: now,
            expiresAt: new Date(
              Math.min(
                job.deadline.getTime(),
                certificate.expiresAt.getTime(),
                now.getTime() + job.receiptMaxAgeMs,
              ),
            ),
            certificateGeneration: certificate.generation,
            certificateFingerprint: certificate.fingerprint,
            issuerGeneration: certificate.issuerGeneration,
            settingsDigest,
          };
          delete member.receipt;
          const stored = await RootRolloverModel.updateOne(
            { _id: job._id, revision: job.revision, state: 'active' },
            { $set: { members: job.members }, $inc: { revision: 1 } },
            { session },
          );
          if (stored.modifiedCount !== 1)
            throw new Error('Root rollover offer changed');
        }
        offers.add(1, { outcome: 'rollover_offered' });
        return { supported: true, acceptsCSR: true, offer: { hash, opamp } };
      },
    );
  }
  if (input.csr && !acceptsCSR)
    throw new Error('Agent CSR capability is unsupported');
  const identity = {
    teamId: input.agent.team,
    enrollmentId: input.agent.enrollmentId,
    instanceUid: input.agent.instanceUid.toString('hex'),
    role: input.agent.role,
  };
  let receipt;
  const tls = await loadConnectionTLS(policy);
  if (input.csr && policy.issuer) {
    receipt = await prepareAgentCertificate({
      ...identity,
      csr: input.csr,
      issuer: policy.issuer,
    });
  } else if (acceptsCSR) {
    const record = await AgentConnectionModel.findOne({
      team: identity.teamId,
      instanceUid: identity.instanceUid,
    }).lean();
    if (record) {
      assertConnectionOwner(identity, record);
      receipt = record.pending?.certificate ? record.pending : record.active;
    }
    // Keep authenticated enrollment available until the CSR can offer both the
    // owned certificate and durable bearer together; no uncertified key bypass.
    if (!receipt?.certificate) return { supported, acceptsCSR };
  }
  if (!input.csr && input.credential === input.currentCredential)
    return { supported, acceptsCSR };
  const opamp = {
    destinationEndpoint: policy.endpoint,
    headers: {
      headers: [
        { key: 'Authorization', value: `Bearer ${input.currentCredential}` },
      ],
    },
    heartbeatIntervalSeconds: 5,
    ...(receipt?.certificate
      ? {
          certificate: {
            cert: Buffer.from(receipt.certificate),
            caCert: Buffer.from(tls?.clientCA ?? ''),
            // Private key stays on the agent: maintained CSR protocol omits it.
          },
        }
      : {}),
    ...(tls?.serverCA
      ? {
          tls: {
            caPemContents: tls.serverCA,
            insecureSkipVerify: false,
            minVersion: '1.2',
          },
        }
      : {}),
  };
  const hash = createHash('sha256').update(JSON.stringify(opamp)).digest();
  offers.add(1, { outcome: 'offered' });
  return { supported, acceptsCSR, offer: { hash, opamp } };
}
