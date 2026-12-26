import { createHash, timingSafeEqual } from 'node:crypto';

import express from 'express';
import { z } from 'zod';

import { THREAT_INTEL } from '@/config';
import { validateUserAccessKey } from '@/middleware/auth';
import { type CachedExport, cachedExport } from '@/threatIntel/exportCache';
import {
  type EdlKind,
  edlValue,
  type ExportIndicator,
  formatCsv,
  formatEdl,
  indicatorTypes,
  isIndicatorAllowlisted,
} from '@/threatIntel/indicators';
import { queryIndicators } from '@/threatIntel/storage';
import { scrubThreatIntelTrace } from '@/threatIntel/tracing';
import rateLimiter from '@/utils/rateLimiter';

const hash = (value: string) => createHash('sha256').update(value).digest();
export function matchesEdlToken(candidate: unknown, token: string) {
  return (
    typeof candidate === 'string' &&
    !!token &&
    timingSafeEqual(hash(candidate), hash(token))
  );
}

const router = express.Router();
router.use(scrubThreatIntelTrace);
router.use(
  rateLimiter({
    windowMs: 60000,
    max: 100,
    standardHeaders: true,
    legacyHeaders: false,
  }),
);

const authenticate: express.RequestHandler = async (req, res, next) => {
  if (req.method !== 'GET') return res.sendStatus(405);
  const bearer = req.get('Authorization')?.match(/^Bearer (.+)$/i)?.[1];
  if (
    matchesEdlToken(bearer, THREAT_INTEL.edlToken) ||
    matchesEdlToken(req.query.token, THREAT_INTEL.edlToken)
  )
    return next();
  try {
    return await validateUserAccessKey(req, res, next);
  } catch {
    return res.status(503).json({ message: 'Authentication unavailable' });
  }
};

const integerQuery = (max: number, fallback: number, min = 0) =>
  z
    .string()
    .regex(/^\d+$/)
    .default(String(fallback))
    .transform(Number)
    .pipe(z.number().int().min(min).max(max));
const querySchema = z.object({
  source: z.string().min(1).max(200).optional(),
  min_confidence: integerQuery(100, 0),
  max: integerQuery(THREAT_INTEL.maxIndicators, THREAT_INTEL.maxIndicators, 1),
  token: z.string().max(4096).optional(),
  type: z.enum(indicatorTypes).optional(),
});
const edlKinds = z.enum(['ip', 'ipv6', 'domain', 'url']);

async function buildExport(
  filters: Parameters<typeof queryIndicators>[0],
  kind?: EdlKind,
): Promise<CachedExport> {
  const rows = await queryIndicators(filters);
  const selected: ExportIndicator[] = [];
  const values = new Set<string>();
  for (const row of rows) {
    if (isIndicatorAllowlisted(row, THREAT_INTEL.allowlist)) continue;
    const value = kind
      ? edlValue(kind, row, THREAT_INTEL.allowlist)
      : row.value;
    if (value !== null && !values.has(value)) {
      values.add(value);
      selected.push(row);
    }
  }
  const body = kind ? formatEdl([...values]) : formatCsv(selected);
  let lastModified: string | undefined;
  if (selected.length) {
    const latest = selected.reduce(
      (newest, row) => Math.max(newest, Date.parse(row.ingested_at)),
      0,
    );
    if (Number.isFinite(latest)) lastModified = new Date(latest).toUTCString();
  }
  return {
    body,
    etag: `"${hash(body).toString('hex')}"`,
    lastModified,
    contentType: kind ? 'text/plain; charset=utf-8' : 'text/csv; charset=utf-8',
  };
}

