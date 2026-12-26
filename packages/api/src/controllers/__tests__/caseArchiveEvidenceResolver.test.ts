import { makeCaseEvidenceResolver } from '@/controllers/caseArchiveEvidenceResolver';
import {
  evidenceKey,
  type EvidenceReference,
} from '@/controllers/caseTimeline';
import { resolveArchiveEvidence } from '@/lake/archiveEvidenceReader';

jest.mock('@/lake/archiveEvidenceReader', () => ({
  resolveArchiveEvidence: jest.fn(),
}));
const sourceId = '600000000000000000000001';
const eventId = 'a'.repeat(64);
const provenance = {
  manifestId: 'manifest-one',
  manifestHash: 'b'.repeat(64),
  schemaHash: 'c'.repeat(64),
  identityVersion: 'clicksec.archive-point.v1',
  signal: 'metrics' as const,
};
const ref = (): EvidenceReference => ({
  sourceId,
  eventId,
  contentHash: 'd'.repeat(64),
  identityVersion: provenance.identityVersion,
  archive: { pipelineId: '600000000000000000000002', ...provenance },
});
const hot = jest.fn(async () => new Map<string, Record<string, unknown>>());
beforeEach(() => {
  jest.clearAllMocks();
});

it('reads a pinned native archive without selecting the mutable hot source', async () => {
  jest.mocked(resolveArchiveEvidence).mockResolvedValue({
    status: 'available',
    provenance,
    rows: [
      {
        eventId,
        contentHash: 'd'.repeat(64),
        raw: { MetricName: 'latency', Value: '18446744073709551615' },
      },
    ],
  });
  const found = await makeCaseEvidenceResolver('tenant', () => hot)([ref()]);
  expect(hot).not.toHaveBeenCalled();
  expect(found.get(evidenceKey(sourceId, eventId))).toEqual({
    MetricName: 'latency',
    Value: '18446744073709551615',
  });
  expect(resolveArchiveEvidence).toHaveBeenCalledWith({
    teamId: 'tenant',
    pipelineId: ref().archive!.pipelineId,
    manifestId: provenance.manifestId,
    signal: 'metrics',
    eventIds: [eventId],
  });
});

it.each(['not_found', 'unavailable', 'expired', 'ambiguous'] as const)(
  'retains the exact archive %s reason without hot fallback',
  async status => {
    jest
      .mocked(resolveArchiveEvidence)
      .mockResolvedValue({ status, rows: [], provenance });
    const found = await makeCaseEvidenceResolver('tenant', () => hot)([ref()]);
    expect(found.failures?.get(evidenceKey(sourceId, eventId))).toBe(status);
    expect(hot).not.toHaveBeenCalled();
  },
);

it.each(['content', 'manifest', 'schema', 'version'])(
  'fails closed when the pinned %s changes',
  async changed => {
    jest.mocked(resolveArchiveEvidence).mockResolvedValue({
      status: 'available',
      provenance: {
        ...provenance,
        ...(changed === 'manifest' ? { manifestHash: 'changed' } : {}),
        ...(changed === 'schema' ? { schemaHash: 'changed' } : {}),
        ...(changed === 'version'
          ? { identityVersion: 'clicksec.transport-id.v0' }
          : {}),
      },
      rows: [
        {
          eventId,
          contentHash: changed === 'content' ? 'changed' : 'd'.repeat(64),
          raw: { Value: 1 },
        },
      ],
    });
    const found = await makeCaseEvidenceResolver('tenant', () => hot)([ref()]);
    expect(found.has(evidenceKey(sourceId, eventId))).toBe(false);
    expect(found.failures?.get(evidenceKey(sourceId, eventId))).toBe(
      'ambiguous',
    );
  },
);

it('preserves resolved rows from a partial archive and routes only hot refs to hot storage', async () => {
  jest.mocked(resolveArchiveEvidence).mockResolvedValue({
    status: 'not_found',
    provenance,
    rows: [{ eventId, contentHash: 'd'.repeat(64), raw: { Value: 1 } }],
  });
  const missing = { ...ref(), eventId: 'e'.repeat(64) };
  const hotRef = { sourceId, eventId: 'hot' };
  const found = await makeCaseEvidenceResolver(
    'tenant',
    () => hot,
  )([ref(), missing, hotRef]);
  expect(found.get(evidenceKey(sourceId, eventId))).toEqual({ Value: 1 });
  expect(found.failures?.get(evidenceKey(sourceId, missing.eventId))).toBe(
    'not_found',
  );
  expect(hot).toHaveBeenCalledWith([hotRef]);
});

it('marks reader exceptions and old unpinned archive references unavailable', async () => {
  jest
    .mocked(resolveArchiveEvidence)
    .mockRejectedValue(new Error('storage transport failed'));
  const found = await makeCaseEvidenceResolver('tenant', () => hot)([ref()]);
  expect(found.failures?.get(evidenceKey(sourceId, eventId))).toBe(
    'unavailable',
  );
  const unpinned = {
    ...ref(),
    archive: {
      pipelineId: ref().archive!.pipelineId,
      manifestId: 'legacy',
      signal: 'metrics' as const,
    },
  };
  const old = await makeCaseEvidenceResolver('tenant', () => hot)([unpinned]);
  expect(old.failures?.get(evidenceKey(sourceId, eventId))).toBe('unavailable');
  expect(resolveArchiveEvidence).toHaveBeenCalledTimes(1);
});

it('withholds every conflicting authority sharing a source/event key', async () => {
  const found = await makeCaseEvidenceResolver(
    'tenant',
    () => hot,
  )([ref(), { sourceId, eventId }]);
  expect(found.has(evidenceKey(sourceId, eventId))).toBe(false);
  expect(found.failures?.get(evidenceKey(sourceId, eventId))).toBe('ambiguous');
  expect(hot).not.toHaveBeenCalled();
  expect(resolveArchiveEvidence).not.toHaveBeenCalled();
});
