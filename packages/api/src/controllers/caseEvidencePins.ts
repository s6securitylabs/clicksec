import type { ICaseEvidence } from '@/models/case';

/** One (source,event) key may refer to only one immutable authority. */
type EvidencePin = Pick<
  ICaseEvidence,
  'sourceSnapshot' | 'contentHash' | 'identityVersion' | 'archive'
>;
export function sameEvidencePin(a: EvidencePin, b: EvidencePin) {
  const pin = (e: EvidencePin) => [
    e.sourceSnapshot?.connectionId ?? null,
    e.sourceSnapshot?.databaseName ?? null,
    e.sourceSnapshot?.tableName ?? null,
    e.sourceSnapshot?.kind ?? null,
    e.sourceSnapshot?.clicksecExactRead ?? null,
    e.contentHash ?? null,
    e.identityVersion ?? null,
    e.archive?.pipelineId ?? null,
    e.archive?.manifestId ?? null,
    e.archive?.signal ?? null,
    e.archive?.manifestHash ?? null,
    e.archive?.schemaHash ?? null,
  ];
  return JSON.stringify(pin(a)) === JSON.stringify(pin(b));
}
export const caseReferenceLimit = {
  $expr: {
    $lt: [
      {
        $add: [
          { $size: { $ifNull: ['$evidence', []] } },
          { $size: { $ifNull: ['$findings', []] } },
        ],
      },
      500,
    ],
  },
};