async function respond(
  req: express.Request,
  res: express.Response,
  kind?: EdlKind,
) {
  const parsed = querySchema.strict().safeParse(req.query);
  if (!parsed.success || (kind && parsed.data.type !== undefined))
    return res
      .status(400)
      .json({ message: 'Invalid threat intelligence query' });
  const params = parsed.data;
  try {
    const types =
      kind === 'ip'
        ? (['ipv4', 'cidr'] as const)
        : kind === 'ipv6'
          ? (['ipv6', 'cidr'] as const)
          : kind
            ? ([kind] as const)
            : params.type
              ? [params.type]
              : indicatorTypes;
    const filters = {
      source: params.source,
      minConfidence: params.min_confidence,
      max: params.max,
      types: [...types],
    };
    // The token is not part of the key: every caller reaching here is
    // authenticated, and the list is the same whoever asks for it.
    const result = await cachedExport(
      JSON.stringify([kind ?? 'csv', filters]),
      () => buildExport(filters, kind),
    );
    res.set('Cache-Control', 'private, max-age=300');
    res.set('ETag', result.etag);
    res.vary('Authorization');
    if (result.lastModified) res.set('Last-Modified', result.lastModified);
    res.set('Content-Type', result.contentType);
    if (
      req
        .get('If-None-Match')
        ?.split(',')
        .some(
          value =>
            value.trim() === '*' ||
            value.trim().replace(/^W\//, '') === result.etag,
        )
    )
      return res.status(304).end();
    return res.status(200).send(result.body);
  } catch {
    return res
      .status(503)
      .json({ message: 'Threat intelligence export unavailable' });
  }
}

/**
 * @openapi
 * components:
 *   securitySchemes:
 *     EdlToken:
 *       type: apiKey
 *       in: query
 *       name: token
 *   parameters:
 *     ThreatSource:
 *       in: query
 *       name: source
 *       description: Restrict to one source name.
 *       schema: { type: string }
 *     ThreatConfidence:
 *       in: query
 *       name: min_confidence
 *       description: Minimum confidence, from 0 to 100.
 *       schema: { type: integer, minimum: 0, maximum: 100, default: 0 }
 *     ThreatMax:
 *       in: query
 *       name: max
 *       description: Candidate limit; default and hard cap are THREAT_INTEL_MAX_INDICATORS (100000 by default).
 *       schema: { type: integer, minimum: 1 }
 * /api/v2/threat-intel/edl/{kind}.txt:
 *   get:
 *     operationId: getThreatIntelEdl
 *     summary: Export a firewall external dynamic list
 *     description: Active indicators deduplicated by value. IP lists exclude reserved ranges and all lists respect the operator allowlist. URL lists contain host/path without a scheme. Bearer accepts a user API key or the read-only EDL token.
 *     tags: [Threat Intelligence]
 *     security: [{ BearerAuth: [] }, { EdlToken: [] }]
 *     parameters:
 *       - in: path
 *         name: kind
 *         required: true
 *         schema: { type: string, enum: [ip, ipv6, domain, url] }
 *       - $ref: '#/components/parameters/ThreatSource'
 *       - $ref: '#/components/parameters/ThreatConfidence'
 *       - $ref: '#/components/parameters/ThreatMax'
 *       - in: header
 *         name: If-None-Match
 *         schema: { type: string }
 *     responses:
 *       '200':
 *         description: LF separated entries with a trailing newline. Cache-Control is private, max-age=300. ETag hashes the body; Last-Modified is the latest ingestion in the result.
 *         content:
 *           text/plain:
 *             schema: { type: string }
 *       '304': { description: Body is unchanged }
 *       '400': { description: Invalid parameters }
 *       '401': { description: Missing or invalid credentials }
 *       '429': { description: Rate limit exceeded }
 *       '503': { description: Intelligence storage or authentication unavailable }
 * /api/v2/threat-intel/export.csv:
 *   get:
 *     operationId: exportThreatIntelCsv
 *     summary: Export active indicators as CSV
 *     description: Deduplicates by value and respects the allowlist. Columns are value,type,source,confidence,first_seen,last_seen,expires_at. Cells are RFC4180 quoted and formula prefixes are neutralised. Bearer accepts a user API key or the EDL token.
 *     tags: [Threat Intelligence]
 *     security: [{ BearerAuth: [] }, { EdlToken: [] }]
 *     parameters:
 *       - $ref: '#/components/parameters/ThreatSource'
 *       - $ref: '#/components/parameters/ThreatConfidence'
 *       - $ref: '#/components/parameters/ThreatMax'
 *       - in: query
 *         name: type
 *         schema: { type: string, enum: [ipv4, ipv6, cidr, domain, url, sha256, md5, sha1] }
 *       - in: header
 *         name: If-None-Match
 *         schema: { type: string }
 *     responses:
 *       '200':
 *         description: CSV with CRLF line endings and the same cache validators as the EDL endpoints.
 *         content:
 *           text/csv:
 *             schema: { type: string }
 *       '304': { description: Body is unchanged }
 *       '400': { description: Invalid parameters }
 *       '401': { description: Missing or invalid credentials }
 *       '429': { description: Rate limit exceeded }
 *       '503': { description: Intelligence storage or authentication unavailable }
 */
router.get('/edl/:kind.txt', authenticate, async (req, res) => {
  const kind = edlKinds.safeParse(req.params.kind);
  if (!kind.success) return res.sendStatus(404);
  return respond(req, res, kind.data);
});
router.get('/export.csv', authenticate, (req, res) => respond(req, res));

export default router;
