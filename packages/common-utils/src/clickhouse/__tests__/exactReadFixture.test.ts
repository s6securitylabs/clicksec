import { requireExactReadUrl } from './exactReadFixture';

describe('the exact-read ClickHouse guard', () => {
  it('accepts a server on this machine', () => {
    expect(requireExactReadUrl('http://127.0.0.1:18123')).toBe(
      'http://127.0.0.1:18123',
    );
  });

  it('says when the address is missing', () => {
    expect(() => requireExactReadUrl('')).toThrow('is not set');
  });

  it.each([
    'not an address',
    'http://10.0.0.5:8123',
    'http://localhost.example.test:8123',
    'http://localhost@ch.example.test:8123',
    'http://user:secret@localhost:8123',
    'https://localhost:8123',
    'http://localhost:8123/?database=live',
  ])('refuses %s', url => {
    expect(() => requireExactReadUrl(url)).toThrow('on this machine');
  });
});
