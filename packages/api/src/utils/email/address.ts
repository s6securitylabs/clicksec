import dns from 'node:dns/promises';
import { isIP } from 'node:net';

import { Address4, Address6 } from 'ip-address';

import * as config from '@/config';

import { refused } from './failure';

/** The ports that mail servers use for sending. */
export const SMTP_PORTS = [25, 465, 587, 2525];

/** The host names in a setting, which for MongoDB can hold several. */
export const hostsOf = (setting?: string): string[] => {
  const hosts = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/?]+)/i.exec(
    setting ?? '',
  )?.[1];
  return (hosts ?? '')
    .split(',')
    .map(host => host.replace(/:\d+$/, '').replace(/^\[|\]$/g, ''))
    .map(host => host.replace(/\.+$/, '').toLowerCase())
    .filter(Boolean);
};
const DATABASE_HOSTS = [
  ...hostsOf(config.CLICKHOUSE_HOST),
  ...hostsOf(config.MONGO_URI),
];

const notAllowed = () =>
  refused(
    'SMTP_ADDRESS_REFUSED',
    'ClickSec does not send email to this server address.',
  );

/** The rules that need no look-up, also used before a channel is saved. */
export function checkSmtpServer(host: string, port: number) {
  if (!SMTP_PORTS.includes(port))
    throw refused(
      'SMTP_ADDRESS_REFUSED',
      `The port of a mail server must be one of ${SMTP_PORTS.join(', ')}.`,
    );
  if (DATABASE_HOSTS.includes(host.replace(/\.+$/, '').toLowerCase()))
    throw notAllowed();
}

/** Addresses that no mail server has, such as those of cloud metadata. */
function isNeverAllowed(ip: string): boolean {
  if (Address4.isValid(ip)) {
    const address = new Address4(ip);
    return (
      address.isLinkLocal() || address.isMulticast() || address.isUnspecified()
    );
  }
  const address = new Address6(ip);
  // An IPv4 address in IPv6 form, `::ffff:169.254.169.254`.
  if (address.isInSubnet(new Address6('::ffff:0:0/96')))
    return isNeverAllowed(address.to4().address);
  return (
    address.isLinkLocal() || address.isMulticast() || address.isUnspecified()
  );
}

/**
 * Look the server up and choose the address to connect to. The connection then
 * uses that address and not the name, so the name cannot lead anywhere else
 * between this check and the connection. Private addresses are allowed, because
 * a mail relay is often on the local network.
 */
export async function findSmtpAddress(host: string): Promise<string[]> {
  const addresses = isIP(host)
    ? [host]
    : (await dns.lookup(host, { all: true })).map(({ address }) => address);
  const allowed = addresses.filter(address => !isNeverAllowed(address));
  if (allowed.length === 0) throw notAllowed();
  return allowed;
}
