import { sanitizeUrl } from '@braintree/sanitize-url';
import { effectiveRole } from '@hyperdx/common-utils/dist/governancePermissions';
import { SplExecutionRequestSchema } from '@hyperdx/common-utils/dist/splExecution';
import express, { RequestHandler, Response } from 'express';
import { createProxyMiddleware } from 'http-proxy-middleware';
import { performance } from 'perf_hooks';
import { z } from 'zod';
import { validateRequest } from 'zod-express-middleware';

import { CODE_VERSION } from '@/config';
import { getConnectionById } from '@/controllers/connection';
import {
  checkSplExecutionDependencies,
  splConnectionHash,
  splErrorResponse,
  staleSpl,
  validateSplInspection,
} from '@/controllers/splExecution';
import { beginAudit, completeAudit } from '@/governance/audit';
import { boundQueryParams, querySecondsFor } from '@/governance/queryLimits';
import { assertReadOnlySql } from '@/governance/readOnlySql';
import { assertOwnSetting } from '@/governance/readOnlySqlSources';
import { getNonNullUserWithTeam } from '@/middleware/auth';
import { knownSize } from '@/middleware/bodyLimits';
import { queryPlace } from '@/middleware/queryPlace';
import { validateRequestHeaders } from '@/middleware/validation';
import {
  getClicksecManagedReadBinding,
  ManagedReadBindingError,
} from '@/services/clicksecManagedReadBinding';
import { coreProfile } from '@/services/singleNodeHotContract';
import {
  forceReadOnlyClickHouseParams,
  stripClientClickHouseCredentialHeaders,
  stripClientClickHouseCredentialParams,
} from '@/utils/clickhouseProxyAuth';
import { normalizeClickHouseMultipart } from '@/utils/clickhouseProxyMultipart';
import { BaseError } from '@/utils/errors';
import { recordOperationOutcome } from '@/utils/instrumentation';
import logger from '@/utils/logger';
import {
  boundManagedProxyQueryParams,
  getManagedProxyQueryLimits,
} from '@/utils/managedProxyQueryLimits';
import { IPV6_BRACKET_RE, isPrivateIp } from '@/utils/validators';
import { objectIdSchema } from '@/utils/zod';

// SLO operations for the ClickHouse proxy. Both paths swallow their errors
// (returning JSON / writing the response directly) so they never reach the API
// error middleware — they must report their own SLIs. See
// agent_docs/observability.md.
const CONNECTION_TEST_OPERATION = 'clickhouse_proxy.connection_test';
const QUERY_PROXY_OPERATION = 'clickhouse_proxy.query';

/**
 * Validates and sanitizes a URL path to prevent injection attacks.
 * - Recursively decodes to catch double/triple encoding of ? and &
 * - Rejects paths with encoded query string characters in pathname
 * - Prevents protocol-based attacks (javascript:, data:, etc.)
 * - Prevents host injection via protocol-relative URLs
 *
 * @param basePath - The path to validate (may include query string)
 * @returns Sanitized path with pathname and query string
 * @throws Error if path contains malicious patterns
 */
const validateAndSanitizePath = (basePath: string): string => {
  // Extract pathname portion (before any literal ?) for encoding attack check
  // Must be done BEFORE sanitizeUrl because it decodes percent-encoded chars
  const firstQuestionMark = basePath.indexOf('?');
  const rawPathname =
    firstQuestionMark >= 0 ? basePath.slice(0, firstQuestionMark) : basePath;

  // Recursively decode pathname to prevent double-encoding attacks
  // (e.g., %253F -> %3F -> ?, %2526 -> %26 -> &)
  let decodedPathname = rawPathname;
  let prevDecoded = '';
  const maxIterations = 10; // Prevent infinite loops
  let iterations = 0;
  while (decodedPathname !== prevDecoded && iterations < maxIterations) {
    prevDecoded = decodedPathname;
    try {
      decodedPathname = decodeURIComponent(decodedPathname);
    } catch {
      throw new Error('Invalid pathname: malformed URL encoding');
    }
    iterations++;
  }

  // Validate fully-decoded pathname doesn't contain query string characters
  if (decodedPathname.includes('?') || decodedPathname.includes('&')) {
    throw new Error('Invalid pathname: contains query string characters');
  }

  // Sanitize URL to prevent protocol-based attacks (javascript:, data:, etc.)
  const sanitizedPath = sanitizeUrl(basePath);
  if (sanitizedPath === 'about:blank') {
    throw new Error('Invalid pathname: potentially malicious URL');
  }

  // Use URL parsing to properly separate pathname from query params
  const parsedUrl = new URL(sanitizedPath, 'http://localhost');

  // Prevent host injection via protocol-relative URLs (e.g., //evil.com)
  if (parsedUrl.hostname !== 'localhost') {
    throw new Error('Invalid pathname: host injection attempt');
  }

  return `${parsedUrl.pathname}${parsedUrl.search}`;
};

