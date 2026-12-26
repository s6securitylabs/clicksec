import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

type LogLine = {
  msg: string;
  webhookId?: string;
  service?: string;
  resultCode?: string;
};
type Proof = {
  thrown: { id: string; error: string | null }[];
  replies: Record<string, { status: number; text: string }>;
  spans: { name: string; attributes: Record<string, unknown> }[];
  control: unknown[];
};

// See testSupport/webhookSecrecyProof.ts for what is sent.
describe('webhook secrets, with the real logger, HTTP libraries and tracing', () => {
  let log: string;
  let errorOutput: string;
  let lines: LogLine[];
  let proof: Proof;

  beforeAll(async () => {
    const { stdout, stderr } = await promisify(execFile)(
      process.execPath,
      [
        '-r',
        'ts-node/register/transpile-only',
        '-r',
        'tsconfig-paths/register',
        'src/testSupport/webhookSecrecyProof.ts',
      ],
      {
        cwd: resolve(__dirname, '../../..'),
        env: {
          PATH: process.env.PATH,
          // The live logger writes JSON and logs every request.
          NODE_ENV: 'production',
          HYPERDX_LOG_LEVEL: 'debug',
          OTEL_SEMCONV_STABILITY_OPT_IN: 'http/dup',
          EXPRESS_SESSION_SECRET: 'synthetic',
          FRONTEND_URL: 'http://127.0.0.1',
          // The pretend receiver is on this machine.
          WEBHOOK_HOSTNAME_ALLOWLIST: 'hooks.slack.com',
          // Nothing here connects to a database.
          MONGO_URI: 'mongodb://127.0.0.1:9/none',
          CLICKHOUSE_HOST: 'http://127.0.0.1:9',
        },
        timeout: 60_000,
        maxBuffer: 32 * 1024 * 1024,
      },
    );
    const output = stdout.split('\n');
    const marker = 'PROOF ';
    proof = JSON.parse(
      output.find(line => line.startsWith(marker))!.slice(marker.length),
    );
    log = output.filter(line => !line.startsWith(marker)).join('\n');
    errorOutput = stderr;
    lines = output
      .filter(line => line.startsWith('{'))
      .map(line => JSON.parse(line));
  }, 70_000);

  it('never reach the log', () => {
    expect(log).not.toContain('SYNTHETICSECRET');
    expect(errorOutput).not.toContain('SYNTHETICSECRET');
  });

  it('never reach the errors passed on to the alert', () => {
    expect(proof.thrown).toHaveLength(45);
    for (const { id, error } of proof.thrown) {
      expect({ id, failed: error != null }).toEqual({ id, failed: true });
      expect(error).not.toContain('SYNTHETICSECRET');
    }
  });

  it('never reach a trace, though tracing records other requests in full', () => {
    const control = JSON.stringify(proof.control);
    for (const name of ['http', 'fetch', 'body'])
      expect(control).toContain(`CONTROL-${name}`);

    expect(JSON.stringify(proof.spans)).not.toContain('SYNTHETICSECRET');
    expect(
      proof.spans
        .map(span => span.attributes['http.request.body'])
        .filter(body => body != null),
    ).toEqual(Array(4).fill('[REDACTED]'));
  });

  it('never reach an error reply', () => {
    expect(proof.replies.malformed).toEqual({
      status: 400,
      text: '{"message":"Invalid JSON payload"}',
    });
    expect(JSON.stringify(proof.replies)).not.toContain('SYNTHETICSECRET');
  });

  it.each(
    ['slack', 'generic', 'incidentio'].flatMap(service =>
      [
        ['refused-address', 'ADDRESS_REFUSED'],
        ['refused-name', 'ADDRESS_REFUSED'],
        ['refused-connection', 'ECONNREFUSED'],
        ['timeout', 'TIMEOUT'],
        ['404', 'HTTP_404'],
        ['500', 'HTTP_500'],
        ['302', 'HTTP_302'],
      ].map(([failure, code]) => [service, failure, code]),
    ),
  )(
    'leave a log line that says which %s webhook failed and why (%s)',
    (service, failure, resultCode) => {
      for (const attempts of ['once', 'retried']) {
        const webhookId = `${service}-${failure}-${attempts}`;
        const found = lines.filter(
          line => line.webhookId === webhookId && line.resultCode,
        );
        expect(found).toEqual([
          expect.objectContaining({ webhookId, service, resultCode }),
        ]);
      }
    },
  );

  it.each([
    ['login-in-address', 'REQUEST_INVALID'],
    ['bad-header', 'REQUEST_INVALID'],
    ['bad-template', 'BODY_TEMPLATE_INVALID'],
  ])('explain a request that could not be built (%s)', (failure, code) => {
    expect(lines).toContainEqual(
      expect.objectContaining({
        webhookId: `generic-${failure}-once`,
        resultCode: code,
      }),
    );
  });
});
