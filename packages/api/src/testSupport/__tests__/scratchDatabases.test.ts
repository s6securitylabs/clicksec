import {
  requireScratchClickHouseUrl,
  requireScratchMongoUri,
} from '@/testSupport/scratchDatabases';

const direct = 'replicaSet=hdx-ci-rs&directConnection=true';
const mongo = (value?: string) =>
  requireScratchMongoUri('MONGO', 'scratch_1', { MONGO: value });
const clickhouse = (value?: string, isolated: string | undefined = '1') =>
  requireScratchClickHouseUrl('CH', 'CH_OK', { CH: value, CH_OK: isolated });

describe('the scratch MongoDB guard', () => {
  it.each([
    `mongodb://127.0.0.1:39999/scratch_1?${direct}`,
    `mongodb://localhost:40037/scratch_1?directConnection=true`,
  ])('accepts the named database on this machine: %s', uri => {
    expect(mongo(uri)).toBe(uri);
  });

  it.each([
    ['nothing', undefined, 'MONGO is not set'],
    ['an empty value', '', 'MONGO is not set'],
    ['a value that is not an address', 'scratch_1', 'not a valid address'],
    [
      'another machine',
      `mongodb://10.0.0.5:27017/scratch_1?${direct}`,
      'must point at this machine',
    ],
    [
      'a name that only starts like this machine',
      `mongodb://localhost.example.test/scratch_1?${direct}`,
      'must point at this machine',
    ],
    [
      'another machine behind a local user name',
      `mongodb://localhost@db.example.test/scratch_1?${direct}`,
      'must point at this machine',
    ],
    [
      'another machine as a second server',
      `mongodb://127.0.0.1:27017,db.example.test:27017/scratch_1?${direct}`,
      'is not a valid address',
    ],
    [
      'another machine as a second server, without ports',
      `mongodb://127.0.0.1,db.example.test/scratch_1?${direct}`,
      'must point at this machine',
    ],
    [
      'a DNS lookup',
      `mongodb+srv://localhost/scratch_1?${direct}`,
      'must start with mongodb://',
    ],
    [
      'a password',
      `mongodb://user:hunter2@localhost/scratch_1?${direct}`,
      'must not contain a user name',
    ],
    [
      'no database',
      `mongodb://localhost:39999/?${direct}`,
      'must name the scratch database scratch_1 exactly',
    ],
    [
      'another database',
      `mongodb://localhost:39999/hyperdx?${direct}`,
      'must name the scratch database scratch_1 exactly',
    ],
    [
      'a longer database name',
      `mongodb://localhost:39999/scratch_1_live?${direct}`,
      'must name the scratch database scratch_1 exactly',
    ],
    [
      'the name only in an option',
      `mongodb://localhost:39999/hyperdx?x=/scratch_1&${direct}`,
      'must name the scratch database scratch_1 exactly',
    ],
    [
      'a replica set that may send the driver elsewhere',
      'mongodb://localhost:39999/scratch_1?replicaSet=hdx-ci-rs',
      'must contain directConnection=true once',
    ],
    [
      'two answers about a direct connection',
      `mongodb://localhost/scratch_1?${direct}&directConnection=false`,
      'must contain directConnection=true once',
    ],
    [
      'a proxy',
      `mongodb://localhost/scratch_1?${direct}&proxyHost=db.example.test`,
      'must not use the option proxyHost',
    ],
  ])('refuses %s', (_case, uri, reason) => {
    expect(() => mongo(uri)).toThrow(reason);
  });

  it('says how to run the suite and keeps the value out of the message', () => {
    let message = '';
    try {
      mongo('mongodb://user:hunter2@db.example.test/live');
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain('make ci-int-fixtures');
    expect(message).not.toMatch(/hunter2|example\.test/);
  });
});

describe('the scratch ClickHouse guard', () => {
  it.each(['http://127.0.0.1:18123', 'http://localhost:18160/'])(
    'accepts %s',
    url => {
      expect(clickhouse(url)).toBe(url);
    },
  );

  it.each([
    ['nothing', undefined, 'CH is not set'],
    ['another machine', 'http://10.0.0.5:8123', 'must point at this machine'],
    [
      'another machine behind a local user name',
      'http://localhost@ch.example.test:8123',
      'must point at this machine',
    ],
    ['a password', 'http://u:p@localhost:8123', 'must not contain a user name'],
    ['https', 'https://localhost:8123', 'must start with http://'],
    [
      'a named database',
      'http://localhost:8123/?database=live',
      'must be only a host and port',
    ],
  ])('refuses %s', (_case, url, reason) => {
    expect(() => clickhouse(url)).toThrow(reason);
  });

  it.each([undefined, '', '0', 'true'])(
    'refuses a server not marked as its own: %s',
    isolated => {
      expect(() =>
        requireScratchClickHouseUrl('CH', 'CH_OK', {
          CH: 'http://localhost:18123',
          CH_OK: isolated,
        }),
      ).toThrow('CH_OK must be 1');
    },
  );
});
