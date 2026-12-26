import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  SELECTED_SECURITY_MAPPINGS,
  SOURCE_KIND_RUNTIME_SUPPORT,
  SOURCE_RUNTIME_STATUS_LABELS,
  sourceRuntimeSupport,
} from '@/clicksec/sourceSupport';

const KINDS = [
  'otlp',
  'syslog',
  'filelog',
  'journald',
  'windowseventlog',
  'kafka',
  'webhook',
  'kubernetes',
  'hostmetrics',
];

describe('sourceRuntimeSupport', () => {
  it('covers every source kind the pipeline schema accepts', () => {
    expect(Object.keys(SOURCE_KIND_RUNTIME_SUPPORT).sort()).toEqual(
      [...KINDS].sort(),
    );
  });

  it('claims proof only with a named, executable evidence file', () => {
    for (const [kind, support] of Object.entries(SOURCE_KIND_RUNTIME_SUPPORT)) {
      if (support.status === 'proven') {
        expect({ kind, evidence: support.evidence }).toEqual({
          kind,
          evidence: expect.stringMatching(
            /^(smoke-tests\/.+\.bats|packages\/api\/src\/.+\.live\.test\.ts)$/,
          ),
        });
      }
    }
  });

  it('records the four syslog protocol/format combinations exercised by the pinned process', () => {
    const syslog = (protocol: string, format: string) =>
      sourceRuntimeSupport({ kind: 'syslog', protocol, format }).status;
    expect(syslog('tcp', 'rfc5424')).toBe('proven');
    expect(syslog('udp', 'rfc5424')).toBe('proven');
    expect(syslog('tcp', 'rfc3164')).toBe('proven');
    expect(syslog('udp', 'rfc3164')).toBe('proven');
  });

  it('never treats component presence as support', () => {
    // These load on the pinned Collector (compiledCollectorConfig.live) but
    // have not carried events through a managed pipeline.
    for (const kind of ['journald', 'kafka']) {
      expect(sourceRuntimeSupport({ kind }).status).toBe('untested');
    }
    expect(sourceRuntimeSupport({ kind: 'windowseventlog' }).status).toBe(
      'unsupported',
    );
  });

  it('records actual managed file and webhook adapter evidence with explicit limits', () => {
    expect(sourceRuntimeSupport({ kind: 'filelog' })).toMatchObject({
      status: 'proven',
      summary: expect.stringContaining('restart'),
    });
    expect(sourceRuntimeSupport({ kind: 'webhook' })).toMatchObject({
      status: 'proven',
      summary: expect.stringContaining('path'),
    });
  });

  it('fails safe for a kind it does not know', () => {
    expect(sourceRuntimeSupport({ kind: 'carrier-pigeon' })).toMatchObject({
      status: 'untested',
      evidence: null,
    });
  });

  it('agrees with the published support matrix', () => {
    const doc = readFileSync(
      resolve(
        __dirname,
        '../../../../../docs/clicksec/source-support-matrix.md',
      ),
      'utf8',
    );
    for (const [kind, support] of Object.entries(SOURCE_KIND_RUNTIME_SUPPORT)) {
      const row = doc
        .split('\n')
        .find(line => line.startsWith(`| \`${kind}\``));
      expect({ kind, status: row?.split('|')[2]?.trim() }).toEqual({
        kind,
        status: SOURCE_RUNTIME_STATUS_LABELS[support.status],
      });
    }
  });
});

it('documents every selected security mapping with its exact format and version', () => {
  const doc = readFileSync(
    resolve(__dirname, '../../../../../docs/clicksec/source-support-matrix.md'),
    'utf8',
  );
  for (const [preset, mapping] of Object.entries(SELECTED_SECURITY_MAPPINGS)) {
    expect(doc).toContain(`| \`${preset}\` |`);
    expect(doc).toContain(mapping.sourceFormat);
    expect(mapping.version).toBe(1);
  }
});
