import type { ClientSession } from 'mongoose';

import { beginAudit, completeAudit } from '@/governance/audit';
import type { AgentCertificateReceipt } from '@/models/agentConnection';

export const beginCertificateAudit = (
  teamId: string,
  instanceUid: string,
  receipt: AgentCertificateReceipt,
) =>
  beginAudit({
    teamId,
    actorId: 'system:opamp-certificate-issuer',
    role: 'system',
    permission: 'credentials:manage',
    operation: 'agent_certificate.issue',
    reason:
      'Authenticated agent-generated CSR with server-owned client identity',
    version: `agent-certificate:${receipt.generation}:issuer:${receipt.issuerGeneration}`,
    correlationId: receipt.correlationId,
    resource: {
      type: 'agent_certificate',
      id: instanceUid,
      fromVersion: receipt.generation - 1,
      toVersion: receipt.generation,
    },
  });
export const finishCertificateAudit = async (
  teamId: string,
  instanceUid: string,
  receipt: AgentCertificateReceipt,
  session?: ClientSession,
) => {
  await beginCertificateAudit(teamId, instanceUid, receipt);
  await completeAudit(teamId, receipt.correlationId, 200, session);
};
