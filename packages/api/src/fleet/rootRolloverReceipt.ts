import { z } from 'zod';

import type { RootRolloverOffer } from '@/models/rootRollover';
import type { AgentAttribute } from '@/opamp/models/agent';

export const ROOT_ROLLOVER_HEADER = 'X-ClickSec-Root-Rollover';
export const ROOT_ROLLOVER_RECEIPT =
  'clicksec.supervisor.root_rollover.receipt';
export const ROOT_ROLLOVER_CAPABILITY =
  'clicksec.supervisor.root_rollover.version';
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const hex = z.string().regex(/^[0-9a-f]{64}$/);
export const rootRolloverControlSchema = z.strictObject({
  version: z.literal(1),
  operationId: z
    .string()
    .uuid()
    .regex(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    ),
  stage: z.enum(['overlap', 'converge', 'retire']),
  stageGeneration: positive,
  policyDigest: hex,
  requestedIssuerGeneration: positive,
  nonce: hex,
});
export type RootRolloverControl = z.infer<typeof rootRolloverControlSchema>;
const receiptSchema = rootRolloverControlSchema
  .extend({ offerHash: hex })
  .strict();
export type RootRolloverReceipt = z.infer<typeof receiptSchema>;

export function hasRootRolloverCapability(attributes?: AgentAttribute[]) {
  const matching =
    attributes?.filter(value => value.key === ROOT_ROLLOVER_CAPABILITY) ?? [];
  return (
    matching.length === 1 &&
    Object.keys(matching[0].value).length === 1 &&
    matching[0].value.stringValue === '1'
  );
}
// Inspect the original flat wire object before JSON.parse can discard keys.
// The receipt schema admits only string/number values; other shapes still fail.
function rejectDuplicateReceiptKeys(encoded: string) {
  const tokens = encoded.match(/"(?:[^"\\]|\\.)*"|[{}:,]|[^{}:,\s]+/g) ?? [];
  if (tokens[0] !== '{' || tokens[tokens.length - 1] !== '}')
    throw new Error('Invalid root rollover receipt object');
  const keys = new Set<string>();
  for (let index = 1; index < tokens.length - 1; index += 4) {
    if (!tokens[index].startsWith('"') || tokens[index + 1] !== ':')
      throw new Error('Invalid root rollover receipt fields');
    const key = z.string().parse(JSON.parse(tokens[index]));
    if (keys.has(key)) throw new Error('Duplicate root rollover receipt key');
    keys.add(key);
    if (
      tokens[index + 2] === undefined ||
      (tokens[index + 3] !== ',' && tokens[index + 3] !== '}')
    )
      throw new Error('Invalid root rollover receipt value');
  }
}

export function parseRootRolloverReceipt(
  attributes?: AgentAttribute[],
): RootRolloverReceipt | undefined {
  const matching =
    attributes?.filter(value => value.key === ROOT_ROLLOVER_RECEIPT) ?? [];
  if (matching.length === 0) return undefined;
  if (matching.length !== 1 || Object.keys(matching[0].value).length !== 1)
    throw new Error('Ambiguous root rollover receipt');
  const encoded = matching[0].value.stringValue;
  if (
    typeof encoded !== 'string' ||
    encoded.length > 1024 ||
    !/^[\x20-\x7e]+$/.test(encoded)
  )
    throw new Error('Invalid root rollover receipt');
  try {
    rejectDuplicateReceiptKeys(encoded);
    return receiptSchema.parse(JSON.parse(encoded));
  } catch {
    throw new Error('Invalid root rollover receipt');
  }
}
export function validateRootRolloverReceipt(
  receipt: RootRolloverReceipt,
  offer: RootRolloverOffer,
  now: Date,
) {
  if (
    now.getTime() >= offer.expiresAt.getTime() ||
    now.getTime() < offer.issuedAt.getTime()
  )
    throw new Error('Root rollover challenge expired or not yet issued');
  for (const key of [
    'version',
    'operationId',
    'stage',
    'stageGeneration',
    'policyDigest',
    'requestedIssuerGeneration',
    'nonce',
    'offerHash',
  ] as const) {
    if (receipt[key] !== offer[key])
      throw new Error('Root rollover receipt does not match its issued offer');
  }
}
