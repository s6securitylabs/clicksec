import { assertReadOnlySql } from '@/governance/readOnlySql';
import { OutsideDataError } from '@/governance/readOnlySqlSources';

it.each([
  'SELECT 1',
  "/* banner */ WITH 'delete; backup' AS text SELECT text; -- end",
  "SELECT 'INTO OUTFILE', `backup` FROM logs WHERE body = 'DROP TABLE t'",
  'SHOW TABLES',
  'SHOW CREATE TABLE logs',
  'DESCRIBE TABLE logs',
  'EXISTS TABLE logs',
  'EXPLAIN SELECT 1',
  "SELECT $$semicolon; INTO OUTFILE 'x'$$ AS message",
  'SELECT name, value FROM system.settings',
  'SELECT name FROM system /* maintained metadata */ . tables',
  'SELECT logs.update FROM logs',
  'SELECT settings.value FROM `system`.settings',
])('admits a single read query: %s', sql => {
  expect(() => assertReadOnlySql(sql)).not.toThrow();
});

it.each([
  '',
  'INSERT INTO logs VALUES (1)',
  'ALTER TABLE logs DELETE WHERE 1',
  'DROP TABLE logs',
  "BACKUP TABLE logs TO Disk('backups', 'x')",
  "RESTORE TABLE logs FROM Disk('backups', 'x')",
  "CREATE NAMED COLLECTION x AS url='https://example.test'",
  'GRANT CURRENT GRANTS TO user',
  'SHOW CREATE USER privileged',
  'REVOKE SELECT ON logs FROM user',
  'SELECT 1; DROP TABLE logs',
  "SELECT 1 INTO /* hidden */ OUTFILE 'x'",
  'WITH 1 AS x INSERT INTO logs SELECT x',
  'EXPLAIN INSERT INTO logs VALUES (1)',
  'SELECT 1 /* unterminated',
  "SELECT 'unterminated",
  'SYSTEM FLUSH LOGS',
  'SYSTEM.FLUSH LOGS',
  'SELECT 1; SELECT name FROM system.settings',
  "WITH 1 AS x RESTORE TABLE system.settings FROM Disk('backup', 'x')",
  "SELECT name FROM system.settings INTO OUTFILE 'private'",
])('refuses mutations and ambiguous queries: %s', sql => {
  expect(() => assertReadOnlySql(sql)).toThrow();
});

