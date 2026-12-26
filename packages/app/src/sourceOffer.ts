import { env } from 'next-runtime-env';

export type SourceOffer = {
  href?: string;
  version?: string;
  /** The guides that belong to this version. Only GitHub shows them as pages. */
  docs?: { overview: string; setup: string };
};

/**
 * Where the source of the running version is. The AGPL asks for this offer to
 * everybody who uses ClickSec over a network. The image names the address and
 * the commit; who runs a changed version sets its own address.
 */
export function getSourceOffer(
  address = env('NEXT_PUBLIC_CLICKSEC_SOURCE_URL'),
  revision = env('NEXT_PUBLIC_CLICKSEC_REVISION'),
): SourceOffer {
  const commit = /^[0-9a-f]{40}$/.test(revision ?? '') ? revision : undefined;
  const version = commit?.slice(0, 12);
  let url: URL;
  try {
    url = new URL(address ?? '');
  } catch {
    return { version };
  }
  // A browser cannot open an ssh address, and a password must not be shown.
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
    return { version };
  }
  const base = url.href.replace(/\/$/, '').replace(/\.git$/, '');
  if (url.hostname !== 'github.com') return { version, href: base };
  const pages = `${base}/blob/${commit ?? 'HEAD'}`;
  return {
    version,
    href: commit ? `${base}/tree/${commit}` : base,
    docs: {
      overview: `${pages}/README.md`,
      setup: `${pages}/docs/getting-started.md`,
    },
  };
}
