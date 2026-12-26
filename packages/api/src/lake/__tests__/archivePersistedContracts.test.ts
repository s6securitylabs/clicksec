import {
  ArchiveExportProgressSchema,
  ClosedExportCohortSchema,
} from '@/lake/archivePersistedContracts';

const cohort = {
  cohortId: 'a'.repeat(64),
  tableUuid: 'physical-table',
  creationDigest: 'b'.repeat(64),
  eventIdsHash: 'c'.repeat(64),
  contentHash: 'd'.repeat(64),
  rowCount: 2,
  writeClosed: true,
};
describe('durable archive checkpoints', () => {
  it('requires exact typed write-closed physical receipts before recovery', () => {
    expect(ClosedExportCohortSchema.parse(cohort)).toEqual(cohort);
    for (const invalid of [
      { ...cohort, writeClosed: false },
      { ...cohort, rowCount: -1 },
      { ...cohort, contentHash: 'unverified' },
      { ...cohort, tableUuid: '' },
    ])
      expect(() => ClosedExportCohortSchema.parse(invalid)).toThrow();
  });
  it('validates persisted partial progress without inventing publication', () => {
    expect(
      ArchiveExportProgressSchema.parse({
        cohort: {
          cohort,
          schemaHash: 'e'.repeat(64),
          identityHash: 'f'.repeat(64),
        },
      }).publish,
    ).toBeUndefined();
    expect(() =>
      ArchiveExportProgressSchema.parse({
        cohort: { cohort: { ...cohort, writeClosed: false } },
      }),
    ).toThrow();
    expect(() =>
      ArchiveExportProgressSchema.parse({
        publish: { manifestId: 'caller-unpinned' },
      }),
    ).toThrow();
  });
});