describe('data outside ClickSec', () => {
  it.each([
    "SELECT * FROM mongodb('db:27017', 'd', 'c', '', '')",
    "SELECT * FROM MongoDB('db:27017', 'd', 'c', '', '')",
    "SELECT * FROM `url`('http://example.test')",
    `SELECT * FROM "url"('http://example.test')`,
    "SELECT * FROM `u\\x72l`('http://example.test')",
    "SELECT * FROM url /* a /* b */ c */ -- d\n ('http://example.test')",
    "SELECT * FROM url\u200b('http://example.test')",
    "SELECT * FROM {f:Identifier}('http://example.test')",
    "SELECT (SELECT count() FROM file('x'))",
    "WITH x AS (SELECT * FROM s3('http://example.test')) SELECT * FROM x",
    "SELECT 1 UNION ALL SELECT * FROM remote('other', 'd', 't')",
    "SELECT 'x' IN url('http://example.test')",
    "SELECT * FROM logs JOIN postgresql('h', 'd', 't', 'u', 'p') USING id",
    "SELECT * FROM view(SELECT * FROM mysql('h', 'd', 't', 'u', 'p'))",
    "SELECT * FROM cluster('c', system.one)",
    "SELECT * FROM cluster('c', view(SELECT * FROM system.tables))",
    "SELECT * FROM clusterAllReplicas('c', system.tables)",
    "SELECT * FROM icebergS3Cluster('c', 'http://example.test')",
    "DESCRIBE TABLE url('http://example.test')",
    "EXPLAIN SELECT * FROM executable('x', 'CSV', 'x String')",
    "SELECT * FROM eval('SELECT 1')",
    "SELECT * FROM bigquery('p', 'd', 't', '')",
    "SELECT file('x')",
    "SELECT catboostEvaluate('/x', 1)",
    "SELECT aiGenerate('c', 'text')",
  ])('refuses a function that reads elsewhere: %s', sql => {
    expect(() => assertReadOnlySql(sql)).toThrow(OutsideDataError);
  });

  it.each([
    "SELECT 1 AS a$$, (SELECT * FROM url('http://example.test')) AS b$$",
    "SELECT \u2018'\u2019, (SELECT * FROM url('x')), \u2018'\u2019",
  ])('refuses text that ClickHouse could split differently: %s', sql => {
    expect(() => assertReadOnlySql(sql)).toThrow('Only a single read query');
  });

  it.each([
    "SELECT 'url(1)', `file` FROM logs -- mongodb('x')",
    'SELECT url, file, remote FROM logs WHERE (url) IN (SELECT url FROM t)',
    "SELECT domain(url), cutQueryString(url), extract(file, 'x') FROM logs",
    'SELECT deltaSum(value), deltaSumIf(value, 1), URLHash(url) FROM metrics',
    'SELECT quantile(0.5)(value), toDate({day:String}) FROM metrics',
    'SELECT * FROM numbers(10) JOIN generateSeries(1, 3) USING number',
    'SELECT * FROM cluster({HYPERDX_PARAM_1:String}, system.tables) LIMIT 1',
    "SELECT * FROM cluster('c', system.data_skipping_indices)",
    "SELECT dictGet('d', 'a', id), $$it's url('x')$$ FROM logs",
  ])('still admits: %s', sql => {
    expect(() => assertReadOnlySql(sql)).not.toThrow();
  });

  it.each([
    'additional_result_filter',
    'additional_table_filters',
    'ai_function_text_default_credentials',
    'dialect',
    'filter',
    'format_avro_schema_registry_url',
    'format_schema_source',
    'format_template_resultset',
    'format_template_row',
    'implicit_table_at_top_level',
    'input_format_record_errors_file_path',
    'order',
    'output_format_schema',
    'parallel_replicas_custom_key',
    'polyglot_dialect',
    'rename_files_after_processing',
    's3_base',
    'select',
    'sort',
    'url_base',
  ])('refuses the setting %s in every place and spelling', name => {
    for (const sql of [
      `SELECT 1 SETTINGS ${name} = 'x'`,
      `SELECT 1 settings ${name.toUpperCase()}='x'`,
      `SELECT 1 SETTINGS \`${name}\` = 'x'`,
      `SELECT 1 SETTINGS "${name}" = 'x'`,
      `SELECT 1 SETTINGS \`\\x${name.charCodeAt(0).toString(16)}${name.slice(1)}\` = 'x'`,
      `SELECT 1 SETTINGS /* a */ ${name} -- b\n = 'x'`,
      `SELECT 1 SETTINGS\u200b${name}\u200b= 'x'`,
      `SELECT 1 SETTINGS max_threads = 1, ${name} = 'x' FORMAT JSON`,
      `SELECT 1 SETTINGS use_query_cache, ${name} = 'x'`,
      `SELECT 1 SETTINGS a = {'b': 'c'}, b = f(1, 2), ${name} = 'x'`,
      `SELECT * FROM (SELECT 1 SETTINGS ${name} = 'x')`,
      `SELECT * FROM view(SELECT 1 SETTINGS max_threads = 1, ${name} = 'x')`,
      `SELECT (SELECT 1 SETTINGS a = 1) SETTINGS b = 1, ${name} = 'x'`,
    ])
      expect(() => assertReadOnlySql(sql)).toThrow(OutsideDataError);
  });

  it.each([
    "SELECT * FROM logs WHERE Body LIKE '%SETTINGS additional_result_filter = 1%'",
    "SELECT $$SETTINGS filter = 'x'$$, LogAttributes['url_base'] FROM logs",
    'SELECT filter, `order`, "select", sort, dialect FROM logs ORDER BY sort',
    "SELECT a AS filter, b AS `order` FROM logs WHERE filter = 'x' AND `select` = 1",
    'SELECT filter(x -> x > 1, [1, 2]), t.filter FROM t SETTINGS max_threads = 1',
    "SELECT settings, filter FROM t WHERE settings = 'x' AND filter = 'y'",
    'SELECT name FROM system.settings ORDER BY name',
    'SELECT Settings FROM system.query_log GROUP BY Settings ORDER BY Settings',
    'SELECT * FROM (SELECT 1 SETTINGS max_threads = 1), (SELECT 2 AS filter)',
    'SELECT 1 SETTINGS max_threads = 1 UNION ALL SELECT x, filter FROM t',
    'SELECT 1 SETTINGS max_threads = 1, max_block_size = 5 FORMAT JSON',
  ])('still admits the names of settings elsewhere: %s', sql => {
    expect(() => assertReadOnlySql(sql)).not.toThrow();
  });
});
