import { nativeProductDocker } from '@/lake/testSupport/nativeProductDocker';

const owner = 'clicksec-native-product-owned';
const name = `${owner}-reader`;
const kinds: Array<'container' | 'network' | 'volume'> = [
  'container',
  'network',
  'volume',
];
describe('unknown product fixture Docker acknowledgements', () => {
  it.each(kinds)(
    'removes only the reserved labelled %s after an unknown create outcome',
    async kind => {
      const run = jest.fn(async (args: string[]) => {
        if (args[0] === 'run' || args[1] === 'create')
          throw new Error('lost acknowledgement');
        if (args.includes('inspect'))
          return JSON.stringify([
            { Config: { Labels: { 'clicksec.runtime.owner': owner } } },
          ]);
        return '';
      });
      const resources = nativeProductDocker(owner, run);
      await expect(resources.create(kind, name, [])).rejects.toThrow(
        'creation unavailable',
      );
      expect(run).toHaveBeenLastCalledWith(
        kind === 'container' ? ['rm', '-f', name] : [kind, 'rm', name],
      );
      await resources.close();
    },
  );
  it('refuses a substituted label without destructive cleanup', async () => {
    const run = jest.fn(async (args: string[]) => {
      if (args[0] === 'run') throw new Error('lost acknowledgement');
      return JSON.stringify([
        { Config: { Labels: { 'clicksec.runtime.owner': 'foreign' } } },
      ]);
    });
    await expect(
      nativeProductDocker(owner, run).create('container', name, []),
    ).rejects.toThrow('label conflicts');
    expect(run.mock.calls.some(([args]) => args[0] === 'rm')).toBe(false);
  });
  it('does not infer absence from an unavailable inspector', async () => {
    const run = jest.fn(async (args: string[]) => {
      if (args[0] === 'ps') return name;
      throw new Error('unavailable');
    });
    await expect(
      nativeProductDocker(owner, run).create('container', name, []),
    ).rejects.toThrow('inspection unavailable');
    expect(run.mock.calls.some(([args]) => args[0] === 'rm')).toBe(false);
  });
});
