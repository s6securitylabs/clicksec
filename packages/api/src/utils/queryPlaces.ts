import * as config from '@/config';
import { BaseError, StatusCode } from '@/utils/errors';

/** Gives the place back. Calling it again does nothing. */
export type Release = () => void;

/** Queries that share a number of places. */
type Group = { key: string; limit: number };
type Waiter = { groups: Group[]; start: () => void; refuse: () => void };

export type QueryPlaceRequest = {
  /** The address of ClickHouse. */
  host: string;
  /** Who asks. All windows and keys of one person count together. */
  person: string;
  /** A managed reader may run fewer queries at once than ClickHouse allows. */
  managedReader?: { username: string; limit: number };
  /** Ends the waiting when the caller leaves. */
  signal: AbortSignal;
};

// The web app looks for the first sentence, see its busyMessage.ts.
const BUSY =
  'The server is busy. No query capacity is free, try again in a moment.';

export class QueryPlacesBusyError extends BaseError {
  constructor() {
    super(BUSY, StatusCode.SERVICE_UNAVAILABLE, true, BUSY);
    // BaseError sets its own prototype, which would hide this class.
    Object.setPrototypeOf(this, QueryPlacesBusyError.prototype);
  }
}

const running = new Map<string, number>();
/** Who waits, in the order in which they get their next turn. */
const waiting = new Map<string, Waiter[]>();

const hasRoom = ({ groups }: Waiter) =>
  groups.every(({ key, limit }) => (running.get(key) ?? 0) < limit);

const count = ({ groups }: Waiter, change: 1 | -1) => {
  for (const { key } of groups) {
    const now = (running.get(key) ?? 0) + change;
    if (now > 0) running.set(key, now);
    else running.delete(key);
  }
};

/** The next person who has a query that can run, or nothing. */
function nextWaiter(): Waiter | undefined {
  for (const [person, theirs] of waiting) {
    const index = theirs.findIndex(hasRoom);
    if (index < 0) continue;
    const [waiter] = theirs.splice(index, 1);
    // To the back of the line, so that many queries of one person do not hold
    // up the only query of another.
    waiting.delete(person);
    if (theirs.length) waiting.set(person, theirs);
    return waiter;
  }
}

function fillPlaces() {
  for (let waiter = nextWaiter(); waiter; waiter = nextWaiter()) {
    count(waiter, 1);
    waiter.start();
  }
}

/** Refuses the newest query of the person with the longest line. `newest` is
 * the line that has just grown: it is the one when others are as long. */
function shortenLine(newest: Waiter[]) {
  let total = 0;
  let longest = newest;
  for (const theirs of waiting.values()) {
    total += theirs.length;
    if (theirs.length > longest.length) longest = theirs;
  }
  if (total > config.QUERY_WAITING) longest.at(-1)?.refuse();
}

const addressOf = (host: string) => {
  try {
    return new URL(host).host;
  } catch {
    return host;
  }
};

/**
 * Waits until a person's query may run. ClickHouse has a fixed number of places
 * for everything together. Alerts, Collectors and our own workers do not ask
 * here, so what people may not use stays free for them. The count is for this
 * process only.
 */
export function takeQueryPlace({
  host,
  person,
  managedReader,
  signal,
}: QueryPlaceRequest): Promise<Release> {
  const address = addressOf(host);
  const groups: Group[] = [
    { key: `person ${person}`, limit: config.QUERY_PLACES_PER_PERSON },
    { key: `address ${address}`, limit: config.QUERY_PLACES },
  ];
  if (managedReader)
    groups.push({
      key: `reader ${JSON.stringify([address, managedReader.username])}`,
      limit: managedReader.limit,
    });

  return new Promise<Release>((resolve, reject) => {
    if (signal.aborted) return reject(new Error('The caller has left'));
    const theirs = waiting.get(person) ?? [];
    const stopWaiting = (error: Error) => {
      const list = waiting.get(person);
      const index = list?.indexOf(waiter) ?? -1;
      if (!list || index < 0) return;
      list.splice(index, 1);
      if (!list.length) waiting.delete(person);
      clean();
      reject(error);
    };
    const left = () => stopWaiting(new Error('The caller has left'));
    const clean = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', left);
    };
    const waiter: Waiter = {
      groups,
      refuse: () => stopWaiting(new QueryPlacesBusyError()),
      start: () => {
        clean();
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          count(waiter, -1);
          fillPlaces();
        });
      },
    };
    theirs.push(waiter);
    waiting.set(person, theirs);
    signal.addEventListener('abort', left, { once: true });
    const timer = setTimeout(waiter.refuse, config.QUERY_WAIT_SECONDS * 1000);
    fillPlaces();
    shortenLine(theirs);
  });
}
