import { containsMask, isMaskOf, maskUrl } from '@/utils/webhookMask';

describe('webhook address masks', () => {
  it.each([
    ['https://hooks.slack.com/services/T/B/X', 'https://hooks.slack.com/****'],
    [
      'https://user:pass@example.com:8443/a?token=b#c',
      'https://example.com:8443/****',
    ],
    ['not a url', '****'],
    ['mailto:someone@example.com', '****'],
  ])('hides everything but the origin of %s', (url, masked) => {
    expect(maskUrl(url)).toBe(masked);
  });

  it('matches only the mask of the stored address', () => {
    const stored = 'https://hooks.slack.com/services/T/B/X';
    expect(isMaskOf('https://hooks.slack.com/****', stored)).toBe(true);
    expect(isMaskOf('https://api.slack.com/****', stored)).toBe(false);
    expect(isMaskOf(stored, stored)).toBe(false);
    expect(isMaskOf('https://hooks.slack.com/****', undefined)).toBe(false);
  });

  it.each([
    ['https://hooks.slack.com/****', true],
    ['https://hooks.slack.com/****/edited', true],
    ['https://hooks.slack.com/****?token=x', true],
    ['https://hooks.slack.com/%2A%2a**', true],
    ['https://example.com/glob/**/x', false],
  ])('recognises a mask in %s: %s', (url, expected) => {
    expect(containsMask(url)).toBe(expected);
  });
});
