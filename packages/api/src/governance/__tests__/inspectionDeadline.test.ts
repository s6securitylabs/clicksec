import { withinInspectionDeadline } from '@/governance/inspectionDeadline';

afterEach(() => jest.useRealTimers());

it('refuses an expired deadline before starting another observation', async () => {
  const observe = jest.fn(async () => 1);
  await expect(
    withinInspectionDeadline(Date.now() - 1, observe),
  ).rejects.toThrow(/deadline/);
  expect(observe).not.toHaveBeenCalled();
});

it('bounds a pending observation and clears its timer', async () => {
  jest.useFakeTimers();
  const pending = withinInspectionDeadline(
    Date.now() + 100,
    () => new Promise(() => {}),
  );
  const assertion = expect(pending).rejects.toThrow(/deadline/);
  await jest.advanceTimersByTimeAsync(100);
  await assertion;
  expect(jest.getTimerCount()).toBe(0);
});

it('refuses an observation that completes after the wall-clock deadline', async () => {
  jest.useFakeTimers();
  const deadline = Date.now() + 100;
  await expect(
    withinInspectionDeadline(deadline, async () => {
      jest.setSystemTime(deadline);
      return 'late';
    }),
  ).rejects.toThrow(/deadline/);
  expect(jest.getTimerCount()).toBe(0);
});

it('returns a timely observation without leaving a timer', async () => {
  jest.useFakeTimers();
  await expect(
    withinInspectionDeadline(Date.now() + 100, async () => 'owned'),
  ).resolves.toBe('owned');
  expect(jest.getTimerCount()).toBe(0);
});
