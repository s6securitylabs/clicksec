import { isIP } from 'node:net';

import { Address4, Address6 } from 'ip-address';
import { z } from 'zod';

export const indicatorTypes = [
  'ipv4',
  'ipv6',
  'cidr',
  'domain',
  'url',
  'sha256',
  'md5',
  'sha1',
] as const;
export type IndicatorType = (typeof indicatorTypes)[number];
export type EdlKind = 'ip' | 'ipv6' | 'domain' | 'url';
export type Indicator = {
  value: string;
  type: IndicatorType;
  source: string;
  tags: string[];
  confidence: number;
  first_seen: string;
  last_seen: string;
  expires_at: string;
  misp_event_id: string;
  misp_attribute_uuid: string;
  to_ids: boolean;
};
export type ExportIndicator = Pick<
  Indicator,
  | 'value'
  | 'type'
  | 'source'
  | 'confidence'
  | 'first_seen'
  | 'last_seen'
  | 'expires_at'
> & { ingested_at: string };

export function parseIp(value: string) {
  if (value.includes('%')) return null;
  const [host, mask, extra] = value.split('/');
  const family = isIP(host);
  if (
    !family ||
    extra !== undefined ||
    (mask !== undefined && !/^\d{1,3}$/.test(mask))
  )
    return null;
  const bits = family === 4 ? 32 : 128;
  const prefix = mask === undefined ? bits : Number(mask);
  if (prefix > bits) return null;
  const address =
    family === 4
      ? new Address4(`${host}/${prefix}`)
      : new Address6(`${host}/${prefix}`);
  const start = address.startAddress().bigInt();
  const end = start + (1n << BigInt(bits - prefix)) - 1n;
  return {
    family,
    prefix,
    start,
    end,
    value:
      mask === undefined
        ? address.correctForm()
        : `${address.startAddress().correctForm()}/${prefix}`,
  };
}
type IpRange = NonNullable<ReturnType<typeof parseIp>>;
const overlaps = (a: IpRange, b: IpRange) =>
  a.family === b.family && a.start <= b.end && b.start <= a.end;
const reserved = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/4',
  '240.0.0.0/4',
  '::/96',
  '::ffff:0:0/96',
  '64:ff9b::/96',
  '64:ff9b:1::/48',
  '100::/64',
  '2001::/23',
  '2001:db8::/32',
  '2002::/16',
  '3fff::/20',
  'fc00::/7',
  'fe80::/10',
  'fec0::/10',
  'ff00::/8',
].map(value => parseIp(value)!);
const globalV6 = parseIp('2000::/3')!;

export function isPublicIp(value: string) {
  const ip = parseIp(value);
  return (
    !!ip &&
    ip.prefix >= 8 &&
    (ip.family === 4 ||
      (ip.start >= globalV6.start && ip.end <= globalV6.end)) &&
    !reserved.some(range => overlaps(ip, range))
  );
}

export function normalizeDomain(value: string): string | null {
  const domain = value.toLowerCase().replace(/\.$/, '');
  if (domain.length > 253 || isIP(domain)) return null;
  return domain
    .split('.')
    .every(
      label =>
        label.length >= 1 &&
        label.length <= 63 &&
        /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
    )
    ? domain
    : null;
}

function parseUrl(value: string): URL | null {
  if (
    value.length > 2048 ||
    /\s/.test(value) ||
    value.includes('\\') ||
    !/^https?:\/\/[^/\\]/i.test(value)
  )
    return null;
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    return ['http:', 'https:'].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      (isIP(host) || normalizeDomain(host))
      ? url
      : null;
  } catch {
    return null;
  }
}

function allowlistIp(value: string) {
  const ip = parseIp(value);
  // Keep IPv6 intervals intact, including ranges wider than the mapped /96.
  // Compare IPv4 in that same space so mapped equivalence works both ways.
  return ip?.family === 4
    ? parseIp(`::ffff:${ip.value.split('/')[0]}/${96 + ip.prefix}`)
    : ip;
}

