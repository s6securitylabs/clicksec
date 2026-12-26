// API replies show that a webhook secret is set without showing the secret:
//   address                →  <origin>/****   (the path and query hold tokens)
//   header or query value  →  ****            (names are kept)
// A client may send these back unchanged, and we then keep the stored values.
// This relies on "****" never being part of a real address or secret.
export const REDACTED_VALUE = '****';

export const maskUrl = (url: string): string => {
  try {
    const { origin } = new URL(url);
    // Only http(s) and a few other schemes have an origin.
    return origin === 'null' ? REDACTED_VALUE : `${origin}/${REDACTED_VALUE}`;
  } catch {
    return REDACTED_VALUE;
  }
};

export const redactMapValues = (
  map?: Record<string, string>,
): Record<string, string> | undefined =>
  map && Object.fromEntries(Object.keys(map).map(key => [key, REDACTED_VALUE]));

/** True when `url` is the hidden form of this particular stored address. */
export const isMaskOf = (url: string, storedUrl?: string | null): boolean =>
  !!storedUrl && url === maskUrl(storedUrl);

/** True for anything that contains a mask, including an edited one. */
export const containsMask = (url: string): boolean =>
  url.replace(/%2a/gi, '*').includes(REDACTED_VALUE);
