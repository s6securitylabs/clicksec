import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createServer } from 'node:http';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const original = require('micromatch');
const proxyRequire = createRequire(require.resolve('http-proxy-middleware'));
const match = proxyRequire('micromatch');
const adapterPackage = JSON.parse(
  readFileSync(
    join(dirname(proxyRequire.resolve('micromatch')), 'package.json'),
  ),
);

test('only the proxy consumer resolves the bounded matching adapter', () => {
  assert.equal(adapterPackage.name, '@clicksec/proxy-glob-matcher');
  assert.equal(adapterPackage.dependencies.picomatch, '4.0.7');
  assert.equal(typeof original.braceExpand, 'function');
  assert.notEqual(
    require.resolve('micromatch'),
    proxyRequire.resolve('micromatch'),
  );
});

test('proxy matching preserves positive, negative and ordered glob contracts', () => {
  const paths = [
    '/api/a.js',
    '/api/b.ts',
    '/api/private/a.js',
    '/health',
    '/.hidden',
    '/api/1',
    '/api/3',
  ];
  const patterns = [
    '/api/**',
    ['/api/**', '!**/private/**'],
    ['!**/private/**'],
    ['!/api/**', '/api/a.js'],
    ['/api/**', '!/api/**', '/api/b.ts'],
    ['/api/{a,b}.{js,ts}'],
    ['/api/{1..3}'],
    ['/api/@(a|b).*'],
    ['/api/+(a|b).*'],
    ['!(/api/a.js)'],
    ['/api/!(*.js)'],
    ['!/api/**', '!(/api/b.ts)'],
    ['!!/api/**'],
    ['/api/[ab].?s'],
    ['/api/**', '!/api/private/**', '/api/private/a.js'],
    ['/missing/**'],
    [],
  ];
  for (const path of paths) {
    for (const pattern of patterns) {
      assert.deepEqual(
        match([path], pattern),
        original([path], pattern),
        JSON.stringify({ path, pattern }),
      );
    }
  }
});

test('unsupported calls and excessive patterns fail before parsing', () => {
  assert.throws(() => match(['/a'], 'a', {}), /options/);
  assert.throws(() => match(['/a', '/b'], '*'), /one pathname/);
  assert.throws(() => match([undefined], '*'), /pathname/);
  assert.throws(() => match(['/a'], [1]), /string/);
  assert.throws(() => match(['/a'], 'a'.repeat(4097)), /length/);
  assert.throws(() => match(['/a'], Array(129).fill('*')), /count/);
  assert.throws(
    () => match(['/a'], '{'.repeat(33) + 'a' + '}'.repeat(33)),
    /nesting/,
  );
  assert.throws(
    () => match(['/a'], '@('.repeat(33) + 'a' + ')'.repeat(33)),
    /nesting/,
  );
  assert.throws(
    () => match(['/api/[a'], '/api/[' + '@('.repeat(33) + 'a' + ')'.repeat(33)),
    /nesting/,
  );
  assert.throws(() => match(['/a'], '{)'.repeat(33)), /nesting/);
  assert.throws(
    () => match(['/api/b'], '/api/+(*(a)|*(b))'),
    /parenthesis nesting/,
  );
  assert.throws(
    () => match(['/api/a'], '/api/@(a|@(b|c))'),
    /parenthesis nesting/,
  );
  assert.throws(
    () => match(['/a'], '{'.repeat(12000) + 'x' + '}'.repeat(12000)),
    /length/,
  );
});

const listen = server =>
  new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const close = server =>
  new Promise((resolve, reject) =>
    server.close(error => (error ? reject(error) : resolve())),
  );

test('real proxy transport preserves filtering, rewriting and refusal', async () => {
  const { createProxyMiddleware } = await import('http-proxy-middleware');
  const received = [];
  const refusals = [];
  const upstream = createServer((req, res) => {
    received.push({
      url: req.url,
      method: req.method,
      header: req.headers['x-proof'],
    });
    res.end('upstream');
  });
  await listen(upstream);
  const target = `http://127.0.0.1:${upstream.address().port}`;
  let filter = ['/api/**', '!**/private/**'];
  const server = createServer((req, res) => {
    const proxy = createProxyMiddleware({
      target,
      logger: {
        error: error => refusals.push(error.message),
        info() {},
        warn() {},
      },
      pathFilter: filter,
      pathRewrite: { '^/api': '' },
      on: {
        error: (_error, _req, response) => {
          response.writeHead(502);
          response.end('transport refused');
        },
      },
    });
    proxy(req, res, error => {
      res.writeHead(error ? 500 : 404);
      res.end(error ? 'filter refused' : 'not matched');
    });
  });
  await listen(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    let response = await fetch(`${base}/api/events?value=1`, {
      method: 'POST',
      body: 'synthetic',
      headers: { 'x-proof': 'synthetic' },
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'upstream');
    assert.deepEqual(received, [
      { url: '/events?value=1', method: 'POST', header: 'synthetic' },
    ]);
    assert.equal((await fetch(`${base}/api/private/events`)).status, 404);
    assert.equal((await fetch(`${base}/outside`)).status, 404);
    assert.equal(received.length, 1);
    filter = '/api';
    assert.equal((await fetch(`${base}/api/prefix`)).status, 200);
    filter = (_path, req) => req.method === 'GET';
    assert.equal((await fetch(`${base}/api/callback`)).status, 200);
    assert.equal(
      (await fetch(`${base}/api/callback`, { method: 'DELETE' })).status,
      404,
    );
    const count = received.length;
    filter = '/api/' + '{'.repeat(33) + 'x,y' + '}'.repeat(33);
    assert.equal((await fetch(`${base}/api/refused`)).status, 404);
    assert.deepEqual(refusals, [
      'Proxy glob pattern exceeds the nesting limit',
    ]);
    assert.equal(received.length, count);
    filter = '/api/**';
    assert.equal((await fetch(`${base}/api/recovered`)).status, 200);
  } finally {
    server.closeAllConnections();
    upstream.closeAllConnections();
    await close(server);
    await close(upstream);
  }
});
