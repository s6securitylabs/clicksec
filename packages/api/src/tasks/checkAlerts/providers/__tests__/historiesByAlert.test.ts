import { historiesByAlert } from '@/tasks/checkAlerts/providers/default';

jest.mock('@/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const a = 'a'.repeat(24);
const b = 'b'.repeat(24);

it('gives each alert only its own history keys, unchanged', () => {
  const all = new Map([
    [a, 'a-ungrouped'],
    [`${a}||ServiceName:api`, 'a-api'],
    [`${b}||ServiceName:web`, 'b-web'],
  ]);
  const split = historiesByAlert(all);
  expect([...split.get(a)!.entries()]).toEqual([
    [a, 'a-ungrouped'],
    [`${a}||ServiceName:api`, 'a-api'],
  ]);
  expect([...split.get(b)!.entries()]).toEqual([
    [`${b}||ServiceName:web`, 'b-web'],
  ]);
});

it('keeps a group whose own name contains the delimiter with its alert', () => {
  const key = `${a}||path:/x||y`;
  const split = historiesByAlert(new Map([[key, 'odd']]));
  expect(split.get(a)?.get(key)).toBe('odd');
  expect(split.size).toBe(1);
});

it('returns nothing for an alert with no history', () => {
  expect(historiesByAlert(new Map()).get(a)).toBeUndefined();
});
