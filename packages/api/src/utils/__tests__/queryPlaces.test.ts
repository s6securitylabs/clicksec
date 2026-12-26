import {
  QueryPlacesBusyError,
  type Release,
  takeQueryPlace,
} from '@/utils/queryPlaces';

jest.mock('@/config', () => ({
  ...jest.requireActual('@/config'),
  QUERY_PLACES_PER_PERSON: 4,
  QUERY_PLACES: 6,
  QUERY_WAITING: 21,
  // 25 tiles of 40 s in 16 places take 80 s of the 180 s. Here 25 tiles of 0.1 s
  // in 4 places take 0.7 s of 1.5 s.
  QUERY_WAIT_SECONDS: 1.5,
}));

const host = 'http://clickhouse.test:8123';
const here = () => new AbortController().signal;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const take = (person: string, signal = here(), more = {}) =>
  takeQueryPlace({ host, person, signal, ...more });

/** Asks for places and keeps the order in which they were given. */
function line() {
  const got: string[] = [];
  const releases: Release[] = [];
  const asked: Promise<unknown>[] = [];
  return {
    got,
    ask: (person: string, times = 1) => {
      for (let i = 0; i < times; i++)
        asked.push(
          take(person).then(release => {
            got.push(person);
            releases.push(release);
          }),
        );
    },
    /** Ends the query that has run longest. */
    end: async () => {
      releases.shift()?.();
      await sleep(0);
    },
    endAll: async () => {
      while (releases.length) {
        releases.shift()?.();
        await sleep(0);
      }
      await Promise.all(asked);
    },
  };
}

it('gives one person a part of the places and keeps the others free', async () => {
  const places = line();
  places.ask('a', 10);
  await sleep(0);
  expect(places.got).toEqual(['a', 'a', 'a', 'a']);
  places.ask('b');
  await sleep(0);
  expect(places.got).toEqual(['a', 'a', 'a', 'a', 'b']);
  await places.endAll();
  expect(places.got).toHaveLength(11);
});

it('gives the next free place to somebody who asks once, not to the one with many queries', async () => {
  const places = line();
  places.ask('a', 4);
  places.ask('b', 2);
  await sleep(0);
  // All six places are taken. Now one person floods, and then others ask once.
  places.ask('a', 19);
  places.ask('c');
  places.ask('d');
  await sleep(0);
  expect(places.got).toHaveLength(6);
  await places.end();
  await places.end();
  await places.end();
  expect(places.got.slice(6).sort()).toEqual(['a', 'c', 'd']);
  await places.endAll();
});

it('goes round the people when all of them have many queries waiting', async () => {
  const places = line();
  places.ask('x', 4);
  places.ask('y', 2);
  await sleep(0);
  places.ask('a', 6);
  places.ask('b', 6);
  places.ask('c', 6);
  for (let i = 0; i < 6; i++) await places.end();
  expect(places.got.slice(6)).toEqual(['a', 'b', 'c', 'a', 'b', 'c']);
  await places.endAll();
});

it('runs all 25 slow tiles of a dashboard, none ends as busy', async () => {
  let running = 0;
  let most = 0;
  const tiles = Array.from({ length: 25 }, async () => {
    const release = await take('viewer');
    most = Math.max(most, ++running);
    await sleep(100);
    running--;
    release();
  });
  await sleep(20);
  const other = await take('owner');
  other();
  await Promise.all(tiles);
  expect(most).toBe(4);
});

it('stops waiting at once when the caller leaves, and frees the turn', async () => {
  const places = line();
  places.ask('a', 4);
  await sleep(0);
  const caller = new AbortController();
  const start = Date.now();
  const gone = take('a', caller.signal);
  const next = take('a');
  caller.abort();
  await expect(gone).rejects.toThrow('left');
  expect(Date.now() - start).toBeLessThan(500);
  await places.end();
  (await next)();
  await expect(take('a', caller.signal)).rejects.toThrow('left');
  await places.endAll();
});

it('says that it is busy after the waiting time', async () => {
  const places = line();
  places.ask('a', 4);
  await sleep(0);
  const waiting = Array.from({ length: 21 }, () =>
    take('a').catch((error: unknown) => error),
  );
  for (const answer of await Promise.all(waiting))
    expect(answer).toMatchObject({
      statusCode: 503,
      // The page looks for this sentence.
      message: expect.stringContaining('The server is busy.'),
    });
  await places.endAll();
});

it('refuses the one with the longest line when too many wait', async () => {
  const places = line();
  places.ask('a', 4);
  places.ask('b', 2);
  await sleep(0);
  const waiting = Array.from({ length: 21 }, () => take('a'));
  const answers = Promise.allSettled(waiting);
  await expect(take('a')).rejects.toBeInstanceOf(QueryPlacesBusyError);
  // Somebody else can still wait. The newest query of "a" makes room.
  const other = take('c');
  await expect(waiting.at(-1)).rejects.toBeInstanceOf(QueryPlacesBusyError);
  await places.end();
  await places.end();
  (await other)();
  await places.endAll();
  for (const place of waiting.slice(0, -1)) (await place)();
  await answers;
});

it('counts each ClickHouse on its own and gives a place back only once', async () => {
  const places = line();
  places.ask('a', 3);
  places.ask('b', 3);
  await sleep(0);
  const elsewhere = await take('c', here(), { host: 'http://other.test:8123' });
  // The same server under another path is still the same server.
  let entered = false;
  const waits = take('c', here(), { host: `${host}/?x=1` }).then(release => {
    entered = true;
    return release;
  });
  elsewhere();
  elsewhere();
  await sleep(0);
  expect(entered).toBe(false);
  await places.end();
  (await waits)();
  await places.endAll();
});

it('keeps a managed reader within its own limit without holding up other queries', async () => {
  const managedReader = { username: 'reader', limit: 1 };
  const first = await take('a', here(), { managedReader });
  let entered = false;
  const second = take('b', here(), { managedReader }).then(release => {
    entered = true;
    return release;
  });
  (await take('b'))();
  await sleep(0);
  expect(entered).toBe(false);
  first();
  (await second)();
});