const router = express.Router();

const CUSTOM_SETTING_KEY_SEP = '_';
const CUSTOM_SETTING_KEY_USER_SUFFIX = 'user';

router.post(
  '/test',
  validateRequest({
    body: z.object({
      host: z.string().url(),
      username: z.string().optional(),
      password: z.string().optional(),
    }),
  }),
  async (req, res) => {
    if (coreProfile())
      return res
        .status(403)
        .json({ success: false, error: 'Owned storage connection required' });
    const { host, username, password } = req.body;

    // Restrict to http/https to prevent file://, gopher://, etc.
    const parsedHost = new URL(host);
    if (parsedHost.protocol !== 'http:' && parsedHost.protocol !== 'https:') {
      return res
        .status(400)
        .json({ success: false, error: 'Invalid protocol' });
    }
    const hostname = parsedHost.hostname.replace(IPV6_BRACKET_RE, '');
    if (isPrivateIp(hostname)) {
      return res.status(400).json({ success: false, error: 'Invalid host' });
    }

    const startedAt = performance.now();
    try {
      const result = await fetch(`${host}/?query=SELECT 1`, {
        headers: {
          'X-ClickHouse-User': username || '',
          'X-ClickHouse-Key': password || '',
        },
        signal: AbortSignal.timeout(2000),
      });
      // For status codes 204-399
      if (!result.ok) {
        recordOperationOutcome({
          operation: CONNECTION_TEST_OPERATION,
          outcome: 'error',
          durationMs: performance.now() - startedAt,
        });
        // Do not reflect the raw response body to avoid leaking internal
        // service responses in case of a misconfigured or SSRF host.
        return res.status(result.status).json({
          success: false,
          error: 'Error connecting to ClickHouse server',
        });
      }
      const data = await result.json();
      recordOperationOutcome({
        operation: CONNECTION_TEST_OPERATION,
        outcome: 'success',
        durationMs: performance.now() - startedAt,
      });
      return res.json({ success: data === 1 });
    } catch (e: any) {
      recordOperationOutcome({
        operation: CONNECTION_TEST_OPERATION,
        outcome: 'error',
        durationMs: performance.now() - startedAt,
      });
      // fetch returns a 400+ error and throws
      console.error(e);
      const errorMessage =
        e.cause?.code === 'ENOTFOUND'
          ? `Unable to resolve host: ${e.cause.hostname}`
          : e.cause?.message ||
            e.message ||
            'Error connecting to ClickHouse server';

      return res.status(500).json({
        success: false,
        error:
          errorMessage +
          ', please check the host and credentials and try again.',
      });
    }
  },
);

const hasConnectionId = validateRequestHeaders(
  z.object({
    'x-hyperdx-connection-id': objectIdSchema,
  }),
);

