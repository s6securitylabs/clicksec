import { PipelinePreviewError } from '@/pipelines/errors';
import type { PreviewFixture } from '@/pipelines/preview';

const FIXTURE_ID_ATTRIBUTE = 'clicksec.preview.fixture_id';

type OtlpAnyValue = {
  stringValue?: string;
  boolValue?: boolean;
  intValue?: string;
  doubleValue?: number;
  arrayValue?: { values: OtlpAnyValue[] };
  kvlistValue?: { values: OtlpKeyValue[] };
};

type OtlpKeyValue = { key: string; value: OtlpAnyValue };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const toAnyValue = (value: unknown): OtlpAnyValue => {
  if (value === null) return { stringValue: 'null' };
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'boolean') return { boolValue: value };
  if (typeof value === 'number') {
    return Number.isInteger(value)
      ? { intValue: String(value) }
      : { doubleValue: value };
  }
  if (Array.isArray(value)) {
    return { arrayValue: { values: value.map(toAnyValue) } };
  }
  if (isRecord(value)) {
    return { kvlistValue: { values: toKeyValues(value) } };
  }
  throw new PipelinePreviewError(
    'invalid_request',
    'Preview fixture contains an unsupported OTLP value',
  );
};

const toKeyValues = (value: Record<string, unknown>): OtlpKeyValue[] =>
  Object.entries(value)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => ({ key, value: toAnyValue(child) }));

const fromAnyValue = (value: unknown): unknown => {
  if (!isRecord(value)) throw new Error('invalid AnyValue');
  if (typeof value.stringValue === 'string') return value.stringValue;
  if (typeof value.boolValue === 'boolean') return value.boolValue;
  if (typeof value.intValue === 'string') {
    if (
      !/^-?[0-9]+$/.test(value.intValue) ||
      value.intValue.trim() !== value.intValue
    ) {
      throw new Error('invalid AnyValue');
    }
    const integer = BigInt(value.intValue);
    if (integer < -9223372036854775808n || integer > 9223372036854775807n) {
      throw new Error('invalid AnyValue');
    }
    const parsed = Number(value.intValue);
    if (Number.isSafeInteger(parsed)) return parsed;
    // JSON cannot represent bigint. Keep large OTLP integers as exact decimals.
    return value.intValue;
  }
  if (typeof value.doubleValue === 'number') return value.doubleValue;
  if (isRecord(value.arrayValue) && Array.isArray(value.arrayValue.values)) {
    return value.arrayValue.values.map(fromAnyValue);
  }
  if (isRecord(value.kvlistValue) && Array.isArray(value.kvlistValue.values)) {
    return fromKeyValues(value.kvlistValue.values);
  }
  throw new Error('invalid AnyValue');
};

const fromKeyValues = (value: unknown[]): Record<string, unknown> =>
  Object.fromEntries(
    value.map(entry => {
      if (
        !isRecord(entry) ||
        typeof entry.key !== 'string' ||
        !('value' in entry)
      ) {
        throw new Error('invalid KeyValue');
      }
      return [entry.key, fromAnyValue(entry.value)];
    }),
  );

const fixtureResourceLog = (fixture: PreviewFixture) => ({
  resource: {
    attributes: toKeyValues(fixture.resourceAttributes ?? {}),
  },
  scopeLogs: [
    {
      scope: { name: 'clicksec.preview', version: '1' },
      logRecords: [
        {
          timeUnixNano: '1000000000',
          observedTimeUnixNano: '1000000000',
          body: toAnyValue(fixture.body),
          attributes: [
            ...toKeyValues(
              Object.fromEntries(
                Object.entries(fixture.attributes ?? {}).filter(
                  ([key]) => key !== FIXTURE_ID_ATTRIBUTE,
                ),
              ),
            ),
            {
              key: FIXTURE_ID_ATTRIBUTE,
              value: { stringValue: fixture.id },
            },
          ],
        },
      ],
    },
  ],
});

export const fixturesToOtlpJson = (fixtures: PreviewFixture[]): unknown => ({
  resourceLogs: fixtures.map(fixtureResourceLog),
});

export const capturedOtlpToFixtures = (
  input: unknown,
  expectedIds: ReadonlySet<string>,
): PreviewFixture[] => {
  if (!isRecord(input) || !Array.isArray(input.resourceLogs)) {
    throw new PipelinePreviewError(
      'capture_invalid',
      'Preview capture is malformed',
    );
  }
  const output: PreviewFixture[] = [];
  for (const resourceLog of input.resourceLogs) {
    if (!isRecord(resourceLog) || !Array.isArray(resourceLog.scopeLogs)) {
      continue;
    }
    const resource = isRecord(resourceLog.resource)
      ? resourceLog.resource
      : null;
    const resourceAttributes =
      resource != null && Array.isArray(resource.attributes)
        ? fromKeyValues(resource.attributes)
        : {};
    for (const scopeLog of resourceLog.scopeLogs) {
      if (!isRecord(scopeLog) || !Array.isArray(scopeLog.logRecords)) continue;
      for (const logRecord of scopeLog.logRecords) {
        if (!isRecord(logRecord) || !Array.isArray(logRecord.attributes)) {
          continue;
        }
        const attributes = fromKeyValues(logRecord.attributes);
        const fixtureId = Reflect.get(attributes, FIXTURE_ID_ATTRIBUTE);
        if (typeof fixtureId !== 'string' || !expectedIds.has(fixtureId)) {
          continue;
        }
        Reflect.deleteProperty(attributes, FIXTURE_ID_ATTRIBUTE);
        output.push({
          id: fixtureId,
          body: fromAnyValue(logRecord.body),
          ...(Object.keys(attributes).length === 0 ? {} : { attributes }),
          ...(Object.keys(resourceAttributes).length === 0
            ? {}
            : { resourceAttributes }),
        });
      }
    }
  }
  return output;
};
