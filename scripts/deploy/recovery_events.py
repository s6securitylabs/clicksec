"""Count, hash and hold the events and other tables that ClickHouse has."""
import json
import os
import time

SERVICE = 'ch-server'
DATA = '/var/lib/clickhouse'

TABLES = '''
SELECT database, name, engine, toString(cityHash64(create_table_query)) AS definition
FROM system.tables
WHERE database NOT IN ('system', 'information_schema', 'INFORMATION_SCHEMA')
ORDER BY database, name FORMAT JSONEachRow
'''

# Used while a restored copy is compared. Without this, ClickHouse starts to
# merge and to drop expired rows at once, and the comparison would be unfair.
# It has to be a file: ClickHouse ignores these settings on its command line.
NO_MERGES = '''<clickhouse><merge_tree>
  <max_number_of_merges_with_ttl_in_pool>0</max_number_of_merges_with_ttl_in_pool>
  <max_bytes_to_merge_at_max_space_in_pool>1</max_bytes_to_merge_at_max_space_in_pool>
  <max_bytes_to_merge_at_min_space_in_pool>1</max_bytes_to_merge_at_min_space_in_pool>
</merge_tree></clickhouse>
'''
NO_MERGES_PATH = '/etc/clickhouse-server/config.d/zz-clicksec-no-merges.xml'


def query(execute, sql):
    # The container already knows its own password. Only a value given here replaces that.
    environment = {name: os.environ['CLICKSEC_' + name] for name in ('CLICKHOUSE_USER', 'CLICKHOUSE_PASSWORD')
                   if 'CLICKSEC_' + name in os.environ}
    return execute(SERVICE, ['clickhouse-client', '--query', sql], environment).decode()


def quote(name):
    return '`' + name.replace('\\', '\\\\').replace('`', '\\`') + '`'


def stop_merges(execute, timeout=120):
    """Hold the tables still. ClickHouse forgets this when it restarts."""
    query(execute, 'SYSTEM STOP MERGES')
    deadline = time.monotonic() + timeout
    while int(query(execute, 'SELECT count() FROM system.merges')):
        if time.monotonic() > deadline:
            raise RuntimeError('ClickHouse did not finish its merges in time')
        time.sleep(1)


def start_merges(execute):
    """Undo stop_merges after a failure. A stopped ClickHouse needs nothing."""
    try:
        query(execute, 'SYSTEM START MERGES')
    except RuntimeError:
        pass


def contents(execute):
    """Return {database.table: {rows, hash, definition}}; views have a definition only."""
    result = {}
    for line in query(execute, TABLES).splitlines():
        table = json.loads(line)
        item = {'definition': table['definition']}
        if table['engine'].endswith(('MergeTree', 'Log')):
            # A sum does not depend on the order in which rows are read.
            rows, value = query(execute, 'SELECT count(), sum(cityHash64(*)) FROM '
                                + quote(table['database']) + '.' + quote(table['name'])
                                + ' FORMAT TSV').split()
            item.update(rows=int(rows), hash=value)
        result[table['database'] + '.' + table['name']] = item
    return result


# For a copy while ClickHouse runs. A finished part never changes. It is only
# replaced by another one, so its name and hash say exactly what it holds.
PARTS = '''
SELECT p.database AS database, p.table AS table, p.partition_id AS partition, p.name AS name,
  p.active AS active, p.hash_of_all_files AS hash, p.rows AS rows, p.bytes_on_disk AS bytes,
  toString(t.uuid) AS uuid, p.path AS path
FROM system.parts AS p INNER JOIN system.tables AS t ON t.database = p.database AND t.name = p.table
WHERE p.database NOT IN ('system', 'information_schema', 'INFORMATION_SCHEMA')
'''


MAY_HOLD = 'CHECK GRANT ALTER FREEZE PARTITION ON *.*'


def lines(execute, sql):
    # Large numbers would otherwise arrive as text in some versions.
    output = query(execute, sql + ' FORMAT JSONEachRow SETTINGS output_format_json_quote_64bit_integers = 0')
    return [json.loads(line) for line in output.splitlines()]


def tables(execute):
    """Return {database.table: definition hash}."""
    return {row['database'] + '.' + row['name']: row['definition']
            for row in map(json.loads, query(execute, TABLES).splitlines())}


def parts(execute):
    """All parts, also those that were replaced a few minutes ago."""
    result = lines(execute, PARTS)
    for part in result:
        if not part['path'].startswith(DATA + '/store/'):
            raise ValueError('ClickHouse keeps a table outside its own data folder; '
                             'a backup without stopping cannot copy that')
        part['path'] = part['path'][len(DATA) + 1:].rstrip('/')
    return result


def text(value):
    return "'" + value.replace('\\', '\\\\').replace("'", "\\'") + "'"


def hold(execute, keys, label):
    """Keep the present parts on disk with hard links, even after a merge replaced them."""
    query(execute, '; '.join(
        'ALTER TABLE ' + quote(database) + '.' + quote(table) + ' FREEZE PARTITION ID '
        + text(partition) + ' WITH NAME ' + text(label) for database, table, partition in keys))


def release(execute, label):
    execute(SERVICE, ['rm', '-rf', DATA + '/shadow/' + label])