const getConnection: RequestHandler =
  // prettier-ignore-next-line
  async (req, res, next) => {
    try {
      const { teamId } = getNonNullUserWithTeam(req);
      const connection_id = req.headers['x-hyperdx-connection-id']!; // ! because zod already validated
      delete req.headers['x-hyperdx-connection-id'];
      // HTTP proxy middleware otherwise forwards client credentials unchanged.
      // In particular, an empty stored password must not let a caller supply
      // X-ClickHouse-Key for the selected Connection.
      stripClientClickHouseCredentialHeaders(req.headers);
      const hyperdx_connection_id = Array.isArray(connection_id)
        ? connection_id.join('')
        : connection_id;

      let managedBinding;
      try {
        managedBinding = await getClicksecManagedReadBinding(teamId.toString());
        if (managedBinding) {
          try {
            req._hdx_managed_query_limits = await getManagedProxyQueryLimits();
          } catch {
            throw new ManagedReadBindingError();
          }
        }
      } catch (error) {
        if (!(error instanceof ManagedReadBindingError)) throw error;
        recordOperationOutcome({
          operation: QUERY_PROXY_OPERATION,
          outcome: 'error',
          durationMs: 0,
        });
        res.status(503).send('Managed ClickSec read unavailable');
        return;
      }
      if (
        managedBinding &&
        hyperdx_connection_id !== managedBinding.connectionId
      ) {
        recordOperationOutcome({
          operation: QUERY_PROXY_OPERATION,
          outcome: 'error',
          durationMs: 0,
        });
        res.status(403).send('Connection is not the managed ClickSec read');
        return;
      }

      const connection = await getConnectionById(
        teamId.toString(),
        hyperdx_connection_id,
        managedBinding == null,
      );

      if (!connection) {
        res.status(404).send('Connection not found');
        return;
      }

      req._hdx_connection = {
        host: managedBinding?.host ?? connection.host,
        id: connection.id,
        name: connection.name,
        password: managedBinding?.password ?? connection.password,
        username: managedBinding?.username ?? connection.username,
        hyperdxSettingPrefix: managedBinding
          ? undefined
          : connection.hyperdxSettingPrefix,
      };
      if (!managedBinding)
        req._hdx_query_seconds = await querySecondsFor(teamId.toString());
      if (managedBinding) {
        req._hdx_managed_database = managedBinding.database;
        delete req.headers['x-clickhouse-database'];
        delete req.headers['x-clickhouse-default-database'];
      }
      next();
    } catch (e) {
      console.error('Error setting up proxy hdx connection', e);
      next(e);
    }
  };

