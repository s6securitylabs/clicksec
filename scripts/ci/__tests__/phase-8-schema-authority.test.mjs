import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const migrationPath = new URL(
  '../../../docker/otel-collector/schema/seed/00009_clicksec_event_dedup.sql',
  import.meta.url,
);
const exactReadPath = new URL(
  '../../../packages/common-utils/src/clickhouse/clicksecExactRead.ts',
  import.meta.url,
);

test('the real log table owns additive identity and query-time exact reads', async () => {
  const [migration, exactRead] = await Promise.all([
    readFile(migrationPath, 'utf8'),
    readFile(exactReadPath, 'utf8'),
  ]);

  assert.match(migration, /ALTER TABLE \$\{DATABASE\}\.otel_logs/u);
  assert.match(
    migration,
    /__clicksec_event_id` String MATERIALIZED LogAttributes\['clicksec\.event_id'\]/u,
  );
  assert.match(
    migration,
    /__clicksec_team_id` String MATERIALIZED LogAttributes\['clicksec\.team_id'\]/u,
  );
  assert.match(
    migration,
    /mapFilter\(\(key, _value\) -> NOT has\(\['service\.instance\.id','clicksec\.event_id','clicksec\.event_id_version','clicksec\.team_id','clicksec\.replay_command_id'\], key\), LogAttributes\)/u,
  );
  assert.doesNotMatch(migration, /CREATE TABLE[^;]*shadow/isu);
  assert.doesNotMatch(migration, /EXCHANGE TABLES/iu);
  assert.match(
    exactRead,
    /__clicksec_identity_version IN \('clicksec\.event-id\.v1', 'clicksec\.transport-id\.v0', 'clicksec\.core-log-id\.v1'\)/u,
  );
  assert.match(
    exactRead,
    /WHERE \(__clicksec_event_id = '' OR NOT \(\$\{knownVersion\}\)\)/u,
  );
  assert.doesNotMatch(exactRead, /clicksec\.transport-id\.v1/u);
  assert.match(exactRead, /hex\(SHA256\(toString\(tuple\(/u);
  assert.match(exactRead, /const hash = clickSecContentHashSql\(from\)/u);
  assert.match(exactRead, /uniqExact\(\$\{hash\}\) > 1/u);
  assert.doesNotMatch(exactRead, /uniqExact\(__clicksec_content_hash\)/u);
  assert.match(exactRead, /throwIf\(1, 'ClickSec exact-read collision/u);
  assert.match(exactRead, /uniqExact\(__clicksec_identity_version\) > 1/u);
  assert.match(
    exactRead,
    /LIMIT 1 BY __clicksec_team_id, __clicksec_event_id, __clicksec_identity_version/u,
  );
  assert.doesNotMatch(exactRead, /\bFINAL\b/u);
});

test('materialized-column repair is state-aware at the migrate boundary', async () => {
  // Adding a MATERIALIZED column leaves existing parts computing it on read.
  // On the deployment that failed outright for the pre-existing part, so a
  // column that is present is not necessarily a column that can be selected.
  // Each ADD COLUMN must therefore be covered by the state-aware Go boundary.
  const files = [
    '00002_otel_logs.sql',
    '00002_otel_logs_compat.sql',
    '00009_clicksec_event_dedup.sql',
  ];
  const migrate = await readFile(
    new URL(
      '../../../packages/otel-collector/cmd/migrate/main.go',
      import.meta.url,
    ),
    'utf8',
  );
  const boundaryColumns = new Set(
    [
      ...migrate.matchAll(
        /^\s*"([^"\n]+)",\s*\/\/ required materialized log column$/gmu,
      ),
    ].map(match => match[1]),
  );

  for (const file of files) {
    const sql = await readFile(
      new URL(
        `../../../docker/otel-collector/schema/seed/${file}`,
        import.meta.url,
      ),
      'utf8',
    );
    const added = [
      ...sql.matchAll(
        /ADD COLUMN IF NOT EXISTS `([^`]+)`[^,;]*?\bMATERIALIZED\b/gu,
      ),
    ].map(m => m[1]);
    assert.ok(added.length > 0, `${file}: expected added MATERIALIZED columns`);
    assert.doesNotMatch(
      sql,
      /ALTER TABLE[^;]*\bMATERIALIZE COLUMN\b/isu,
      `${file}: physical repair must not replay under goose WithNoVersioning`,
    );
    for (const column of added) {
      assert.ok(
        boundaryColumns.has(column),
        `${file}: \`${column}\` is missing from the migrate boundary`,
      );
    }
  }

  const repair = await readFile(
    new URL(
      '../../../packages/otel-collector/cmd/migrate/materialized_columns.go',
      import.meta.url,
    ),
    'utf8',
  );
  assert.match(repair, /FROM system\.parts_columns\s+WHERE active/u);
  assert.match(repair, /FROM system\.mutations/u);
  // Waiting for the rewrite would keep the collector from accepting logs.
  assert.match(repair, /SETTINGS mutations_sync = 0/u);
  assert.match(
    migrate,
    /runMigrationWithRetry\([\s\S]*ensureMaterializedColumns\(/u,
  );
});
