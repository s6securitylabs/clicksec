import { createRequire } from 'node:module';

/**
 * Loads the undici package without changing Node's own fetch.
 *
 * While it loads, the package puts its own dispatcher in the places where
 * fetch looks for one, for the whole process. The undici inside Node 22 is
 * older, and through that newer dispatcher every request that states its own
 * Content-Length fails. So this remembers what was there and puts it back. When
 * nothing was there, Node's fetch makes its own at the first request.
 *
 * Do not import undici anywhere else: an import loads before any other line of
 * a file, so there is no moment left to remember what was there. That is also
 * why this calls require.
 */
const places = [1, 2].map(version =>
  Symbol.for(`undici.globalDispatcher.${version}`),
);
const before = places.map(place => Reflect.get(globalThis, place));

const undici: typeof import('undici') = createRequire(__filename)('undici');

places.forEach((place, i) => Reflect.set(globalThis, place, before[i]));

export const { Agent, Dispatcher1Wrapper } = undici;