const proxyMiddleware: RequestHandler =
  // prettier-ignore-next-line
  createProxyMiddleware({
    target: '', // doesn't matter. it should be overridden by the router
    changeOrigin: true,
    pathFilter: (path, _req) => {
      return _req.method === 'GET' || _req.method === 'POST';
    },
    pathRewrite: function (path, req) {
      const sanitizedPath = validateAndSanitizePath(
        path.replace(/^\/clickhouse-proxy/, ''),
      );

      const parsedUrl = new URL(sanitizedPath, 'http://localhost');
      const { searchParams, pathname } = parsedUrl;
      // The selected server binding or external Connection supplies the
      // ClickHouse identity. Query parameters cannot replace it.
      stripClientClickHouseCredentialParams(searchParams);

      if (req._hdx_managed_database) {
        for (const key of [...searchParams.keys()]) {
          if (
            key.toLowerCase() === 'database' ||
            key.toLowerCase() === 'default_database'
          ) {
            searchParams.delete(key);
          }
        }
        searchParams.set('database', req._hdx_managed_database);
        if (!req._hdx_managed_query_limits)
          throw new Error('Managed reader query limits unavailable');
        boundManagedProxyQueryParams(
          searchParams,
          req._hdx_managed_query_limits,
        );
      } else {
        if (!req._hdx_query_seconds)
          throw new Error('Query limits unavailable');
        boundQueryParams(searchParams, req._hdx_query_seconds);
      }
      forceReadOnlyClickHouseParams(searchParams);

      // Append user email as custom ClickHouse setting for query log annotation if the prefix was set
      const hyperdxSettingPrefix = req._hdx_connection?.hyperdxSettingPrefix;
      if (hyperdxSettingPrefix) {
        const userEmail = req.user?.email;
        if (userEmail) {
          const userSettingKey = `${hyperdxSettingPrefix}${CUSTOM_SETTING_KEY_SEP}${CUSTOM_SETTING_KEY_USER_SUFFIX}`;
          searchParams.set(userSettingKey, userEmail);
        } else {
          logger.debug('hyperdxSettingPrefix set, no session user found');
        }
      }

      return `${pathname}?${searchParams.toString()}`;
    },
    router: _req => {
      if (!_req._hdx_connection?.host) {
        throw new Error('[createProxyMiddleware] Connection not found');
      }
      return _req._hdx_connection.host;
    },
    on: {
      proxyReq: (proxyReq, _req, res) => {
        // set user-agent to the hyperdx version identifier
        proxyReq.setHeader('user-agent', `hyperdx ${CODE_VERSION}`);

        if (_req._hdx_connection?.username) {
          proxyReq.setHeader(
            'X-ClickHouse-User',
            _req._hdx_connection.username,
          );
        }
        // Passwords can be empty
        if (_req._hdx_connection?.password) {
          proxyReq.setHeader('X-ClickHouse-Key', _req._hdx_connection.password);
        }

        if (_req.method !== 'POST') {
          console.error(`Unsupported method ${_req.method}`);
          return res.sendStatus(405);
        }

        let body = _req.body;
        if (_req.headers['content-type'] === 'application/json') {
          try {
            body = JSON.stringify(body);
          } catch (e) {
            console.error(e);
          }
        }

        try {
          proxyReq.write(body);
        } catch (e) {
          console.error(
            `clickhouseProxy error writing body, body is type ${typeof body}`,
          );
        }
      },
      proxyRes: (proxyRes, _req, res) => {
        // External Connection hosts may be client-selected. Target cookies
        // must not be installed on the API origin beside our session cookie.
        delete proxyRes.headers['set-cookie'];
        const startedAt = (res as Response).locals?.hdxProxyStartedAt;
        const statusCode = proxyRes.statusCode ?? 0;
        recordOperationOutcome({
          operation: QUERY_PROXY_OPERATION,
          // A response (even a 4xx/5xx from ClickHouse) means the proxy hop
          // itself worked; outcome reflects whether ClickHouse served it.
          outcome: statusCode < 400 ? 'success' : 'error',
          durationMs:
            typeof startedAt === 'number' ? performance.now() - startedAt : 0,
        });

        // since clickhouse v24, the cors headers * will be attached to the response by default
        // which will cause the browser to block the response
        if (_req.headers['access-control-request-method']) {
          proxyRes.headers['access-control-allow-methods'] =
            _req.headers['access-control-request-method'];
        }

        if (_req.headers['access-control-request-headers']) {
          proxyRes.headers['access-control-allow-headers'] =
            _req.headers['access-control-request-headers'];
        }

        if (_req.headers.origin) {
          proxyRes.headers['access-control-allow-origin'] = _req.headers.origin;
          proxyRes.headers['access-control-allow-credentials'] = 'true';
        }
      },
      error: (err, _req, _res) => {
        const startedAt = (_res as Response).locals?.hdxProxyStartedAt;
        recordOperationOutcome({
          operation: QUERY_PROXY_OPERATION,
          // No usable response from ClickHouse (connection refused, timeout,
          // DNS failure, ...) — a hard availability failure for the proxy.
          outcome: 'error',
          durationMs:
            typeof startedAt === 'number' ? performance.now() - startedAt : 0,
        });
        logger.warn(
          { code: 'code' in err ? err.code : undefined },
          'ClickHouse proxy transport failed',
        );
        (_res as Response).writeHead(502, {
          'Content-Type': 'application/json',
        });
        _res.end(
          JSON.stringify({
            success: false,
            error: 'ClickHouse upstream unavailable',
          }),
        );
      },
    },
    // ...(config.IS_DEV && {
    //   logger: console,
    // }),
  });

// Stamp a start time so the proxy callbacks can record query SLO latency.
const markProxyStart: RequestHandler = (_req, res, next) => {
  res.locals.hdxProxyStartedAt = performance.now();
  next();
};

const readQueryOnly: RequestHandler = async (req, res, next) => {
  try {
    const path = validateAndSanitizePath(req.url);
    const parameters = new URL(path, 'http://localhost').searchParams;
    if (parameters.getAll('query').length > 1)
      throw new Error('Ambiguous query');
    for (const name of parameters.keys()) assertOwnSetting(name);
    // With these ClickHouse would read other text than is checked here.
    if (
      parameters.has('decompress') ||
      (req.headers['content-encoding'] ?? 'identity') !== 'identity'
    )
      throw new Error('Encoded query');
    if (req.is('multipart/form-data')) {
      const normalized = await normalizeClickHouseMultipart(
        req.body,
        req.headers['content-type']!,
        parameters,
      );
      assertReadOnlySql(normalized.sql);
      req.body = normalized.body;
      req.headers['content-type'] = normalized.contentType;
      req.headers['content-length'] = String(normalized.body.length);
      delete req.headers['transfer-encoding'];
    } else {
      const body = req.body ?? '';
      if (typeof body !== 'string') throw new Error('Expected SQL text');
      assertReadOnlySql(`${parameters.get('query') ?? ''}\n${body}`);
    }
    return next();
  } catch (error) {
    try {
      const { teamId, userId } = getNonNullUserWithTeam(req);
      const id = await beginAudit({
        teamId: teamId.toString(),
        actorId: userId.toString(),
        permission: 'telemetry:read',
        operation: 'query.refused',
        role: effectiveRole(req.user ?? {}),
        reason: 'Non-read or ambiguous SQL refused',
      });
      await completeAudit(teamId.toString(), id, 403);
    } catch {
      return res
        .status(503)
        .json({ message: 'Privileged audit storage is unavailable' });
    }
    return res.status(403).json({
      message:
        error instanceof BaseError
          ? error.message
          : 'Only a single read query is allowed',
    });
  }
};

