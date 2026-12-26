import { createSenderStatus } from '@/utils/senderStatus';

describe('sender status for /health', () => {
  let now = 0;
  beforeEach(() => {
    now = 1000;
    jest.spyOn(performance, 'now').mockImplementation(() => now);
  });
  afterEach(() => jest.restoreAllMocks());

  it('asks the database once for many calls, and again after ten seconds', async () => {
    const ask = jest.fn().mockResolvedValue(true);
    const status = createSenderStatus(ask);
    const answers = await Promise.all(Array.from({ length: 200 }, status));
    expect(new Set(answers)).toEqual(new Set(['running']));
    now += 9_999;
    expect(await status()).toBe('running');
    expect(ask).toHaveBeenCalledTimes(1);
    now += 1;
    ask.mockResolvedValue(false);
    expect(await status()).toBe('stopped');
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('is unknown when the database cannot be asked', async () => {
    const noConnection = createSenderStatus(async () => null);
    expect(await noConnection()).toBe('unknown');
    const ask = jest.fn().mockRejectedValue(new Error('Synthetic outage'));
    const failing = createSenderStatus(ask);
    expect(await failing()).toBe('unknown');
    // A failure is kept as well, so an outage does not bring more questions.
    expect(await failing()).toBe('unknown');
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('waits one second in all for a slow database, with one question open', async () => {
    let answer: (running: boolean) => void = () => {};
    const ask = jest.fn(
      () => new Promise<boolean>(resolve => (answer = resolve)),
    );
    const status = createSenderStatus(ask);
    expect(await Promise.all([status(), status()])).toEqual([
      'unknown',
      'unknown',
    ]);
    now += 60_000;
    // The question is still open: this call does not wait for it again.
    const waited = new Promise(resolve => setImmediate(resolve, 'waited'));
    expect(await Promise.race([status(), waited])).toBe('unknown');
    answer(true);
    await new Promise(resolve => setImmediate(resolve));
    expect(await status()).toBe('running');
    expect(ask).toHaveBeenCalledTimes(1);
  });
});