type ParsedAllowlist = { ip: IpRange | null; domain: string | null }[];
// Parsing an entry costs far more than comparing it, and an export checks
// every row against the same list. The configured list is one stable array,
// so it is parsed once and reused for the life of the process.
const parsedAllowlists = new WeakMap<string[], ParsedAllowlist>();
function parseAllowlist(allowlist: string[]): ParsedAllowlist {
  let parsed = parsedAllowlists.get(allowlist);
  if (!parsed) {
    parsed = allowlist.map(entry => ({
      ip: allowlistIp(entry),
      domain: normalizeDomain(entry),
    }));
    parsedAllowlists.set(allowlist, parsed);
  }
  return parsed;
}

/** Overlap is deliberate: a block CIDR must not swallow an allowlisted host.
 * Mapped IPv6 represents the same IPv4 host/network, including in CSV exports.
 */
export function isAllowlisted(value: string, allowlist: string[]) {
  if (!allowlist.length) return false;
  const ip = allowlistIp(value);
  const domain = normalizeDomain(value);
  return parseAllowlist(allowlist).some(allowed => {
    if (ip && allowed.ip) return overlaps(ip, allowed.ip);
    return (
      !!domain &&
      !!allowed.domain &&
      (domain === allowed.domain || domain.endsWith(`.${allowed.domain}`))
    );
  });
}

export function isIndicatorAllowlisted(
  row: Pick<Indicator, 'value' | 'type'>,
  allowlist: string[],
) {
  const value =
    row.type === 'url'
      ? parseUrl(row.value)?.hostname.replace(/^\[|\]$/g, '')
      : row.value;
  return value !== undefined && isAllowlisted(value, allowlist);
}

export function mapMispValue(
  type: string,
  input: string,
): { type: IndicatorType; value: string } | null {
  let value = input.trim();
  if (['ip-src|port', 'ip-dst|port'].includes(type)) {
    const parts = value.split('|');
    if (
      parts.length !== 2 ||
      !/^\d{1,5}$/.test(parts[1]) ||
      Number(parts[1]) < 1 ||
      Number(parts[1]) > 65535
    )
      return null;
    value = parts[0].replace(/^\[|\]$/g, '');
    type = type.split('|')[0];
  }
  if (type === 'ip-src' || type === 'ip-dst') {
    const ip = parseIp(value);
    return ip
      ? {
          type: value.includes('/')
            ? 'cidr'
            : ip.family === 4
              ? 'ipv4'
              : 'ipv6',
          value: ip.value,
        }
      : null;
  }
  if (type === 'domain|ip') {
    const parts = value.split('|');
    if (parts.length !== 2 || !parseIp(parts[1])) return null;
    value = parts[0];
    type = 'domain';
  }
  if (type === 'hostname' || type === 'domain') {
    const domain = normalizeDomain(value);
    return domain ? { type: 'domain', value: domain } : null;
  }
  if (type === 'url') return parseUrl(value) ? { type, value } : null;
  if (type.startsWith('filename|')) {
    const parts = value.split('|');
    if (parts.length !== 2 || !parts[0]) return null;
    value = parts[1];
    type = type.slice('filename|'.length);
  }
  const hashType = z.enum(['sha256', 'md5', 'sha1']).safeParse(type);
  if (!hashType.success) return null;
  const length =
    hashType.data === 'sha256' ? 64 : hashType.data === 'md5' ? 32 : 40;
  return value.length === length && /^[a-f0-9]+$/i.test(value)
    ? { type: hashType.data, value: value.toLowerCase() }
    : null;
}

const tagsSchema = z.array(z.object({ name: z.string() })).optional();
const attributeSchema = z
  .object({
    type: z.string(),
    value: z.string(),
    timestamp: z.string().or(z.number()),
    first_seen: z.string().nullish(),
    last_seen: z.string().nullish(),
    event_id: z.string().or(z.number()).optional(),
    uuid: z.string().optional(),
    to_ids: z.union([
      z.boolean(),
      z.literal(0),
      z.literal(1),
      z.literal('0'),
      z.literal('1'),
    ]),
    deleted: z.union([z.boolean(), z.number(), z.string()]).optional(),
    Tag: tagsSchema,
    Event: z.object({ Tag: tagsSchema }).passthrough().optional(),
  })
  .passthrough();

