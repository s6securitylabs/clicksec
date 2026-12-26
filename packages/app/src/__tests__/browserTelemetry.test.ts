import type { NextApiRequest, NextApiResponse } from 'next';
import HyperDX from '@hyperdx/browser';

import { startBrowserTelemetry } from '@/browserTelemetry';
import type { NextApiConfigResponseData } from '@/types';

jest.mock('@hyperdx/browser', () => ({
  __esModule: true,
  default: { init: jest.fn() },
}));
jest.mock('next-runtime-env', () => ({
  env: (name: string) => process.env[name],
}));

// The route lives in pages/, outside src, so no @/ path reaches it.
const handler: (req: NextApiRequest, res: NextApiResponse) => void =
  jest.requireActual('../../pages/api/config').default;

const originalEnv = process.env;
const INTERNAL = 'http://otel-collector:4318';
const PUBLIC = 'https://otel.example.test';

/** Asks the real route for its settings, then starts telemetry as _app does. */
function loadPage(env: Record<string, string>) {
  process.env = {
    NODE_ENV: 'test',
    HYPERDX_API_KEY: 'synthetic-key',
    OTEL_EXPORTER_OTLP_ENDPOINT: INTERNAL,
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${INTERNAL}/v1/traces`,
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: `${INTERNAL}/v1/metrics`,
    OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `${INTERNAL}/v1/logs`,
    ...env,
  };
  const json = jest.fn();
  handler(
    {} as NextApiRequest,
    { status: () => ({ json }) } as unknown as NextApiResponse,
  );
  const body: NextApiConfigResponseData = JSON.parse(
    JSON.stringify(json.mock.calls[0][0]),
  );
  startBrowserTelemetry(body);
  return body;
}

describe('browser telemetry', () => {
  beforeEach(() => {
    jest.mocked(HyperDX.init).mockClear();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
  });

  it.each<[string, Record<string, string>]>([
    ['nothing is set for browsers', {}],
    ['the address is empty', { NEXT_PUBLIC_OTEL_EXPORTER_OTLP_ENDPOINT: ' ' }],
    [
      'the address is not a web address',
      { NEXT_PUBLIC_OTEL_EXPORTER_OTLP_ENDPOINT: 'otel-collector:4318' },
    ],
    [
      // The SDK would send the other signals to hyperdx.io.
      'only one signal has an address',
      { NEXT_PUBLIC_OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${PUBLIC}/v1/traces` },
    ],
    [
      'the exporter is switched off',
      {
        NEXT_PUBLIC_OTEL_EXPORTER_OTLP_ENDPOINT: PUBLIC,
        HDX_EXPORTER_ENABLED: 'false',
      },
    ],
    [
      'there is no API key',
      {
        NEXT_PUBLIC_OTEL_EXPORTER_OTLP_ENDPOINT: PUBLIC,
        HYPERDX_API_KEY: '',
      },
    ],
  ])('stays off when %s', (_name, env) => {
    const body = loadPage(env);
    expect(Object.keys(body)).toEqual(['serviceName']);
    expect(JSON.stringify(body)).not.toContain('otel-collector');
    expect(HyperDX.init).not.toHaveBeenCalled();
  });

  it('uses the browser address and never the internal one', () => {
    const body = loadPage({ NEXT_PUBLIC_OTEL_EXPORTER_OTLP_ENDPOINT: PUBLIC });
    expect(body).toEqual({
      apiKey: 'synthetic-key',
      collectorUrl: PUBLIC,
      serviceName: expect.any(String),
    });
    expect(HyperDX.init).toHaveBeenCalledTimes(1);
    expect(HyperDX.init).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: 'synthetic-key',
        url: PUBLIC,
        tracesUrl: undefined,
        logsUrl: undefined,
      }),
    );
  });

  it('uses a separate browser address for one signal', () => {
    loadPage({
      NEXT_PUBLIC_OTEL_EXPORTER_OTLP_ENDPOINT: PUBLIC,
      NEXT_PUBLIC_OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `${PUBLIC}/logs`,
    });
    expect(HyperDX.init).toHaveBeenCalledWith(
      expect.objectContaining({ url: PUBLIC, logsUrl: `${PUBLIC}/logs` }),
    );
  });
});
