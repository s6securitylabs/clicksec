import type { EvidenceInput } from '@/controllers/case';
import { checkedEvidenceTime } from '@/controllers/caseEvidenceTime';
import {
  getOwnedArchiveManifest,
  resolveArchiveEvidence,
} from '@/lake/archiveEvidenceReader';

/** Validate a new archive reference with the owned manifest and a real read.
 * The caller supplies selectors only; every saved hash/version is server-owned. */
export async function admitCaseArchiveEvidence(
  teamId: string,
  reference: EvidenceInput,
) {
  const archive = reference.archive!;
  let manifest;
  try {
    manifest = await getOwnedArchiveManifest(
      { teamId, pipelineId: archive.pipelineId },
      archive.manifestId,
    );
  } catch {
    return {
      ok: false as const,
      status: 503,
      message: 'Archive manifest storage is unavailable',
    };
  }
  if (!manifest)
    return {
      ok: false as const,
      status: 404,
      message: 'Archive manifest not found',
    };
  const kind =
    archive.signal === 'logs'
      ? 'log'
      : archive.signal === 'traces'
        ? 'trace'
        : 'metric';
  if (
    manifest.signal !== archive.signal ||
    manifest.table !== reference.sourceSnapshot?.tableName ||
    reference.sourceSnapshot?.kind !== kind
  )
    return {
      ok: false as const,
      status: 409,
      message: 'Archive signal and table must match the selected source',
    };
  let result;
  try {
    result = await resolveArchiveEvidence({
      teamId,
      ...archive,
      eventIds: [reference.eventId],
    });
  } catch {
    return {
      ok: false as const,
      status: 503,
      message: 'Archive storage is unavailable',
    };
  }
  const row = result.rows.find(row => row.eventId === reference.eventId);
  if (!row || !['available', 'not_found'].includes(result.status)) {
    const status =
      result.status === 'expired'
        ? 410
        : result.status === 'ambiguous'
          ? 409
          : result.status === 'not_found'
            ? 404
            : 503;
    return {
      ok: false as const,
      status,
      message: `Archive evidence ${result.status.replaceAll('_', ' ')}`,
    };
  }
  const provenance = result.provenance;
  if (
    !provenance ||
    provenance.manifestId !== manifest.manifestId ||
    provenance.manifestHash !== manifest.manifestHash ||
    provenance.schemaHash !== manifest.schemaHash ||
    provenance.identityVersion !== manifest.identityVersion ||
    provenance.signal !== manifest.signal
  )
    return {
      ok: false as const,
      status: 409,
      message: 'Archive evidence provenance changed',
    };
  const observedAt = checkedEvidenceTime(row.raw, reference.sourceSnapshot);
  const from = Date.parse(manifest.sourceRange?.start ?? '');
  const to = Date.parse(manifest.sourceRange?.end ?? '');
  const context =
    Number.isFinite(from) &&
    Number.isFinite(to) &&
    to > from &&
    to - from <= 31 * 86400000
      ? { from, to, where: '', whereLanguage: 'lucene' as const }
      : undefined;
  return {
    ok: true as const,
    reference: {
      ...reference,
      observedAt: observedAt?.toISOString() ?? null,
      ...(observedAt ? { observedAtAuthority: 'checked-row-v1' as const } : {}),
      searchContext: reference.searchContext ?? context,
      archive: {
        ...archive,
        manifestHash: provenance.manifestHash,
        schemaHash: provenance.schemaHash,
      },
    },
    contentHash: row.contentHash,
    identityVersion: provenance.identityVersion,
  };
}
