import { z } from 'zod';
import { z as z3 } from 'zod/v3';

// These guard .yarn/patches/zod-npm-4.6.7.patch. If one fails after a zod
// update, the patch was dropped and large bad arrays can fill memory again.
const LIMIT = 1000;
const bad = Array(5000).fill(0);

/** Counts every error, including those nested inside union errors. */
const countErrors = (error: z.ZodError): number =>
  error.issues.reduce(
    (sum, issue) =>
      sum +
      1 +
      (issue.code === 'invalid_union'
        ? issue.unionErrors.reduce((n, e) => n + countErrors(e), 0)
        : 0),
    0,
  );

async function parseBothWays(schema: z.ZodTypeAny, input: unknown) {
  const results = [schema.safeParse(input), await schema.safeParseAsync(input)];
  return results.map(({ success, error }) => ({
    success,
    errors: error ? countErrors(error) : 0,
  }));
}

describe('zod keeps a limited number of errors', () => {
  it('uses the version 3 API from the main entry', () => {
    expect(z.ZodType).toBe(z3.ZodType);
  });

  it.each<[string, z.ZodTypeAny, unknown]>([
    ['array', z.array(z.string()), bad],
    ['array over its maximum', z.array(z.string()).max(10), bad],
    ['record', z.record(z.string()), { ...bad }],
    ['set', z.set(z.string()), new Set(bad.map((_, i) => i))],
    [
      'refinement',
      z.array(z.number()).superRefine((items, ctx) => {
        for (const _ of items) ctx.addIssue({ code: 'custom', message: 'no' });
      }),
      bad,
    ],
  ])('%s', async (_name, schema, input) => {
    for (const result of await parseBothWays(schema, input))
      expect(result).toEqual({ success: false, errors: LIMIT });
  });

  const leaf = z.union([z.string(), z.boolean()]);
  it.each<[string, z.ZodTypeAny, unknown]>([
    ['array of unions of the wrong type', z.array(leaf), bad],
    [
      'array of unions that fail a check',
      z.array(z.union([z.string().min(5), z.string().min(6)])),
      bad.map(() => 'a'),
    ],
    ['union of arrays', z.union([z.array(z.string()), z.array(leaf)]), bad],
    [
      'unions inside unions',
      z.union([z.array(z.union([z.array(leaf), leaf])), z.array(leaf)]),
      Array(70).fill(Array(70).fill(0)),
    ],
  ])('%s, counting nested errors', async (_name, schema, input) => {
    for (const { success, errors } of await parseBothWays(schema, input)) {
      expect(success).toBe(false);
      expect(errors).toBeGreaterThan(0);
      expect(errors).toBeLessThanOrEqual(LIMIT);
    }
  });

  /** Uses up the limit but accepts the value, so only a later field can fail. */
  class UsesUpTheLimit extends z.ZodType<unknown> {
    _parse(input: z.ParseInput) {
      const ctx = this._getOrReturnCtx(input);
      for (let i = 0; i < LIMIT; i++)
        z.addIssueToContext(ctx, { code: 'custom', message: 'earlier' });
      return z.OK(input.data);
    }
  }
  const afterLimit = (last: z.ZodTypeAny) =>
    z.object({ first: new UsesUpTheLimit({}), last });
  const input = { first: 0, last: 1 };
  const addIssue = (_: unknown, ctx: z.RefinementCtx) =>
    ctx.addIssue({ code: 'custom', message: 'no' });

  it.each<[string, z.ZodTypeAny]>([
    ['type', z.string()],
    ['check', z.number().min(5)],
    ['refine', z.number().refine(() => false)],
    ['superRefine', z.number().superRefine(addIssue)],
    ['transform', z.number().transform(addIssue)],
    ['preprocess', z.preprocess(addIssue, z.unknown())],
    ['union of the wrong type', z.union([z.string(), z.boolean()])],
    [
      'union that fails a check',
      z.union([z.number().min(5), z.number().min(6)]),
    ],
    ['pipe', z.number().pipe(z.number().min(5))],
    [
      'array element',
      z
        .unknown()
        .transform(v => [v])
        .pipe(z.array(z.string())),
    ],
  ])('refuses a value that fails after the limit: %s', async (_name, last) => {
    const schema = afterLimit(last);
    expect(schema.safeParse(input).success).toBe(false);
    expect((await schema.safeParseAsync(input)).success).toBe(false);
  });

  it.each<[string, z.ZodTypeAny]>([
    ['refine', z.number().refine(async () => false)],
    [
      'superRefine',
      z.number().superRefine(async (value, ctx) => addIssue(value, ctx)),
    ],
    [
      'transform',
      z.number().transform(async (value, ctx) => addIssue(value, ctx)),
    ],
  ])('refuses it in an async %s too', async (_name, last) => {
    expect((await afterLimit(last).safeParseAsync(input)).success).toBe(false);
  });

  it('accepts a good last value there, so the tests above prove something', () => {
    expect(afterLimit(z.number()).safeParse(input).success).toBe(true);
  });

  it('still reports every error of an ordinary bad value', () => {
    const result = z.array(z.string()).safeParse([1, 'ok', 2]);
    expect(result.error?.issues.map(i => i.path)).toEqual([[0], [2]]);
  });
});
