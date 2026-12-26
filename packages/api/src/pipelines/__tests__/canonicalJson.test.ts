import {
  canonicalizePipelineJson,
  CanonicalJsonError,
} from '@/pipelines/canonicalJson';

const valid = Buffer.from(
  '{"z":1,"a":{"enabled":true,"names":["café",null]}}',
  'utf8',
);

const canonicalizeForTest = async () => {
  const sort = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sort);
    if (value != null && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, child]) => [key, sort(child)]),
      );
    }
    return value;
  };
  return (value: unknown) => JSON.stringify(sort(value));
};

describe('strict canonical JSON boundary', () => {
  it('canonicalizes raw UTF-8 deterministically after preflight', async () => {
    await expect(
      canonicalizePipelineJson(valid, canonicalizeForTest),
    ).resolves.toEqual(
      Buffer.from('{"a":{"enabled":true,"names":["café",null]},"z":1}', 'utf8'),
    );
  });

  it.each([
    ['invalid UTF-8', Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0xff, 0x7d])],
    ['duplicate names', Buffer.from('{"a":1,"\\u0061":2}')],
    ['non-finite number', Buffer.from('{"a":1e999}')],
    ['lone surrogate', Buffer.from('{"a":"\\ud800"}')],
    ['malformed JSON', Buffer.from('{"a":}')],
  ])('rejects %s before loading the canonicalizer', async (_, raw) => {
    let loaded = false;
    await expect(
      canonicalizePipelineJson(raw, async () => {
        loaded = true;
        throw new Error('canonicalizer must not load');
      }),
    ).rejects.toBeInstanceOf(CanonicalJsonError);
    expect(loaded).toBe(false);
  });

  it('rejects the byte limit before parsing', async () => {
    const oversized = Buffer.alloc(64 * 1024 + 1, 0x20);
    await expect(canonicalizePipelineJson(oversized)).rejects.toMatchObject({
      code: 'size_limit',
    });
  });

  it('rejects excessive nesting without a stack overflow', async () => {
    const tooDeep = Buffer.from(`${'['.repeat(33)}0${']'.repeat(33)}`);
    await expect(canonicalizePipelineJson(tooDeep)).rejects.toMatchObject({
      code: 'depth_limit',
    });
  });
});
