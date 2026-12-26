import { createHash } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';

const target = process.env.CLICKSEC_CATALOG_TARGET;
const publicUri = process.env.CLICKSEC_CATALOG_PUBLIC;
const controlRoot = process.env.CLICKSEC_LAKE_FAULT_ROOT;
const runId = process.env.CLICKSEC_LAKE_RUN_ID;
if (!target || !publicUri || !controlRoot || !runId) {
  throw new Error('missing proxy contract');
}

const boundaries = [
  ['after_object_durable_before_catalog_commit', 'before'],
  ['after_catalog_commit_before_offset_commit', 'after'],
];
const pathFor = (hook, suffix) => `${controlRoot}/${hook}-${runId}.${suffix}`;

const exists = async path => {
  try {
    await readFile(path);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
};

const receipt = async (hook, request, evidence) => {
  const hash = createHash('sha256').update(request).digest('hex');
  const pending = pathFor(hook, 'receipt.tmp');
  await writeFile(
    pending,
    `hook=${hook}\nrun=${runId}\nboundary_position=${evidence.position}\nupstream_status=${evidence.status}\nrequest_sha256=${hash}\n`,
    // Receipts contain only the run identifier, boundary metadata, and a hash;
    // the host-side proof runner must be able to validate them without
    // exposing the catalog request body.
    { mode: 0o644 },
  );
  await rename(pending, pathFor(hook, 'receipt'));
};

const waitRelease = async hook => {
  const deadline = Date.now() + 120_000;
  while (!(await exists(pathFor(hook, 'release')))) {
    if (Date.now() >= deadline) throw new Error(`release timeout: ${hook}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
};

createServer(async (request, response) => {
  try {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    process.stdout.write(
      `request method=${request.method} path=${request.url}\n`,
    );
    const requestPath = new URL(request.url ?? '/', target).pathname;
    // A table commit targets the table resource itself. Report-metrics and
    // other child endpoints are also POSTs below `/tables/`; pausing one of
    // those would produce a receipt without proving catalog state changed.
    const isTableMutation =
      request.method === 'POST' &&
      /\/namespaces\/[^/]+\/tables\/[^/]+$/.test(requestPath);
    const armed = isTableMutation
      ? await Promise.all(
          boundaries.map(async ([hook, position]) => ({
            hook,
            position,
            armed: await exists(pathFor(hook, 'arm')),
          })),
        )
      : [];
    const boundary = armed.find(item => item.armed);
    if (isTableMutation) {
      process.stdout.write(
        `table-mutation path=${request.url} armed=${boundary?.hook ?? 'none'}\n`,
      );
    }
    if (boundary?.position === 'before') {
      await receipt(
        boundary.hook,
        `${request.method} ${request.url}\n${body}`,
        {
          position: 'before_catalog_commit',
          status: 'not_called',
        },
      );
      await waitRelease(boundary.hook);
    }

    const headers = { ...request.headers };
    delete headers.host;
    delete headers['content-length'];
    delete headers['accept-encoding'];
    const upstream = await fetch(new URL(request.url ?? '/', target), {
      method: request.method,
      headers,
      body: ['GET', 'HEAD'].includes(request.method ?? '') ? undefined : body,
    });
    let upstreamBody = Buffer.from(await upstream.arrayBuffer());
    if (request.method === 'GET' && request.url?.includes('/v1/config')) {
      const config = JSON.parse(upstreamBody.toString('utf8'));
      config.overrides = { ...config.overrides, uri: publicUri };
      upstreamBody = Buffer.from(JSON.stringify(config));
    }
    if (boundary?.position === 'after') {
      await receipt(
        boundary.hook,
        `${request.method} ${request.url}\n${body}`,
        {
          position: 'after_catalog_commit_before_control_offset_commit',
          status: upstream.status,
        },
      );
      await waitRelease(boundary.hook);
    }
    const responseHeaders = Object.fromEntries(upstream.headers);
    delete responseHeaders['content-length'];
    delete responseHeaders['content-encoding'];
    response.writeHead(upstream.status, responseHeaders);
    response.end(upstreamBody);
  } catch (error) {
    process.stderr.write(
      `catalog-control error=${error instanceof Error ? error.message : 'unknown'}\n`,
    );
    response.writeHead(502, { 'content-type': 'text/plain' });
    response.end('bounded catalog control failed');
  }
}).listen(8181, '0.0.0.0');
