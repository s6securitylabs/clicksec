import { z } from 'zod';

import {
  archiveExportOutcome,
  classifyArchiveExportFailure,
} from '@/lake/archiveExportFailure';

describe('durable archive failure diagnostics', () => {
  it('preserves cancellation and recovery precedence without exposing exception text', () => {
    expect(
      archiveExportOutcome(new Error('network secret'), {
        cancelled: true,
        expired: false,
      }).to,
    ).toBe('cancelled');
    expect(
      archiveExportOutcome(new Error('network secret'), {
        cancelled: false,
        expired: true,
      }).to,
    ).toBe('failed');
    expect(
      archiveExportOutcome(new Error('network secret'), {
        cancelled: false,
        expired: false,
      }).to,
    ).toBe('recovering');
    expect(
      archiveExportOutcome(new Error('authority changed secret'), {
        cancelled: false,
        expired: false,
      }).to,
    ).toBe('reconciliation_required');
    expect(
      JSON.stringify(
        archiveExportOutcome(new Error('network secret'), {
          cancelled: false,
          expired: false,
        }),
      ),
    ).not.toContain('secret');
  });
  it('retains the effect stage and bounded ClickHouse code while excluding SQL, URLs and credentials', () => {
    const diagnostic = classifyArchiveExportFailure(
      Object.assign(new Error('Authorization credential SQL s3 secret'), {
        code: '27',
      }),
      'object',
    );
    expect(diagnostic).toEqual({
      stage: 'object',
      code: 'clickhouse',
      exceptionCode: '27',
    });
    expect(JSON.stringify(diagnostic)).not.toMatch(/secret|Authorization|SQL/);
  });
  it('distinguishes receipt validation and required exact-version capability', () => {
    const validation = z.object({ versionId: z.string() }).safeParse({});
    if (validation.success) throw new Error('Expected an invalid receipt');
    expect(classifyArchiveExportFailure(validation.error, 'publish')).toEqual({
      stage: 'publish',
      code: 'receipt-validation',
    });
    expect(
      classifyArchiveExportFailure(
        new Error(
          'Archive publication requires enabled object versioning and exact version authority',
        ),
        'object',
      ),
    ).toEqual({ stage: 'object', code: 'object-version-required' });
  });
  it('does not persist arbitrary caller-controlled exception codes or messages', () => {
    expect(
      classifyArchiveExportFailure(
        { code: 'credential=secret', message: 'secret' },
        'admission',
      ),
    ).toEqual({ stage: 'admission', code: 'unknown' });
  });
});
