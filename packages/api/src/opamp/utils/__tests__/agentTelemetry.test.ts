import type { AgentAttribute } from '@/opamp/models/agent';
import {
  decodeAgentCapabilities,
  getAgentAttribute,
  remoteConfigStatusName,
  sanitizeAgentLabels,
  sanitizeAvailableComponents,
  toSafeNumber,
  truncateAttr,
} from '@/opamp/utils/agentTelemetry';

describe('agentTelemetry', () => {
  describe('toSafeNumber', () => {
    it('passes through finite numbers', () => {
      expect(toSafeNumber(0)).toBe(0);
      expect(toSafeNumber(42)).toBe(42);
    });

    it('coerces long.js-style objects via toNumber()', () => {
      expect(toSafeNumber({ toNumber: () => 6 })).toBe(6);
    });

    it('returns undefined for absent or non-finite values', () => {
      expect(toSafeNumber(undefined)).toBeUndefined();
      expect(toSafeNumber(null)).toBeUndefined();
      expect(toSafeNumber(NaN)).toBeUndefined();
      expect(toSafeNumber({ toNumber: () => NaN })).toBeUndefined();
      expect(toSafeNumber('7')).toBeUndefined();
    });
  });

  describe('decodeAgentCapabilities', () => {
    it('decodes a single bit', () => {
      expect(decodeAgentCapabilities(0x00000001)).toEqual(['ReportsStatus']);
    });

    it('decodes multiple bits in enum order', () => {
      // ReportsStatus | AcceptsRemoteConfig | ReportsHealth
      expect(
        decodeAgentCapabilities(0x00000001 | 0x00000002 | 0x00000800),
      ).toEqual(['ReportsStatus', 'AcceptsRemoteConfig', 'ReportsHealth']);
    });

    it('ignores unknown/future bits', () => {
      expect(decodeAgentCapabilities(0x00000002 | 0x80000000)).toEqual([
        'AcceptsRemoteConfig',
      ]);
    });

    it('accepts a Long-style bitmask', () => {
      expect(decodeAgentCapabilities({ toNumber: () => 0x00000004 })).toEqual([
        'ReportsEffectiveConfig',
      ]);
    });

    it('returns an empty list for zero or undefined', () => {
      expect(decodeAgentCapabilities(0)).toEqual([]);
      expect(decodeAgentCapabilities(undefined)).toEqual([]);
    });
  });

  describe('getAgentAttribute', () => {
    const attrs: AgentAttribute[] = [
      { key: 'service.name', value: { stringValue: 'otelcol' } },
      { key: 'service.version', value: { stringValue: '0.154.0' } },
      { key: 'process.pid', value: { intValue: 0 } },
      { key: 'enabled', value: { boolValue: false } },
    ];

    it('extracts a string value', () => {
      expect(getAgentAttribute(attrs, 'service.version')).toBe('0.154.0');
    });

    it('preserves falsy scalar values (0, false)', () => {
      expect(getAgentAttribute(attrs, 'process.pid')).toBe(0);
      expect(getAgentAttribute(attrs, 'enabled')).toBe(false);
    });

    it('returns undefined for a missing key or missing list', () => {
      expect(getAgentAttribute(attrs, 'host.arch')).toBeUndefined();
      expect(getAgentAttribute(undefined, 'service.name')).toBeUndefined();
    });
  });

  describe('remoteConfigStatusName', () => {
    it('maps known numeric enum values to names', () => {
      expect(remoteConfigStatusName(0)).toBe('UNSET');
      expect(remoteConfigStatusName(1)).toBe('APPLIED');
      expect(remoteConfigStatusName(2)).toBe('APPLYING');
      expect(remoteConfigStatusName(3)).toBe('FAILED');
    });

    it('buckets unknown/out-of-range values to "unknown" (bounded label)', () => {
      expect(remoteConfigStatusName(99)).toBe('unknown');
      expect(remoteConfigStatusName('APPLIED_MALICIOUS_LABEL')).toBe('unknown');
      expect(remoteConfigStatusName({})).toBe('unknown');
    });

    it('accepts an already-mapped name string', () => {
      expect(remoteConfigStatusName('FAILED')).toBe('FAILED');
    });

    it('returns undefined when no status was reported', () => {
      expect(remoteConfigStatusName(undefined)).toBeUndefined();
      expect(remoteConfigStatusName(null)).toBeUndefined();
    });
  });

  describe('truncateAttr', () => {
    it('leaves short strings unchanged', () => {
      expect(truncateAttr('otelcol 0.154.0')).toBe('otelcol 0.154.0');
    });

    it('caps long strings and marks truncation', () => {
      const out = truncateAttr('x'.repeat(1000), 512);
      expect(out).toHaveLength(512);
      expect(out.endsWith('…')).toBe(true);
    });

    it('honors zero and one-character bounds including the ellipsis', () => {
      expect(truncateAttr('hostile', 0)).toBe('');
      expect(truncateAttr('hostile', 1)).toBe('…');
    });
  });

  describe('sanitizeAvailableComponents', () => {
    const report = (receiverNames: string[]) => ({
      hash: Buffer.from('ab'.repeat(32), 'hex'),
      components: {
        receivers: {
          subComponentMap: Object.fromEntries(
            receiverNames.map(name => [name, {}]),
          ),
        },
        processors: { subComponentMap: { batch: {} } },
        exporters: { subComponentMap: { clickhouse: {} } },
        extensions: { subComponentMap: { health_check: {} } },
        connectors: { subComponentMap: { forward: {} } },
      },
    });

    it('sanitizes the HS-A five-map traversal deterministically', () => {
      const reportedAt = new Date('2026-08-15T12:00:00.000Z');
      expect(
        sanitizeAvailableComponents(report(['syslog', 'otlp']), reportedAt),
      ).toEqual({
        status: 'ok',
        inventory: {
          receivers: ['otlp', 'syslog'],
          processors: ['batch'],
          exporters: ['clickhouse'],
          extensions: ['health_check'],
          connectors: ['forward'],
          hash: 'ab'.repeat(32),
          reportedAt,
        },
      });
    });

    it.each([
      {
        receiverNames: Array.from(
          { length: 257 },
          (_, index) => `receiver_${index}`,
        ),
      },
      { receiverNames: ['x'.repeat(129)] },
      { receiverNames: ['syslog\nreceiver'] },
    ])('refuses the entire invalid or over-cap report', ({ receiverNames }) => {
      expect(sanitizeAvailableComponents(report(receiverNames))).toEqual({
        status: 'oversized_report',
        hash: 'ab'.repeat(32),
      });
    });
  });

  describe('sanitizeAgentLabels', () => {
    it('keeps bounded string labels and drops protobuf default/non-string values', () => {
      const nonStringValue = Object.create({ stringValue: '' }) as {
        stringValue?: string;
        intValue?: number;
      };
      nonStringValue.intValue = 42;
      const attributes: AgentAttribute[] = [
        {
          key: 'clicksec.label.non-string',
          value: nonStringValue,
        },
        ...Array.from({ length: 33 }, (_, index) => ({
          key: `clicksec.label.key-${index}`,
          value: { stringValue: 'x'.repeat(600) },
        })),
        { key: 'service.name', value: { stringValue: 'ignored' } },
      ];

      const labels = sanitizeAgentLabels(attributes);
      expect(Object.keys(labels)).toHaveLength(32);
      expect(labels['key-0']).toHaveLength(512);
      expect(labels).not.toHaveProperty('non-string');
      expect(labels).not.toHaveProperty('service.name');
    });
  });
});
