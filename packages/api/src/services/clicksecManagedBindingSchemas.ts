import { z } from 'zod';

export const managedObjectId = z.string().regex(/^[a-f0-9]{24}$/);
export const managedIdentifier = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);
export const managedHost = z.string().refine(value => {
  try {
    const parsed = new URL(value);
    return (
      ['http:', 'https:'].includes(parsed.protocol) &&
      parsed.origin === value &&
      parsed.username === '' &&
      parsed.password === ''
    );
  } catch {
    return false;
  }
});
export const managedEndpoint = z.string().refine(value => {
  try {
    const parsed = new URL(value);
    const reserved = new Set(['database', 'password', 'username']);
    return (
      parsed.protocol === 'tcp:' &&
      parsed.hostname.length > 0 &&
      parsed.port.length > 0 &&
      parsed.username === '' &&
      parsed.password === '' &&
      (parsed.pathname === '' || parsed.pathname === '/') &&
      parsed.hash === '' &&
      [...parsed.searchParams.keys()].every(
        key => !reserved.has(key.toLowerCase()),
      )
    );
  } catch {
    return false;
  }
});
