import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/** An attribute as the fake MISP holds it. */
export type FakeAttribute = {
  event_id: string;
  type: string;
  value: string;
  timestamp: number;
};

const DAY = 86400000;

/**
 * A MISP server that pages the way MISP 2.5.50 does:
 * - `last` filters on when the event was published, not on the attribute;
 * - warninglisted values are removed after the page is cut;
 * - `X-Result-Count` is the size of the page before that removal, plus one when
 *   the page is full or has nothing left to show;
 * - pages are only sorted when the request asks for an order.
 */
export class FakeMisp {
  attributes: FakeAttribute[] = [];
  warninglist = new Set<string>();
  /** When each event was last published. Unlisted events are always recent. */
  published = new Map<string, number>();
  /** Answer this page with HTTP 403. */
  failPage?: number;
  /** Runs before a page is answered. */
  onPage?: (page: number) => Promise<void>;
  now: () => number = Date.now;
  private server?: Server;

  reset() {
    this.attributes = [];
    this.warninglist = new Set();
    this.published = new Map();
    this.failPage = undefined;
    this.onPage = undefined;
  }

  async listen() {
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const query = JSON.parse(Buffer.concat(chunks).toString());
      await this.onPage?.(query.page);
      if (query.page === this.failPage) {
        res.statusCode = 403;
        res.end();
        return;
      }
      const { rows, count } = this.page(query);
      res.setHeader('X-Result-Count', count);
      res.end(
        JSON.stringify({
          response: { Attribute: rows.map(a => ({ ...a, to_ids: '1' })) },
        }),
      );
    });
    this.server = server;
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  async close() {
    await new Promise(done => this.server?.close(done) ?? done(undefined));
  }

  private page(query: {
    page: number;
    limit: number;
    last: string;
    order?: string;
  }) {
    const { page, limit } = query;
    const oldest = this.now() - parseInt(query.last, 10) * DAY;
    const matching = this.attributes.filter(
      ({ event_id }) => (this.published.get(event_id) ?? Infinity) >= oldest,
    );
    // Without an order, a database may well read later pages another way.
    if (query.order !== 'Attribute.id asc' && page > 1) matching.reverse();
    const cut = matching.slice((page - 1) * limit, page * limit);
    const rows = cut.filter(({ value }) => !this.warninglist.has(value));
    const extra = !rows.length || rows.length === limit ? 1 : 0;
    return { rows, count: cut.length + extra };
  }
}

/** Entries as a feed's event holds them, last changed at `changedAt`. */
export const feedEntries = (
  event_id: string,
  values: string[],
  changedAt: number,
): FakeAttribute[] =>
  values.map(value => ({
    event_id,
    type: /^[a-z]+:\/\//.test(value)
      ? 'url'
      : /^[\d.:a-f/]+$/.test(value)
        ? 'ip-dst'
        : 'domain',
    value,
    timestamp: Math.floor(changedAt / 1000),
  }));
