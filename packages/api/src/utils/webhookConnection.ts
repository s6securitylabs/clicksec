import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';

import { Agent, Dispatcher1Wrapper } from '@/utils/loadUndici';
import {
  isAllowlistedWebhookHostname,
  isPrivateIp,
  normalizeWebhookHostname,
  privateAddressError,
} from '@/utils/validators';

/**
 * Look up the name of a webhook for a connection that is about to open, and
 * leave out every address that webhooks may not use. The connection then goes
 * to one of the addresses that are left, so a name cannot change its address
 * between the check and the connection. Only names come here:
 * validateWebhookUrl has checked an address that is written in the URL.
 */
export const lookupWebhookHost: LookupFunction = (hostname, options, done) => {
  dns.lookup(hostname, { ...options, all: true }, (error, found) => {
    if (error) return done(error, []);
    const allowed = isAllowlistedWebhookHostname(
      normalizeWebhookHostname(hostname),
    )
      ? found
      : found.filter(
          ({ address }) =>
            !isPrivateIp(address) || isAllowlistedWebhookHostname(address),
        );
    const [first] = allowed;
    if (first == null) return done(privateAddressError(), []);
    if (options.all) return done(null, allowed);
    return done(null, first.address, first.family);
  });
};

const agent = new Agent({ connect: { lookup: lookupWebhookHost } });

/**
 * The option that makes Node's own fetch use this lookup. Until version 8 of
 * the undici in Node, its fetch talks to a dispatcher in an older way than the
 * package does.
 */
export const webhookConnection = {
  dispatcher:
    Number.parseInt(process.versions.undici ?? '', 10) < 8
      ? new Dispatcher1Wrapper(agent)
      : agent,
};

/** For libraries that use Node's http and https, such as Slack's. */
export const webhookAgent = (url: string) =>
  url.startsWith('http:')
    ? new http.Agent({ lookup: lookupWebhookHost })
    : new https.Agent({ lookup: lookupWebhookHost });
