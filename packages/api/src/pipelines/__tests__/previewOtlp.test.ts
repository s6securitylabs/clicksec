import { capturedOtlpToFixtures } from '@/pipelines/previewOtlp';

const captureWithInteger = (intValue: unknown) => ({
  resourceLogs: [
    {
      scopeLogs: [
        {
          logRecords: [
            {
              body: { stringValue: 'original body' },
              attributes: [
                {
                  key: 'clicksec.preview.fixture_id',
                  value: { stringValue: 'auth-success' },
                },
                {
                  key: 'clicksec.mapping.cloudtrail-console-v1.time_unix_nano',
                  value: { intValue },
                },
              ],
            },
          ],
        },
      ],
    },
  ],
});

describe('preview OTLP source time', () => {
  it.each([
    ['9223372036854775807', '9223372036854775807'],
    ['-9223372036854775808', '-9223372036854775808'],
    ['9007199254740992', '9007199254740992'],
    ['-9007199254740992', '-9007199254740992'],
    ['9007199254740991', 9007199254740991],
    ['-9007199254740991', -9007199254740991],
    ['0', 0],
    ['42', 42],
    ['-42', -42],
  ])('decodes signed int64 %s without precision loss', (input, expected) => {
    const [fixture] = capturedOtlpToFixtures(
      captureWithInteger(input),
      new Set(['auth-success']),
    );
    expect(
      fixture.attributes?.[
        'clicksec.mapping.cloudtrail-console-v1.time_unix_nano'
      ],
    ).toBe(expected);
  });

  it.each([
    '9223372036854775808',
    '-9223372036854775809',
    '',
    ' ',
    ' 42',
    '42\n',
    '1.5',
    '1.0',
    '1e3',
    '0x10',
    'NaN',
    'Infinity',
    '--1',
    '+1',
    42,
    null,
  ])('rejects malformed or out-of-range intValue %j', input => {
    expect(() =>
      capturedOtlpToFixtures(
        captureWithInteger(input),
        new Set(['auth-success']),
      ),
    ).toThrow('invalid AnyValue');
  });

  it('preserves the reviewed auth-success source nanoseconds exactly', () => {
    expect(
      capturedOtlpToFixtures(
        captureWithInteger('1792406096000000000'),
        new Set(['auth-success']),
      ),
    ).toEqual([
      {
        id: 'auth-success',
        body: 'original body',
        attributes: {
          'clicksec.mapping.cloudtrail-console-v1.time_unix_nano':
            '1792406096000000000',
        },
      },
    ]);
  });
});