// Translate again at execution time, then enter the same native query guards.
router.post(
  '/spl',
  validateRequest({
    body: SplExecutionRequestSchema,
    query: z.object({}).strict(),
  }),
  async (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const preview = await validateSplInspection(req, req.body);
      const limits = await getManagedProxyQueryLimits();
      const params = new URLSearchParams({
        default_format: 'JSON',
        database: preview.binding.databaseName,
        max_result_rows: String(preview.rowLimit),
        max_result_bytes: '1048576',
        result_overflow_mode: 'throw',
        timeout_overflow_mode: 'throw',
        max_execution_time: '30',
        max_memory_usage: '67108864',
        max_threads: '1',
      });
      boundManagedProxyQueryParams(params, limits);
      req._hdx_spl_request = req.body;
      const nativeRequest: express.Request = req;
      nativeRequest.body = preview.sql;
      req.url = `/?${params}`;
      req.originalUrl = `/clickhouse-proxy${req.url}`;
      req.headers['x-hyperdx-connection-id'] = preview.connectionId;
      req.headers['content-type'] = 'text/plain';
      req.headers['content-length'] = String(Buffer.byteLength(preview.sql));
      delete req.headers['transfer-encoding'];
      delete req.headers['x-clickhouse-database'];
      delete req.headers['x-clickhouse-default-database'];
      next();
    } catch (error) {
      splErrorResponse(error, res, next);
    }
  },
  readQueryOnly,
  getConnection,
  queryPlace,
  async (req, res, next) => {
    try {
      if (req.aborted || res.destroyed) return;
      const input = req._hdx_spl_request!;
      if (
        !req._hdx_connection ||
        input.provenance.connectionHash !==
          splConnectionHash(req._hdx_connection, req._hdx_managed_database)
      )
        throw staleSpl();
      await checkSplExecutionDependencies(req, input);
      // Admission may wait while the operator tightens the native policy.
      // Rebound the already-limited request so a looser policy cannot raise it.
      const limits = await getManagedProxyQueryLimits().catch(() => {
        throw staleSpl();
      });
      if (
        req._hdx_managed_query_limits &&
        limits.maxConcurrentQueries <
          req._hdx_managed_query_limits.maxConcurrentQueries
      )
        throw staleSpl();
      const path = new URL(req.url, 'http://localhost');
      boundManagedProxyQueryParams(path.searchParams, limits);
      req.url = `${path.pathname}${path.search}`;
      req.originalUrl = `/clickhouse-proxy${req.url}`;
      req._hdx_managed_query_limits = limits;
      if (!req.aborted && !res.destroyed) next();
    } catch (error) {
      splErrorResponse(error, res, next);
    }
  },
  markProxyStart,
  proxyMiddleware,
);

router.get(
  '/*',
  hasConnectionId,
  readQueryOnly,
  getConnection,
  queryPlace,
  markProxyStart,
  proxyMiddleware,
);
router.post(
  '/*',
  hasConnectionId,
  // readBodies left the form unread and could not count one of unknown size.
  (req, res, next) =>
    req.is('multipart/form-data') && knownSize(req) == null
      ? res.status(411).json({
          message: 'Forms must state their length and not be compressed.',
        })
      : next(),
  express.raw({ type: 'multipart/form-data', limit: '32mb' }),
  readQueryOnly,
  getConnection,
  queryPlace,
  markProxyStart,
  proxyMiddleware,
);

export default router;
