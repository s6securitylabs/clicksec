import { buildManifestAuthority } from '@/lake/exportManifestStore';
import { createParquetManifest } from '@/lake/parquetManifest';

const owner = {
  teamId: '64b000000000000000000001',
  pipelineId: '64b000000000000000000002',
  commandId: 'command-a',
};

describe('closed export manifest authority', () => {
  it('persists only immutable ownership, identity, schema and checked objects', () => {
    const manifest = createParquetManifest({
      owner,
      cohort: {
        cohortId: 'cohort-a',
        tableUuid: '018f84c2-2480-7a00-8000-000000000001',
        creationDigest: 'a'.repeat(64),
        eventIdsHash: 'b'.repeat(64),
        contentHash: 'c'.repeat(64),
        rowCount: 2,
        writeClosed: true,
      },
      sourceRange: {
        start: '2026-09-03T20:00:00.000Z',
        end: '2026-09-03T21:00:00.000Z',
      },
      schemaHash: 'd'.repeat(64),
      totalBytes: 2048,
      objects: [
        {
          key: 'part-000.parquet',
          checksum: 'e'.repeat(64),
          bytes: 2048,
          complete: true,
          readable: true,
        },
      ],
    });
    expect(
      buildManifestAuthority({
        manifestId: '60000000-0000-4000-8000-000000000099',
        owner,
        manifest,
      }),
    ).toEqual({
      version: manifest.version,
      manifestId: '60000000-0000-4000-8000-000000000099',
      manifestHash: manifest.manifestDigest,
      teamId: owner.teamId,
      pipelineId: owner.pipelineId,
      identityVersion: manifest.identityVersion,
      identityHash: manifest.cohort.eventIdsHash,
      schemaHash: manifest.schemaHash,
      rowCount: 2,
      totalBytes: 2048,
      writeClosed: true,
      objects: manifest.objects,
    });
  });
});
