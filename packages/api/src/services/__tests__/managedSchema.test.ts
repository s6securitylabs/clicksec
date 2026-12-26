import { managedSchemaStatements } from '@/services/provisioning/managedSchema';
import {
  createOwnedFileFixture,
  readManagedSchemaSeed,
} from '@/testSupport/ownedFileFixture';

it('creates managed tables without a TTL or the removed native columns', async () => {
  const fixture = await createOwnedFileFixture('clicksec-managed-schema-');
  try {
    await fixture.mkdir(fixture.path('seed'), { mode: 0o700 });
    for (const name of [
      '00002_otel_logs.sql',
      '00003_otel_metrics.sql',
      '00004_hyperdx_sessions.sql',
      '00005_otel_traces.sql',
      '00009_clicksec_event_dedup.sql',
      '00012_clicksec_archive_receipts.sql',
    ])
      await fixture.write(
        fixture.path(`seed/${name}`),
        await readManagedSchemaSeed(name),
        { mode: 0o600 },
      );
    const sql = (
      await managedSchemaStatements(fixture.path('seed'), 'clicksec_fixture')
    ).join('\n');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS clicksec_fixture.');
    expect(sql).toContain('__clicksec_received_at');
    expect(sql).not.toMatch(/\bTTL\b/i);
    expect(sql).not.toMatch(/__clicksec_(native|pristine|processed|origin)/);
  } finally {
    await fixture.close();
  }
});
