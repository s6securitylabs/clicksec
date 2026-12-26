import { shortenGroupName } from '@/tasks/checkAlerts/alertGroups';

const stored = (text: string) => Buffer.from(text, 'utf8').toString('utf8');

describe('shortenGroupName', () => {
  it('leaves a name of up to 512 characters as it is', () => {
    const name = 'a'.repeat(512);
    expect(shortenGroupName(name)).toBe(name);
  });

  it('gives long names that differ only at the end different short names', () => {
    const [one, two] = ['1', '2'].map(end =>
      shortenGroupName('a'.repeat(5000) + end),
    );
    expect(one).not.toBe(two);
    expect(one.length).toBeLessThan(540);
  });

  it.each([510, 511, 512])(
    'keeps the name the same after it was stored, with an emoji at position %i',
    position => {
      const name = shortenGroupName(
        `${'a'.repeat(position)}🔥${'b'.repeat(100)}`,
      );
      expect(stored(name)).toBe(name);
    },
  );
});
