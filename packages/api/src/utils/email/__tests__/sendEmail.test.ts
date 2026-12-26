import dns from 'node:dns/promises';
import { inspect } from 'node:util';

import {
  makeCertificate,
  type SmtpServer,
  startSmtpServer,
} from '@/testSupport/smtpServer';
import {
  checkSmtpServer,
  findSmtpAddress,
  hostsOf,
} from '@/utils/email/address';
import * as addressRules from '@/utils/email/address';
import { EmailFailure } from '@/utils/email/failure';
import {
  cleanSubject,
  type EmailServer,
  sendEmail,
} from '@/utils/email/sendEmail';

jest.mock('@/utils/email/address', () => ({
  __esModule: true,
  ...jest.requireActual<typeof import('@/utils/email/address')>(
    '@/utils/email/address',
  ),
}));

const NAME = 'mail.example.test';
const USER = 'SYNTHETICSECRET-user';
const PASSWORD = 'SYNTHETICSECRET-password';
const TO = 'SYNTHETICSECRET-person@example.test';
const email = { to: TO, subject: 'Problem', text: 'The text', id: 'delivery1' };

const certificate = makeCertificate(NAME);
let server: SmtpServer;
const start = async (options?: Parameters<typeof startSmtpServer>[1]) => {
  server = await startSmtpServer(certificate, options);
};
/** The owner's relay is like this: reached by its IP address, with a login. */
const relay = (changes: Partial<EmailServer> = {}): EmailServer => ({
  host: '127.0.0.1',
  port: server.port,
  tls: 'starttls',
  certificateName: NAME,
  ca: certificate.ca,
  from: 'clicksec@example.test',
  user: USER,
  password: PASSWORD,
  ...changes,
});
const failureOf = async (sending: Promise<unknown>): Promise<EmailFailure> => {
  const error = await sending.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(EmailFailure);
  return error as EmailFailure;
};
/** Nothing private was said, not even the name of the sender. */
const expectNothingTold = () => {
  expect(server.messages).toEqual([]);
  expect(server.heard.filter(one => /^(AUTH|MAIL|RCPT|DATA)/.test(one))).toEqual([]); // prettier-ignore
};

beforeEach(() => {
  // The pretend server has a port of its own.
  jest.spyOn(addressRules, 'checkSmtpServer').mockReturnValue(undefined);
});
afterEach(async () => {
  jest.restoreAllMocks();
  await server?.stop();
});

describe('sending an email', () => {
  it.each(['starttls', 'tls'] as const)(
    'signs in over %s and sends plain text to one person',
    async mode => {
      await start({ secure: mode === 'tls' });
      expect(await sendEmail(relay({ tls: mode }), email)).toBe(true);
      expect(server.heard).toContain(`RCPT TO:<${TO}>`);
      const login = Buffer.from(`\0${USER}\0${PASSWORD}`).toString('base64');
      expect(server.heard).toContain(`AUTH PLAIN ${login}`);
      expect(server.messages).toHaveLength(1);
      const [message] = server.messages;
      expect(message).toMatch(/^Message-ID: <delivery1@example\.test>\r$/m);
      expect(message).toMatch(/^Content-Type: text\/plain/m);
      expect(message).not.toMatch(/text\/html|multipart/);
      expect(message).toContain('The text');
    },
  );

  it('sends without a login and without encryption if it is set so', async () => {
    await start();
    const open = relay({ tls: 'none', user: undefined, password: undefined });
    expect(await sendEmail(open, email)).toBe(true);
    expect(server.heard).not.toContain('STARTTLS');
  });

  it('sends nothing when the message may no longer leave', async () => {
    await start();
    expect(await sendEmail(relay(), email, async () => false)).toBe(false);
    expect(server.messages).toEqual([]);
  });

  it('calls it handed over only after the login', async () => {
    await start();
    await sendEmail(relay(), email, async () => {
      expect(server.heard.some(one => one.startsWith('AUTH'))).toBe(true);
      expect(server.heard.some(one => one.startsWith('MAIL'))).toBe(false);
      return true;
    });
  });

  it('cannot be given a header by the subject', async () => {
    await start();
    await sendEmail(relay(), {
      ...email,
      subject: 'Problem\r\nBcc: other@example.test\u2028\u0000X: y',
    });
    expect(server.heard.filter(one => one.startsWith('RCPT'))).toHaveLength(1);
    expect(server.messages[0]).not.toMatch(/^(Bcc|X):/im);
    expect(cleanSubject('é'.repeat(300))).toHaveLength(200);
  });
});