function seenAt(value: string | number): number {
  return /^\d+(?:\.\d+)?$/.test(String(value))
    ? Number(value) * 1000
    : Date.parse(String(value));
}
export function indicatorExpiry(lastSeen: number, retentionDays: number) {
  return lastSeen + retentionDays * 86400000;
}
function confidenceFromTags(tags: string[]) {
  const levels = new Map([
    ['low', 20],
    ['medium', 50],
    ['high', 80],
    ['completely-confident', 100],
    ['usually-confident', 80],
    ['fairly-confident', 50],
    ['rarely-confident', 20],
    ['unconfident', 0],
  ]);
  const scores = tags.flatMap(tag => {
    const match = /^(?:misp:)?confidence-level[:=]"?([^"\s]+)"?$/.exec(
      tag.toLowerCase(),
    );
    if (!match) return [];
    const score = /^\d{1,3}$/.test(match[1])
      ? Number(match[1])
      : levels.get(match[1]);
    return score !== undefined && score <= 100 ? [score] : [];
  });
  return scores.length ? Math.min(...scores) : 50;
}
export function mapMispAttribute(
  input: unknown,
  source: string,
  retentionDays: number,
  /** Events that are a full current list, and the time they were read. */
  snapshot?: { events: ReadonlySet<string>; seenAt: number },
): Indicator | null {
  const parsed = attributeSchema.safeParse(input);
  if (!parsed.success) return null;
  const a = parsed.data;
  if (
    ![true, 1, '1'].includes(a.to_ids) ||
    [true, 1, '1'].includes(a.deleted ?? false)
  )
    return null;
  const mapped = mapMispValue(a.type, a.value);
  if (!mapped) return null;
  const first = seenAt(a.first_seen || a.timestamp);
  const reported = seenAt(a.last_seen || a.timestamp);
  // Being on a current list is itself a sighting, whatever date MISP holds.
  const last =
    snapshot?.events.has(String(a.event_id ?? '')) && Number.isFinite(reported)
      ? Math.max(snapshot.seenAt, first)
      : reported;
  const expiry = indicatorExpiry(last, retentionDays);
  if (
    ![first, last, expiry].every(
      time => Number.isFinite(time) && time >= 0 && time < Date.UTC(2300, 0, 1),
    ) ||
    (a.first_seen && a.last_seen && first > reported)
  )
    return null;
  const tags = [
    ...new Set(
      [...(a.Tag ?? []), ...(a.Event?.Tag ?? [])].map(tag => tag.name),
    ),
  ].sort();
  return {
    ...mapped,
    source,
    tags,
    confidence: confidenceFromTags(tags),
    first_seen: new Date(first).toISOString(),
    last_seen: new Date(last).toISOString(),
    expires_at: new Date(expiry).toISOString(),
    misp_event_id: String(a.event_id ?? ''),
    misp_attribute_uuid: a.uuid ?? '',
    to_ids: true,
  };
}

