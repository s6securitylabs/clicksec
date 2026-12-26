import {
  buildArchiveQuery,
  parseArchiveQueryRequest,
} from '@/lake/archiveQuery';
import { deriveLakeLayout } from '@/lake/layout';

describe('versioned tenant lake layout', () => {
  it('derives opaque identities from durable ownership only', () => {
    const layout = deriveLakeLayout({
      teamId: 'team-a',
      pipelineId: 'pipeline-a',
    });
    expect(layout.version).toBe('lake-layout-v1');
    expect(layout.topic).toMatch(/^clicksec\.logs\.v1\.[a-f0-9]{24}$/);
    expect(layout.namespace).toMatch(/^clicksec_[a-f0-9]{24}$/);
    expect(layout.objectPrefix).toMatch(/^tenants\/[a-f0-9]{24}\/logs\/v1$/);
    expect(layout.table).toBe('logs_v1');
    expect(layout.partition).toBe('team_token');
    expect(JSON.stringify(layout)).not.toContain('team-a');
  });

  it('does not collide across tenants or accept traversal/encoding as paths', () => {
    const first = deriveLakeLayout({
      teamId: 'same',
      pipelineId: '../pipeline',
    });
    const second = deriveLakeLayout({
      teamId: 'same%2f..',
      pipelineId: '../pipeline',
    });
    expect(first.objectPrefix).not.toBe(second.objectPrefix);
    expect(first.objectPrefix).not.toContain('..');
    expect(second.namespace).not.toContain('%');
  });

  it('builds a bounded partition-pruned query without caller storage identity', () => {
    const request = parseArchiveQueryRequest({
      start: '2026-09-01T00:00:00.000Z',
      end: '2026-09-02T00:00:00.000Z',
      snapshotId: '123456789',
      limit: 100,
      filters: [{ field: 'severity_text', value: 'error' }],
    });
    const query = buildArchiveQuery(
      { teamId: 'team-a', pipelineId: 'pipeline-a' },
      request,
    );
    expect(query.sql).toContain('team_token={teamToken:String}');
    expect(query.sql).toContain('event_time >= {start:DateTime64(3)}');
    expect(query.sql).toContain('severity_text={filter0:String}');
    expect(query.sql).not.toContain('team-a');
    expect(query.params).toMatchObject({ snapshotId: '123456789', limit: 100 });
    expect(query.readOnly).toBe(true);
  });

  it.each([
    ['missing range', { end: '' }],
    ['long range', { end: '2027-09-02T00:00:00.000Z' }],
    ['bad snapshot', { snapshotId: '../latest' }],
    ['unbounded limit', { limit: 0 }],
    ['oversized limit', { limit: 10001 }],
    ['unknown filter', { filters: [{ field: 'raw_sql', value: '1=1' }] }],
    ['long filter', { filters: [{ field: 'body', value: 'x'.repeat(257) }] }],
    ['caller prefix', { objectPrefix: 'tenants/foreign' }],
  ])('rejects %s', (_name, patch) => {
    expect(() =>
      parseArchiveQueryRequest({
        start: '2026-09-01T00:00:00.000Z',
        end: '2026-09-02T00:00:00.000Z',
        limit: 100,
        filters: [],
        ...patch,
      }),
    ).toThrow();
  });
});
