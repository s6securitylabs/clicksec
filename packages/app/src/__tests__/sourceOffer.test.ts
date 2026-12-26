import { getSourceOffer } from '@/sourceOffer';

const commit = '0123456789abcdef0123456789abcdef01234567';

describe('getSourceOffer', () => {
  it('leads to the exact commit on GitHub', () => {
    expect(
      getSourceOffer('https://github.com/example/clicksec.git', commit),
    ).toEqual({
      href: `https://github.com/example/clicksec/tree/${commit}`,
      version: '0123456789ab',
      docs: {
        overview: `https://github.com/example/clicksec/blob/${commit}/README.md`,
        setup: `https://github.com/example/clicksec/blob/${commit}/docs/getting-started.md`,
      },
    });
  });

  it('shows another address as it is', () => {
    expect(getSourceOffer('https://source.example.test/code/', commit)).toEqual(
      { href: 'https://source.example.test/code', version: '0123456789ab' },
    );
  });

  it('gives no commit when the build did not name one', () => {
    expect(
      getSourceOffer('https://github.com/example/clicksec', 'uncommitted'),
    ).toEqual({
      href: 'https://github.com/example/clicksec',
      version: undefined,
      docs: {
        overview: 'https://github.com/example/clicksec/blob/HEAD/README.md',
        setup:
          'https://github.com/example/clicksec/blob/HEAD/docs/getting-started.md',
      },
    });
  });

  it.each([
    '',
    'not an address',
    'ssh://git@source.example.test/code.git',
    'javascript:alert(1)',
    'https://name:word@source.example.test/code',
  ])('makes no link from %p', address => {
    expect(getSourceOffer(address, commit).href).toBeUndefined();
  });
});
