import { randomBytes } from 'node:crypto';
import type http from 'node:http';
import { isIPv6 } from 'node:net';

import type { Request, Response } from 'express';

import * as config from '@/config';
import {
  BROWSER_KNOWN_MS,
  type SignInCaller,
} from '@/storage/teams/signInLimits';

const COOKIE = 'clicksec.browser';
/** Set by our web app, which replaces whatever a caller put there. */
const WEB_APP_PEER = 'x-clicksec-peer';

const plain = (address: string) =>
  address.trim().replace(/^::ffff:(?=\d+\.)/i, '');

const isThisMachine = (address: string) =>
  address === '::1' || address.startsWith('127.');

/** A home or office gets a whole /64 of IPv6 addresses, so count it as one. */
function network(address: string): string {
  if (!isIPv6(address)) return address;
  const [start, end] = address.split('%')[0].split('::');
  const first = start ? start.split(':') : [];
  const last = end ? end.split(':') : [];
  const zeros = address.includes('::')
    ? Array(Math.max(0, 8 - first.length - last.length)).fill('0')
    : [];
  return [...first, ...zeros, ...last]
    .slice(0, 4)
    .map(part => Number.parseInt(part, 16).toString(16))
    .join(':');
}

/**
 * The network address a request came from. Anybody can send X-Forwarded-For, so
 * it counts only as far as the person who runs ClickSec says that proxies of
 * theirs added to it. Our own web app tells us its caller in another header,
 * which we believe only from this machine.
 */
export function senderOf(
  req: Pick<http.IncomingMessage, 'headers' | 'socket'>,
  proxies: number = config.TRUSTED_PROXIES,
): string {
  let peer = plain(req.socket?.remoteAddress ?? '');
  const told = req.headers[WEB_APP_PEER];
  if (isThisMachine(peer) && typeof told === 'string') peer = plain(told);
  if (proxies > 0) {
    const passedOn = String(req.headers['x-forwarded-for'] ?? '')
      .split(',')
      .map(plain)
      .filter(Boolean);
    // The last entry is from the nearest proxy, and so on.
    peer = passedOn.at(-proxies) ?? peer;
  }
  return network(peer) || 'unknown';
}

function browserOf(req: Request): string | undefined {
  for (const part of req.headers.cookie?.split(';') ?? []) {
    const [name, value] = part.trim().split('=');
    if (name === COOKIE && /^[0-9a-f]{64}$/.test(value ?? '')) return value;
  }
  return undefined;
}

export const callerOf = (req: Request): SignInCaller => ({
  sender: senderOf(req),
  browser: browserOf(req),
});

/** Gives the browser its value, or keeps the one it has for longer. */
export function browserCookie(req: Request, res: Response): string {
  const browser = browserOf(req) ?? randomBytes(32).toString('hex');
  res.cookie(COOKIE, browser, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.FRONTEND_URL?.startsWith('https:') ?? false,
    maxAge: BROWSER_KNOWN_MS,
  });
  return browser;
}