describe('what an answer of the server means', () => {
  it.each<
    [string, NonNullable<Parameters<typeof start>[0]>['answers'], object]
  >(
    [
      ['the login is refused', { AUTH: '535 no' }, { resultCode: 'LOGIN_REFUSED', undelivered: true, retry: true }],
      ['it is busy at the start', { GREETING: '421 busy' }, { undelivered: true, retry: true }],
      ['it hangs up at the start', { GREETING: 'drop' }, { undelivered: true, retry: true }],
      ['it hangs up at the login', { AUTH: 'drop' }, { undelivered: true, retry: true }],
      ['the sender is refused for now', { MAIL: '451 later' }, { resultCode: 'SMTP_451', undelivered: true, retry: true }],
      ['the sender is refused', { MAIL: '550 no' }, { resultCode: 'SMTP_550', undelivered: true, retry: false }],
      ['the recipient is refused for now', { RCPT: '450 later' }, { resultCode: 'SMTP_450', undelivered: true, retry: true }],
      ['the recipient is refused', { RCPT: '550 SYNTHETICSECRET no' }, { resultCode: 'SMTP_550', undelivered: true, retry: false }],
      ['the text is refused for now', { BODY: '452 full' }, { resultCode: 'SMTP_452', undelivered: true, retry: true }],
      ['the text is refused', { BODY: '554 spam' }, { resultCode: 'SMTP_554', undelivered: true, retry: false }],
      ['it hangs up before the text', { MAIL: 'drop' }, { resultCode: 'NO_ANSWER', undelivered: false, retry: false }],
      ['it hangs up after the text', { BODY: 'drop' }, { resultCode: 'NO_ANSWER', undelivered: false, retry: false }],
    ], // prettier-ignore
  )('%s', async (_name, answers, expected) => {
    await start({ answers });
    const failure = await failureOf(sendEmail(relay(), email));
    expect(failure).toMatchObject(expected);
    expect(inspect(failure, { depth: 10, showHidden: true })).not.toContain(
      'SYNTHETICSECRET',
    );
  });

  it('tries again when nobody listens', async () => {
    await start();
    const { port } = server;
    await server.stop();
    expect(await failureOf(sendEmail(relay({ port }), email))).toMatchObject({
      resultCode: 'ECONNREFUSED',
      undelivered: true,
      retry: true,
    });
  });

  it('counts silence after the text as uncertain', async () => {
    await start({ answers: { BODY: 'silent' } });
    const failure = await failureOf(sendEmail(relay(), email));
    expect(failure).toMatchObject({ undelivered: false, retry: false });
  }, 40_000);
});

describe('encryption', () => {
  it.each<[string, Partial<EmailServer>, string]>([
    ['another certificate name', { certificateName: 'other.example.test' }, 'CERTIFICATE_NAME'],
    ['no certificate name and an IP address', { certificateName: '' }, 'CERTIFICATE_NAME'],
    ['a certificate that is not trusted', { ca: undefined }, 'CERTIFICATE_REFUSED'],
  ])('says nothing with %s', async (_name, changes, resultCode) => {
    for (const mode of ['starttls', 'tls'] as const) {
      await start({ secure: mode === 'tls' });
      const failure = await failureOf(
        sendEmail(relay({ ...changes, tls: mode }), email),
      );
      expect(failure).toMatchObject({ resultCode, undelivered: true });
      expectNothingTold();
      await server.stop();
    }
  }); // prettier-ignore

  it.each<[string, Parameters<typeof start>[0]]>([
    [
      'does not offer it',
      { offersTls: false, answers: { STARTTLS: '502 no' } },
    ],
    ['refuses it', { answers: { STARTTLS: '454 not now' } }],
  ])('says nothing to a server that %s', async (_name, options) => {
    await start(options);
    const failure = await failureOf(sendEmail(relay(), email));
    expect(failure).toMatchObject({ resultCode: 'TLS_FAILED' });
    expectNothingTold();
  });

  it('never sends a password without it', async () => {
    await start();
    const failure = await failureOf(sendEmail(relay({ tls: 'none' }), email));
    expect(failure).toMatchObject({
      resultCode: 'LOGIN_NEEDS_TLS',
      retry: false,
    });
    expect(server.heard).toEqual([]);
  });
});

describe('where an email may go', () => {
  const lookUp = (...found: string[]) =>
    jest
      .spyOn(dns, 'lookup')
      .mockResolvedValue(
        found.map(address => ({ address, family: 4 })) as never,
      );

  it('allows a mail server on the local network', async () => {
    lookUp('10.0.0.5');
    expect(await findSmtpAddress('mail.home.example')).toEqual(['10.0.0.5']);
    expect(await findSmtpAddress('192.168.1.2')).toEqual(['192.168.1.2']);
  });

  it.each(['169.254.169.254', '0.0.0.0', '224.0.0.1', 'fe80::1', '::', '::ffff:169.254.169.254'])(
    'refuses %s, also behind a name',
    async address => {
      expect(await failureOf(findSmtpAddress(address))).toMatchObject({ resultCode: 'SMTP_ADDRESS_REFUSED', retry: false });
      lookUp(address);
      await failureOf(findSmtpAddress('mail.example.test'));
      lookUp(address, '10.0.0.5');
      expect(await findSmtpAddress('mail.example.test')).toEqual(['10.0.0.5']);
    },
  ); // prettier-ignore

  it('refuses other ports and the hosts of the databases', () => {
    jest.restoreAllMocks();
    expect(() => checkSmtpServer('mail.example.test', 587)).not.toThrow();
    expect(() => checkSmtpServer('mail.example.test', 27017)).toThrow('port');
    expect(hostsOf('mongodb://user:p@DB1:27017,db2.:27017/x?y=1')).toEqual(['db1', 'db2']); // prettier-ignore
    expect(hostsOf('http://[::1]:8123')).toEqual(['::1']);
    expect(hostsOf()).toEqual([]);
  });
});
