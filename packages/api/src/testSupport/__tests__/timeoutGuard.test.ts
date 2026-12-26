// Times tests out on purpose to show that they cannot reach the next test.
// `it.failing` passes only when its test fails, and here it fails by timeout.
const guard = Reflect.get(
  globalThis,
  Symbol.for('clicksec.jestTimeoutGuard'),
) as { stop: () => Promise<never> } | undefined;
const never = () => new Promise<never>(() => {});
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const NAME = 'CLICKSEC_TIMEOUT_GUARD_CHECK';

jest.retryTimes(0);

afterAll(() => {
  delete process.env[NAME];
});

describe('a slow test that puts process.env back late', () => {
  let restored = false;

  it.failing(
    'times out before its own clean-up',
    async () => {
      const prior = { ...process.env };
      process.env[NAME] = 'from the timed-out test';
      try {
        await pause(600);
      } finally {
        process.env = prior;
        restored = true;
      }
    },
    100,
  );

  it('has finished its clean-up before the next test starts', async () => {
    expect(restored).toBe(true);
    expect(process.env[NAME]).toBeUndefined();
    process.env[NAME] = 'from the next test';
    await pause(800);
    expect(process.env[NAME]).toBe('from the next test');
  });
});

describe('a test that hangs while it loads isolated modules', () => {
  it.failing(
    'times out and never finishes',
    // Once the limit has passed, stop() hangs like the real thing but without
    // the 30-second wait for the body to finish.
    () => jest.isolateModulesAsync(() => pause(300).then(guard?.stop ?? never)),
    100,
  );

  it('does not stop the next test from isolating modules', async () => {
    const load = jest.fn();
    await jest.isolateModulesAsync(async () => load());
    expect(load).toHaveBeenCalledTimes(1);
  });
});