export function edlValue(
  kind: EdlKind,
  row: Pick<Indicator, 'type' | 'value'>,
  allowlist: string[],
): string | null {
  if (kind === 'ip' || kind === 'ipv6') {
    if (!['ipv4', 'ipv6', 'cidr'].includes(row.type)) return null;
    const ip = parseIp(row.value);
    return ip &&
      ip.family === (kind === 'ip' ? 4 : 6) &&
      isPublicIp(row.value) &&
      !isAllowlisted(ip.value, allowlist)
      ? ip.value
      : null;
  }
  if (kind === 'domain') {
    const domain = row.type === 'domain' ? normalizeDomain(row.value) : null;
    return domain && !isAllowlisted(domain, allowlist) ? domain : null;
  }
  const url = row.type === 'url' ? parseUrl(row.value) : null;
  if (!url || isIndicatorAllowlisted(row, allowlist)) return null;
  const authority = row.value.match(/^https?:\/\/([^/?#]+)/i)?.[1];
  const explicitPort = authority?.match(/:(\d+)$/)?.[1];
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const port = explicitPort
    ? `:${Number(explicitPort)}`
    : url.port
      ? `:${url.port}`
      : '';
  const output = `${host}${port}${url.pathname}${url.search}`;
  return output.length <= 2048 ? output : null;
}

export function formatEdl(values: string[]) {
  return [...new Set(values)].sort().join('\n') + '\n';
}
export function formatCsv(rows: ExportIndicator[]) {
  const columns = [
    'value',
    'type',
    'source',
    'confidence',
    'first_seen',
    'last_seen',
    'expires_at',
  ] as const;
  const cell = (input: string | number) => {
    const value = String(input).replace(/^[=+\-@\t\r]/, match => `'${match}`);
    return `"${value.replace(/"/g, '""')}"`;
  };
  return (
    columns.join(',') +
    '\r\n' +
    rows
      .map(row => columns.map(column => cell(row[column])).join(',') + '\r\n')
      .join('')
  );
}

export type IngestPage =
  | unknown[]
  | { attributes: unknown[]; resultCount?: number };

/** Where the next bounded run should continue. Updated after every page that
 * is fully written, so a caller can read it even after a failure.
 */
export type IngestProgress = {
  /** First page the next run should fetch. */
  nextPage: number;
  /** This run reached the end of the source and started again at page 1. */
  wrapped: boolean;
};

/** Fixed page size preserves MISP's offsets. The cap counts examined attributes,
 * including skips. Filtering can empty a populated source page; metadata must
 * confirm native exhaustion. Unknown counts scan to the request bound. Legacy
 * array callers retain their empty-page stop. Bound requests independently.
 *
 * A run starts at `startPage` and, on reaching the end of the source, wraps to
 * page 1 and stops before revisiting `startPage`. Successive bounded runs thus
 * cycle through a source larger than one run's bound instead of rereading its
 * first pages forever. Rereading a page is harmless: rows are replaced by key.
 */
export async function ingestPages(options: {
  pageSize: number;
  maxIndicators: number;
  fetchPage: (page: number, limit: number) => Promise<IngestPage>;
  map: (attribute: unknown) => Indicator | null;
  write: (rows: Indicator[]) => Promise<void>;
  startPage?: number;
  progress?: IngestProgress;
  /** Page 1 is about to be read. */
  onStart?: () => Promise<void>;
  /** The source confirmed its end. Not called when a bound stops the run. */
  onEnd?: () => Promise<void>;
}) {
  const stats = { pages: 0, examined: 0, inserted: 0, skipped: 0 };
  const startPage = Math.max(1, Math.floor(options.startPage ?? 1));
  const progress = options.progress ?? { nextPage: startPage, wrapped: false };
  progress.nextPage = startPage;
  progress.wrapped = false;
  const maxPages = Math.ceil(options.maxIndicators / options.pageSize) + 1;
  let page = startPage;
  while (stats.examined < options.maxIndicators && stats.pages < maxPages) {
    if (progress.wrapped && page >= startPage) break;
    if (page === 1) await options.onStart?.();
    const response = await options.fetchPage(page, options.pageSize);
    stats.pages++;
    const received = Array.isArray(response) ? response : response.attributes;
    // Some MISP versions report one more than the page holds, so an empty page
    // past the end has a count of 1. Treat that as the end of the source.
    if (
      !received.length &&
      (Array.isArray(response) ||
        response.resultCount === 0 ||
        (response.resultCount === 1 && options.pageSize > 1))
    ) {
      await options.onEnd?.();
      // The end of the source. Start again from the beginning, once.
      if (startPage > 1 && !progress.wrapped) {
        progress.wrapped = true;
        progress.nextPage = 1;
        page = 1;
        continue;
      }
      progress.nextPage = 1;
      break;
    }
    const attributes = received.slice(
      0,
      options.maxIndicators - stats.examined,
    );
    const rows = attributes.flatMap(attribute => options.map(attribute) ?? []);
    if (rows.length) await options.write(rows);
    stats.examined += attributes.length;
    stats.inserted += rows.length;
    stats.skipped += attributes.length - rows.length;
    // A page cut short by the cap is read again next time from its start.
    progress.nextPage = attributes.length < received.length ? page : page + 1;
    page++;
  }
  // Without a usable result count, pages past the end look like filtered
  // pages, so a run resumed there would only ever see empty pages and keep
  // moving further out. A resumed run that found nothing starts over instead.
  if (startPage > 1 && !progress.wrapped && stats.examined === 0)
    progress.nextPage = 1;
  return stats;
}
