import { sameEvidencePin } from '@/controllers/caseEvidencePins';
import { makeClickHouseEvidenceResolver } from '@/controllers/caseEvidenceResolver';
import {
  evidenceKey,
  type EvidenceReference,
  type EvidenceResolver,
  type EvidenceUnavailableReason,
} from '@/controllers/caseTimeline';
import { resolveArchiveEvidence } from '@/lake/archiveEvidenceReader';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';

const outcomes = getCounter('hyperdx.case.archive_evidence_resolution', {
  description: 'Pinned archive case evidence reads by bounded outcome.',
});
const MAX_IDS_PER_MANIFEST = 500;

/** Archived references read their immutable objects even after a Source edit
 * or deletion. Ownership is checked by the archive manifest reader, never by
 * a client-supplied storage address. Hot and archive hashes are distinct
 * snapshot authorities and are never substituted for one another. */
export function makeCaseEvidenceResolver(
  team: string,
  makeHotResolver: (
    team: string,
  ) => EvidenceResolver = makeClickHouseEvidenceResolver,
): EvidenceResolver {
  return async refs => {
    setBusinessContext({ teamId: team });
    const found = Object.assign(new Map<string, Record<string, unknown>>(), {
      failures: new Map<string, EvidenceUnavailableReason>(),
    });
    const fail = (ref: EvidenceReference, reason: EvidenceUnavailableReason) =>
      found.failures.set(evidenceKey(ref.sourceId, ref.eventId), reason);
    const unique = new Map<string, EvidenceReference>();
    const conflicts = new Set<string>();
    for (const ref of refs) {
      const key = evidenceKey(ref.sourceId, ref.eventId);
      const previous = unique.get(key);
      if (previous && !sameEvidencePin(previous, ref)) conflicts.add(key);
      unique.set(key, ref);
    }
    for (const key of conflicts) {
      found.failures.set(key, 'ambiguous');
      unique.delete(key);
    }
    const admittedRefs = [...unique.values()];
    const hotRefs = admittedRefs.filter(ref => !ref.archive);
    if (hotRefs.length) {
      const hot = await makeHotResolver(team)(hotRefs);
      for (const [key, row] of hot) found.set(key, row);
      for (const [key, reason] of hot.failures ?? [])
        found.failures.set(key, reason);
    }
    const groups = new Map<string, EvidenceReference[]>();
    for (const ref of admittedRefs) {
      if (!ref.archive) continue;
      if (
        !ref.archive.manifestHash ||
        !ref.archive.schemaHash ||
        !ref.contentHash ||
        !ref.identityVersion
      ) {
        fail(ref, 'unavailable');
        outcomes.add(1, { outcome: 'unpinned' });
        continue;
      }
      const key = JSON.stringify([
        ref.archive.pipelineId,
        ref.archive.manifestId,
        ref.archive.signal,
      ]);
      const group = groups.get(key) ?? [];
      group.push(ref);
      groups.set(key, group);
    }
    for (const refs of groups.values()) {
      const archive = refs[0].archive!;
      const ids = [...new Set(refs.map(ref => ref.eventId))].slice(
        0,
        MAX_IDS_PER_MANIFEST,
      );
      try {
        const result = await resolveArchiveEvidence({
          teamId: team,
          pipelineId: archive.pipelineId,
          manifestId: archive.manifestId,
          signal: archive.signal,
          eventIds: ids,
        });
        outcomes.add(1, { outcome: result.status });
        for (const ref of refs) {
          if (!ids.includes(ref.eventId)) {
            fail(ref, 'unavailable');
            continue;
          }
          const pin = ref.archive!;
          const provenance = result.provenance;
          if (
            provenance &&
            (provenance.manifestId !== pin.manifestId ||
              provenance.manifestHash !== pin.manifestHash ||
              provenance.schemaHash !== pin.schemaHash ||
              provenance.signal !== pin.signal ||
              provenance.identityVersion !== ref.identityVersion)
          ) {
            fail(ref, 'ambiguous');
            continue;
          }
          if (
            !provenance ||
            !['available', 'not_found'].includes(result.status)
          ) {
            fail(
              ref,
              result.status === 'available' ? 'unavailable' : result.status,
            );
            continue;
          }
          const row = result.rows.find(row => row.eventId === ref.eventId);
          if (!row) {
            fail(
              ref,
              result.status === 'available' ? 'not_found' : result.status,
            );
            continue;
          }
          if (row.contentHash !== ref.contentHash) {
            fail(ref, 'ambiguous');
            continue;
          }
          found.set(evidenceKey(ref.sourceId, ref.eventId), row.raw);
        }
      } catch {
        outcomes.add(1, { outcome: 'unavailable' });
        for (const ref of refs) fail(ref, 'unavailable');
      }
    }
    return found;
  };
}
