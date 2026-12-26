import {
  type ArchiveExportPorts,
  runArchiveExport,
} from '@/lake/archiveExportCoordinator';

const owner = {
  teamId: '64b000000000000000000001',
  pipelineId: '64b000000000000000000002',
  commandId: '64b000000000000000000003',
};
const request = {
  signal: 'logs' as const,
  table: 'otel_logs' as const,
  start: '2020-01-01T00:00:00.000Z',
  end: '2020-01-02T00:00:00.000Z',
  rowLimit: 10,
  byteLimit: 100000,
};
const cohort = {
  cohortId: 'c'.repeat(64),
  tableUuid: 'uuid',
  creationDigest: 'd'.repeat(64),
  eventIdsHash: 'e'.repeat(64),
  contentHash: 'f'.repeat(64),
  rowCount: 2,
  writeClosed: true as const,
};

function ports(): ArchiveExportPorts {
  return {
    intent: jest.fn(async () => undefined),
    checkpoint: jest.fn(async () => undefined),
    cancelled: jest.fn(async () => false),
    policy: jest.fn(async () => ({
      policyVersion: 1,
      holdIds: [],
      hotRetentionDays: 7,
      archiveRetentionDays: 30,
    })),
    materialize: jest.fn(async () => ({
      cohort,
      schemaHash: '1'.repeat(64),
      identityHash: '2'.repeat(64),
    })),
    exportObject: jest.fn(async () => ({
      key: 'part.parquet',
      checksum: '3'.repeat(64),
      bytes: 100,
      complete: true,
      readable: true,
      encryption: 'AES256' as const,
    })),
    verifyCohort: jest.fn(async () => undefined),
    publish: jest.fn(async manifest => ({
      manifestId: '60000000-0000-4000-8000-000000000001',
      manifestHash: manifest.manifestDigest,
    })),
  };
}

describe('durable bounded archive export', () => {
  it('records each intent before effects and publishes only after encrypted exact readback', async () => {
    const p = ports();
    const calls: string[] = [];
    p.intent = jest.fn(async () => {
      calls.push('intent');
    });
    p.materialize = jest.fn(async () => {
      calls.push('materialize');
      return {
        cohort,
        schemaHash: '1'.repeat(64),
        identityHash: '2'.repeat(64),
      };
    });
    p.exportObject = jest.fn(async () => {
      calls.push('object');
      return {
        key: 'part.parquet',
        checksum: '3'.repeat(64),
        bytes: 100,
        complete: true,
        readable: true,
        encryption: 'AES256' as const,
      };
    });
    await runArchiveExport({ owner, request, ports: p });
    expect(calls).toEqual([
      'intent',
      'materialize',
      'intent',
      'object',
      'intent',
    ]);
    expect(p.verifyCohort).toHaveBeenCalledWith(cohort);
    expect(p.publish).toHaveBeenCalledTimes(1);
    expect(p.checkpoint).toHaveBeenCalledTimes(3);
  });
  it('refuses publication on content drift, missing encryption or cancellation after upload', async () => {
    const p = ports();
    p.verifyCohort = jest.fn(async () => {
      throw new Error('changed');
    });
    await expect(
      runArchiveExport({ owner, request, ports: p }),
    ).rejects.toThrow('changed');
    expect(p.publish).not.toHaveBeenCalled();
    const q = ports();
    q.exportObject = jest.fn(async () => ({
      key: 'part.parquet',
      checksum: '3'.repeat(64),
      bytes: 100,
      complete: true,
      readable: true,
      encryption: 'unknown' as const,
    }));
    await expect(
      runArchiveExport({ owner, request, ports: q }),
    ).rejects.toThrow('encryption');
    expect(q.publish).not.toHaveBeenCalled();
    const r = ports();
    r.cancelled = jest
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    await expect(
      runArchiveExport({ owner, request, ports: r }),
    ).rejects.toThrow('cancel');
    expect(r.publish).not.toHaveBeenCalled();
  });
  it('checks storage policy at execution and publication without deleting retained evidence', async () => {
    const p = ports();
    await runArchiveExport({ owner, request, ports: p });
    expect(p.policy).toHaveBeenCalledTimes(2);
    const q = ports();
    q.policy = jest.fn(async () => {
      throw new Error('policy unavailable');
    });
    await expect(
      runArchiveExport({ owner, request, ports: q }),
    ).rejects.toThrow('policy unavailable');
    expect(q.materialize).not.toHaveBeenCalled();
  });
});
