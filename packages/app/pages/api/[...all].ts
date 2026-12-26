import { NextApiRequest, NextApiResponse } from 'next';
import { createProxyMiddleware } from 'http-proxy-middleware';

const DEFAULT_SERVER_URL = `http://127.0.0.1:${process.env.HYPERDX_API_PORT}`;

export const config = {
  api: {
    externalResolver: true,
    bodyParser: false,
  },
};

// In Vercel preview deployments we inline the entire Express API into the
// Next.js serverless function so a single deployment serves both the app and
// the API. In all other environments (Docker fullstack, standalone production)
// we proxy `/api/*` to a separately-deployed API service as before.
const isInlineApi = process.env.HDX_PREVIEW_INLINE_API === 'true';

// Made once. Each proxy adds a `close` listener to the HTTP server, which keeps
// it in memory until the process ends.
const proxy = createProxyMiddleware<NextApiRequest, NextApiResponse>({
  changeOrigin: true,
  // logger: console, // DEBUG
  pathRewrite: { '^/api': '' },
  target: process.env.SERVER_URL || DEFAULT_SERVER_URL,
  autoRewrite: true,
  on: {
    // The API limits failed sign-ins for each sender. It believes this header
    // only from this machine, so replace whatever the caller sent.
    proxyReq: (proxyRequest, request) => {
      proxyRequest.setHeader(
        'x-clicksec-peer',
        request.socket?.remoteAddress ?? 'unknown',
      );
    },
    error: (_error, _request, response) => {
      // This event indicates proxy transport failure, not an upstream HTTP
      // response. In particular, upstream ClickHouse SQL 500s pass through.
      if (!('writeHead' in response)) {
        response.destroy();
        return;
      }
      if (response.writableEnded) return;
      if (response.headersSent) {
        response.destroy();
        return;
      }
      response.writeHead(502, {
        'Content-Type': 'text/plain; charset=utf-8',
      });
      response.end('API proxy error');
    },
  },
  // ...(IS_DEV && {
  //   logger: console,
  // }),
});

export default async (req: NextApiRequest, res: NextApiResponse) => {
  if (isInlineApi) {
    // Lazy require so non-preview production builds
    const inlineApi = await import(
      /* webpackIgnore: true */
      /* turbopackIgnore: true */
      '@hyperdx/api/build/serverless'
    );
    const handler = inlineApi.default ?? inlineApi;
    return handler(req, res);
  }

  return proxy(req, res, error => {
    // HPM also calls next(error) after emitting its error event. Do not replace
    // the transport response or write again after headers/body have been sent.
    if (res.headersSent || res.writableEnded) return;
    if (error) {
      console.error(error);
      res.status(500).send('API proxy error');
      return;
    }
    res.status(404).send('Not found');
  });
};
