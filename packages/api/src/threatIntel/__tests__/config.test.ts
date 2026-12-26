import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseThreatIntelConfig } from '@/threatIntel/config';

it('parses safe defaults', () => {
  expect(parseThreatIntelConfig({})).toEqual({
    url: '',
    apiKey: '',
    edlToken: '',
    verifyTls: true,
    caFile: undefined,
    window: '30d',
    interval: '1h',
    intervalMs: 3600000,
    maxIndicators: 100000,
    pageSize: 1000,
    retentionDays: 30,
    source: 'misp',
    allowlist: [],
    snapshotEvents: [],
    requestTimeoutMs: 30000,
  });
});
it('loads key/token files and operator overrides without leaking file errors', () => {
  const directory = mkdtempSync(join(tmpdir(), 'threat-intel-'));
  const path = join(directory, 'key');
  try {
    writeFileSync(path, 'synthetic-file-key\n', { mode: 0o600 });
    expect(
      parseThreatIntelConfig({
        THREAT_INTEL_MISP_API_KEY_FILE: path,
        THREAT_INTEL_EDL_TOKEN_FILE: path,
        THREAT_INTEL_MISP_URL: 'https://misp.example/',
        THREAT_INTEL_MISP_VERIFY_TLS: 'false',
        THREAT_INTEL_INGEST_INTERVAL: '15m',
        THREAT_INTEL_PAGE_SIZE: '12',
        THREAT_INTEL_MAX_INDICATORS: '20',
        THREAT_INTEL_RETENTION_DAYS: '7',
        THREAT_INTEL_SOURCE_NAME: 'feed',
        THREAT_INTEL_MISP_WINDOW: '7d',
        THREAT_INTEL_MISP_CA_FILE: '/operator/ca.pem',
        THREAT_INTEL_REQUEST_TIMEOUT_MS: '5000',
        THREAT_INTEL_ALLOWLIST: '8.8.8.8, 2606:4700::/32, Example.test',
      }),
    ).toMatchObject({
      apiKey: 'synthetic-file-key',
      edlToken: 'synthetic-file-key',
      url: 'https://misp.example',
      verifyTls: false,
      intervalMs: 900000,
      pageSize: 12,
      maxIndicators: 20,
      retentionDays: 7,
      source: 'feed',
      window: '7d',
      caFile: '/operator/ca.pem',
      requestTimeoutMs: 5000,
      allowlist: ['8.8.8.8', '2606:4700::/32', 'Example.test'],
    });
    expect(() =>
      parseThreatIntelConfig({
        THREAT_INTEL_MISP_API_KEY_FILE: join(
          directory,
          'synthetic-file-secret',
        ),
      }),
    ).toThrow(/^Threat intelligence configuration/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
it.each([
  { THREAT_INTEL_PAGE_SIZE: '0' },
  { THREAT_INTEL_MAX_INDICATORS: 'x' },
  { THREAT_INTEL_RETENTION_DAYS: '-1' },
  { THREAT_INTEL_MISP_VERIFY_TLS: 'no' },
  { THREAT_INTEL_INGEST_INTERVAL: 'no' },
  { THREAT_INTEL_ALLOWLIST: '8.8.8.8/100' },
  { THREAT_INTEL_REQUEST_TIMEOUT_MS: '0' },
  { THREAT_INTEL_MISP_URL: 'https://user:synthetic-key@example.test' },
  { THREAT_INTEL_MISP_API_KEY: 'synthetic-key\ninjected' },
  {
    THREAT_INTEL_MISP_API_KEY: 'synthetic-key',
    THREAT_INTEL_MISP_API_KEY_FILE: 'synthetic-key',
  },
])(
  'refuses bad config without attaching input, secrets or causes (%j)',
  settings => {
    let error: unknown;
    try {
      parseThreatIntelConfig(settings);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toContain('synthetic-key');
    expect((error as Error).cause).toBeUndefined();
  },
);

it('reads snapshot feeds as unique MISP event IDs and refuses anything else', () => {
  expect(
    parseThreatIntelConfig({ THREAT_INTEL_SNAPSHOT_EVENTS: ' 12, 7,12, ' })
      .snapshotEvents,
  ).toEqual(['12', '7']);
  for (const value of ['blocklist.de', '0', '-1', '1.5', '12 7'])
    expect(() =>
      parseThreatIntelConfig({ THREAT_INTEL_SNAPSHOT_EVENTS: value }),
    ).toThrow('Threat intelligence configuration is invalid');
});
