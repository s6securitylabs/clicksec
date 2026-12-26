import { createHash } from 'node:crypto';

export const LAKE_LAYOUT_VERSION = 'lake-layout-v1' as const;

export type LakeOwner = Readonly<{ teamId: string; pipelineId: string }>;

const opaque = (domain: string, value: string): string =>
  createHash('sha256')
    .update(`clicksec.lake.${domain}.v1\0${value}`, 'utf8')
    .digest('hex')
    .slice(0, 24);

export function deriveLakeLayout(owner: LakeOwner) {
  if (owner.teamId.length === 0 || owner.pipelineId.length === 0) {
    throw new Error('lake owner is required');
  }
  const teamToken = opaque('team', owner.teamId);
  const pipelineToken = opaque(
    'pipeline',
    `${owner.teamId}\0${owner.pipelineId}`,
  );
  return Object.freeze({
    version: LAKE_LAYOUT_VERSION,
    teamToken,
    pipelineToken,
    topic: `clicksec.logs.v1.${teamToken}`,
    consumerGroup: `clicksec-logs-v1-${teamToken}-${pipelineToken}`,
    namespace: `clicksec_${teamToken}`,
    table: 'logs_v1' as const,
    objectPrefix: `tenants/${teamToken}/logs/v1`,
    partition: 'team_token' as const,
  });
}
