import { getLoggedInAgent, getServer } from '@/fixtures';
import { resolveArchiveEvidence } from '@/lake/archiveEvidenceReader';
import { deriveParquetOwnerPrefix } from '@/lake/parquetManifest';
import Case from '@/models/case';
import Connection from '@/models/connection';
import { LakeExportManifestModel } from '@/models/lakeExportManifest';
import { Source } from '@/models/source';
import Team from '@/models/team';
import { resetEvidenceResolverFactory } from '@/routers/api/cases';

jest.mock('@/lake/archiveEvidenceReader', () => ({
  ...jest.requireActual('@/lake/archiveEvidenceReader'),
  resolveArchiveEvidence: jest.fn(),
}));
const eventId = 'a'.repeat(64);
const raw = {
  Timestamp: '2026-09-09 10:04:05.123456789',
  Body: 'archived security event',
  LogAttributes: { 'user.name': 'alice' },
};
const provenance = {
  manifestId: '6f1d2c3b-4a59-4e8d-9c7b-0a1b2c3d4e5f',
  manifestHash: 'b'.repeat(64),
  schemaHash: 'c'.repeat(64),
  identityVersion: 'clicksec.event-id.v1',
  signal: 'logs' as const,
};
describe('immutable archive case admission', () => {
  const server = getServer();
  let agent: Awaited<ReturnType<typeof getLoggedInAgent>>['agent'];
  let team: Awaited<ReturnType<typeof getLoggedInAgent>>['team'];
  let sourceId: string;
  let caseId: string;
  let pipelineId: string;
  beforeAll(async () => {
    await server.start();
  });
  afterAll(async () => {
    await server.stop();
  });
  beforeEach(async () => {
    ({ agent, team } = await getLoggedInAgent(server));
    resetEvidenceResolverFactory();
    jest.mocked(resolveArchiveEvidence).mockResolvedValue({
      status: 'available',
      provenance,
      rows: [{ eventId, contentHash: 'd'.repeat(64), raw }],
    });
    const connection = await Connection.create({
      team: team.id,
      name: 'Archive metadata source',
      host: 'http://invalid.invalid',
    });
    const source = await Source.create({
      team: team.id,
      connection: connection.id,
      name: 'Archived logs',
      kind: 'log',
      timestampValueExpression: 'Timestamp',
      from: { databaseName: 'default', tableName: 'otel_logs' },
    });
    sourceId = source.id;
    pipelineId = sourceId;
    await LakeExportManifestModel.create({
      ...provenance,
      version: 'clicksec-parquet-manifest-v1',
      team: team.id,
      pipeline: pipelineId,
      identityHash: 'f'.repeat(64),
      table: 'otel_logs',
      contentHash: 'e'.repeat(64),
      nativeSchema: [{ name: 'Timestamp', type: 'DateTime64(9)' }],
      rowCount: 1,
      totalBytes: 128,
      writeClosed: true,
      // A stored manifest must name the team-owned objects it covers; the
      // read itself is mocked above.
      objects: [
        {
          key: `${deriveParquetOwnerPrefix({ teamId: team.id })}/exports/checked/part-000.parquet`,
          checksum: '9'.repeat(64),
          bytes: 128,
        },
      ],
      sourceRange: {
        start: '2026-09-09T00:00:00Z',
        end: '2026-09-10T00:00:00Z',
      },
    });
    caseId = (
      await agent
        .post('/cases')
        .send({ name: 'Archive investigation' })
        .expect(200)
    ).body.data._id;
  });
  afterEach(async () => {
    jest.clearAllMocks();
    await server.clearDBs();
  });
  const input = () => ({
    sourceId,
    eventId,
    archive: { pipelineId, manifestId: provenance.manifestId, signal: 'logs' },
  });

  it('persists trusted hashes only and resolves/exports after the live source is deleted', async () => {
    await agent.post(`/cases/${caseId}/evidence`).send(input()).expect(200);
    await agent.post(`/cases/${caseId}/evidence`).send(input()).expect(200);
    const stored = (await Case.findById(caseId))!.toObject();
    expect(stored.evidence).toHaveLength(1);
    expect(stored.evidence[0]).toMatchObject({
      observedAt: new Date('2026-09-09T10:04:05.123Z'),
      searchContext: {
        from: Date.parse('2026-09-09T00:00:00Z'),
        to: Date.parse('2026-09-10T00:00:00Z'),
        where: '',
        whereLanguage: 'lucene',
      },
      contentHash: 'd'.repeat(64),
      identityVersion: provenance.identityVersion,
      archive: {
        ...input().archive,
        manifestHash: provenance.manifestHash,
        schemaHash: provenance.schemaHash,
      },
    });
    expect(JSON.stringify(stored)).not.toContain(raw.Body);
    await Source.deleteOne({ _id: sourceId });
    const timeline = (await agent.get(`/cases/${caseId}/timeline`).expect(200))
      .body.data;
    expect(timeline).toMatchObject({ resolved: 1, partial: false });
    expect(timeline.entries[0].event).toEqual(raw);
    const exported = (await agent.get(`/cases/${caseId}/export`).expect(200))
      .body.data;
    expect(exported.entries[0].provenance.archive.manifestHash).toBe(
      provenance.manifestHash,
    );
    expect(exported.entries[0].event).toEqual(raw);
    expect(resolveArchiveEvidence).toHaveBeenLastCalledWith({
      teamId: team.id,
      ...input().archive,
      eventIds: [eventId],
    });
  });

  it('refuses foreign/missing manifests, mismatched signal/table and caller-pinned hashes', async () => {
    const foreign = await Team.create({ name: 'Foreign archive' });
    await LakeExportManifestModel.collection.updateOne(
      { manifestId: provenance.manifestId },
      { $set: { team: foreign._id } },
    );
    await agent.post(`/cases/${caseId}/evidence`).send(input()).expect(404);
    expect(resolveArchiveEvidence).not.toHaveBeenCalled();
    await LakeExportManifestModel.collection.updateOne(
      { manifestId: provenance.manifestId },
      { $set: { team: team._id } },
    );
    await agent
      .post(`/cases/${caseId}/evidence`)
      .send({ ...input(), archive: { ...input().archive, signal: 'traces' } })
      .expect(409);
    await Source.updateOne(
      { _id: sourceId },
      { 'from.tableName': 'other_logs' },
    );
    await agent.post(`/cases/${caseId}/evidence`).send(input()).expect(409);
    await agent
      .post(`/cases/${caseId}/evidence`)
      .send({
        ...input(),
        archive: { ...input().archive, manifestHash: 'client' },
      })
      .expect(400);
    expect((await Case.findById(caseId))!.evidence).toHaveLength(0);
  });

  it.each([
    ['unavailable', 503],
    ['ambiguous', 409],
    ['not_found', 404],
    ['expired', 410],
  ] as const)(
    'refuses a new unresolved %s reference without fabricating a snapshot',
    async (status, code) => {
      jest
        .mocked(resolveArchiveEvidence)
        .mockResolvedValue({ status, provenance, rows: [] });
      await agent.post(`/cases/${caseId}/evidence`).send(input()).expect(code);
      expect((await Case.findById(caseId))!.evidence).toHaveLength(0);
    },
  );

  it('retains an attached reference as ambiguous if immutable read provenance changes', async () => {
    await agent.post(`/cases/${caseId}/evidence`).send(input()).expect(200);
    jest.mocked(resolveArchiveEvidence).mockResolvedValue({
      status: 'available',
      provenance: { ...provenance, schemaHash: 'changed' },
      rows: [{ eventId, raw, contentHash: 'd'.repeat(64) }],
    });
    const timeline = (await agent.get(`/cases/${caseId}/timeline`).expect(200))
      .body.data;
    expect(timeline).toMatchObject({ total: 1, resolved: 0, partial: true });
    expect(timeline.entries[0]).toMatchObject({
      available: false,
      unavailableReason: 'ambiguous',
    });
    expect(timeline.entries[0]).not.toHaveProperty('event');
  });

  it('treats a manifest metadata lookup failure as unavailable, retaining no new reference', async () => {
    const lookup = jest
      .spyOn(LakeExportManifestModel, 'findOne')
      .mockImplementationOnce(() => {
        throw new Error('metadata transport failed');
      });
    try {
      await agent.post(`/cases/${caseId}/evidence`).send(input()).expect(503);
      expect((await Case.findById(caseId))!.evidence).toHaveLength(0);
    } finally {
      lookup.mockRestore();
    }
  });
});
