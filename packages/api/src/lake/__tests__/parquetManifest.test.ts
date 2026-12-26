import {
  createParquetManifest,
  verifyParquetManifest,
} from '@/lake/parquetManifest';

const input = {
  owner: { teamId: 'team-a', pipelineId: 'pipeline-a', commandId: 'command-a' },
  cohort: {
    cohortId: 'cohort-a',
    tableUuid: '018f84c2-2480-7a00-8000-000000000001',
    creationDigest: 'a'.repeat(64),
    eventIdsHash: 'b'.repeat(64),
    contentHash: 'c'.repeat(64),
    rowCount: 2,
    writeClosed: true as const,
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
};

describe('Parquet export manifest', () => {
  it('binds ownership, closed cohort, objects, counts and event identity', () => {
    const manifest = createParquetManifest(input);

    expect(manifest.version).toBe('clicksec-parquet-manifest-v1');
    expect(manifest.identityVersion).toBe('clicksec.event-id.v1');
    expect(manifest.objectPrefix).toMatch(/^tenants\/[a-f0-9]{24}\/exports\//);
    expect(manifest.objects[0].key).toMatch(/part-000\.parquet$/);
    expect(manifest.manifestDigest).toHaveLength(64);
    expect(
      verifyParquetManifest(manifest, input.owner, {
        maxRows: 100,
        maxBytes: 10_000,
      }),
    ).toEqual(manifest);
  });

  it('isolates matching command IDs between tenants', () => {
    expect(createParquetManifest(input).objectPrefix).not.toBe(
      createParquetManifest({
        ...input,
        owner: { ...input.owner, teamId: 'team-b' },
      }).objectPrefix,
    );
  });
  it('binds exact object version and ETag in v2 authority while retaining historical v1 reads', () => {
    const manifest = createParquetManifest({
      ...input,
      objects: [
        { ...input.objects[0], versionId: 'old-version', etag: '"old-etag"' },
      ],
    });
    expect(manifest.version).toBe('clicksec-parquet-manifest-v2');
    expect(manifest.objects[0]).toMatchObject({
      versionId: 'old-version',
      etag: '"old-etag"',
    });
    expect(() =>
      verifyParquetManifest(
        {
          ...manifest,
          objects: [{ ...manifest.objects[0], versionId: 'replacement' }],
        },
        input.owner,
        { maxRows: 100, maxBytes: 10000 },
      ),
    ).toThrow('digest');
    expect(() =>
      createParquetManifest({
        ...input,
        objects: [
          { ...input.objects[0], versionId: 'null', etag: '"old-etag"' },
        ],
      }),
    ).toThrow('version');
  });

  it.each([
    ['open cohort', { cohort: { ...input.cohort, writeClosed: false } }],
    ['partial object', { objects: [{ ...input.objects[0], complete: false }] }],
    [
      'failed readback',
      { objects: [{ ...input.objects[0], readable: false }] },
    ],
    ['missing checksum', { objects: [{ ...input.objects[0], checksum: '' }] }],
    ['byte mismatch', { totalBytes: 3 }],
  ])('refuses %s', (_name, patch) => {
    expect(() =>
      Reflect.apply(createParquetManifest, undefined, [{ ...input, ...patch }]),
    ).toThrow();
  });

  it('rejects foreign ownership, oversized and tampered manifests', () => {
    const manifest = createParquetManifest(input);
    expect(() =>
      verifyParquetManifest(
        manifest,
        { ...input.owner, teamId: 'team-b' },
        {
          maxRows: 100,
          maxBytes: 10_000,
        },
      ),
    ).toThrow('owner');
    expect(() =>
      verifyParquetManifest(manifest, input.owner, {
        maxRows: 1,
        maxBytes: 10_000,
      }),
    ).toThrow('row limit');
    expect(() =>
      verifyParquetManifest({ ...manifest, totalBytes: 1 }, input.owner, {
        maxRows: 100,
        maxBytes: 10_000,
      }),
    ).toThrow('digest');
  });
});
