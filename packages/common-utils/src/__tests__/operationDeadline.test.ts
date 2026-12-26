import { operationDeadlineIso } from '@/operationDeadline';

describe('operation deadlines', () => {
  afterEach(() => jest.restoreAllMocks());
  it('samples a fresh operation clock on every invocation', () => {
    jest
      .spyOn(Date, 'now')
      .mockReturnValueOnce(Date.parse('2026-10-06T12:00:00Z'))
      .mockReturnValueOnce(Date.parse('2026-10-06T12:10:00Z'));
    expect(operationDeadlineIso(3600000)).toBe('2026-10-06T13:00:00.000Z');
    expect(operationDeadlineIso(3600000)).toBe('2026-10-06T13:10:00.000Z');
  });
  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, 86400001])(
    'refuses an unbounded or invalid duration %s',
    duration => {
      expect(() => operationDeadlineIso(duration)).toThrow('duration');
    },
  );
});
