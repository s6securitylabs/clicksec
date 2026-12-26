import assert from 'node:assert/strict';
import { createServer } from 'node:http';

// Test-owned loopback target for the real authenticated proxy. It records only
// whether a session Cookie arrived; the value is never printed or persisted.
export async function proveSessionCookieIsolation({ createConnection, proxy }) {
  let forwardedCookie;
  let forwardedSql;
  const target = createServer((req, res) => {
    forwardedCookie = req.headers.cookie;
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      forwardedSql = Buffer.concat(chunks).toString();
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Set-Cookie': 'connect.sid=fixture-target-cookie; Path=/; HttpOnly',
      });
      res.end('1\n');
    });
  });
  try {
    await new Promise((resolve, reject) => {
      target.once('error', reject);
      target.listen(0, '127.0.0.1', resolve);
    });
    const address = target.address();
    assert.ok(address && typeof address !== 'string');
    const connectionId = await createConnection(
      'Session-cookie capture fixture',
      'restricted',
      '',
      `http://127.0.0.1:${address.port}`,
    );
    const result = await proxy(connectionId, 'SELECT 1');
    assert.equal(result.status, 200, result.body);
    assert.equal(forwardedSql, 'SELECT 1');
    assert.equal(
      forwardedCookie === undefined,
      true,
      'API session Cookie leaked to Connection host',
    );
    assert.equal(
      result.setCookies.some(cookie =>
        cookie.includes('fixture-target-cookie'),
      ),
      false,
      'Connection host Set-Cookie reached the API client',
    );
    console.log(
      'authenticated proxy: SQL forwarded, request Cookie and response Set-Cookie withheld',
    );
  } finally {
    target.closeAllConnections();
    await new Promise((resolve, reject) => {
      target.close(error => (error ? reject(error) : resolve()));
    });
  }
}
