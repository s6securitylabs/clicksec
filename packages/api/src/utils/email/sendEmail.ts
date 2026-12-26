import { isIP } from 'node:net';
import tls from 'node:tls';

import MailComposer from 'nodemailer/lib/mail-composer';
import SMTPConnection from 'nodemailer/lib/smtp-connection';

import { checkSmtpServer, findSmtpAddress } from './address';
import { EmailFailure, refused } from './failure';

export type TlsMode = 'tls' | 'starttls' | 'none';

export interface EmailServer {
  host: string;
  port: number;
  /** `tls` from the first byte, `starttls` before the login, or no encryption. */
  tls: TlsMode;
  /** The name that the certificate must have, if it is not the host. */
  certificateName?: string;
  /** The certificate of a private authority, trusted as well as the usual ones. */
  ca?: string;
  from: string;
  user?: string;
  password?: string;
}

export interface Email {
  /** One address. Each recipient gets a message of their own. */
  to: string;
  subject: string;
  text: string;
  /** The same on each try, so that a mail program can hide a second copy. */
  id: string;
}

const STEP_MS = 10_000;
/** A claim of the sender lasts longer, so a second send cannot begin before. */
const LIMIT_MS = 45_000;
const MAX_SUBJECT = 200;

/** Log text can be in the subject. It must not be able to add a header. */
export const cleanSubject = (subject: string): string =>
  [...subject.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim()]
    .slice(0, MAX_SUBJECT)
    .join('');

const compose = ({ from }: EmailServer, email: Email): Promise<Buffer> =>
  new MailComposer({
    from,
    to: email.to,
    subject: cleanSubject(email.subject),
    // Plain text only, so log text is never read as HTML.
    text: email.text,
    messageId: `<${email.id}@${from.slice(from.lastIndexOf('@') + 1)}>`,
    // Asks for no out-of-office replies.
    headers: { 'Auto-Submitted': 'auto-generated' },
    disableFileAccess: true,
    disableUrlAccess: true,
  })
    .compile()
    .build();

type SmtpError = {
  code?: string;
  originalCode?: string;
  responseCode?: number;
  command?: string;
};

const CERTIFICATE_CODE = /CERT|SIGNATURE|ISSUER/;

/** Why the connection or the login failed. No message had been handed over. */
function beforeSending(error: unknown): EmailFailure {
  if (error instanceof EmailFailure) return error;
  const { code, originalCode, responseCode } = (error ?? {}) as SmtpError;
  const later = (resultCode: string, message: string) =>
    new EmailFailure(resultCode, message, true, true);
  if (originalCode === 'ERR_TLS_CERT_ALTNAME_INVALID')
    return later(
      'CERTIFICATE_NAME',
      'The certificate of the mail server has another name. Enter that name as the certificate name.',
    );
  if (originalCode && CERTIFICATE_CODE.test(originalCode))
    return later(
      'CERTIFICATE_REFUSED',
      'The certificate of the mail server is not trusted. For a private mail server, add its CA certificate.',
    );
  if (code === 'EAUTH')
    return later(
      'LOGIN_REFUSED',
      'The mail server refused the user name or password.',
    );
  if (code === 'ETLS')
    return later(
      'TLS_FAILED',
      'The mail server did not set up an encrypted connection. Nothing was sent.',
    );
  if (code === 'ETIMEDOUT')
    return later('TIMEOUT', 'The mail server did not answer in time.');
  if (responseCode)
    return later(
      `SMTP_${responseCode}`,
      `The mail server refused the connection with code ${responseCode}.`,
    );
  // Codes come from Node, never from the server.
  const cause = (originalCode ?? code ?? '').match(/^E[A-Z_]+$/)?.[0];
  return later(
    cause ?? 'CONNECTION_FAILED',
    'ClickSec could not connect to the mail server.',
  );
}

/** What went wrong after the login. Only a clear answer proves a refusal. */
function whileSending(error: unknown): EmailFailure {
  const { responseCode } = (error ?? {}) as SmtpError;
  if (!responseCode)
    return new EmailFailure(
      'NO_ANSWER',
      'The mail server gave no clear answer. The email may have arrived.',
      false,
      false,
    );
  return new EmailFailure(
    `SMTP_${responseCode}`,
    `The mail server refused the email with code ${responseCode}.`,
    true,
    responseCode < 500,
  );
}

/** One step of the conversation. An error event can come at any moment. */
const step = <T>(
  connection: SMTPConnection,
  run: (done: (error?: unknown, result?: T) => void) => void,
): Promise<T | undefined> =>
  new Promise((resolve, reject) => {
    const settle = (error?: unknown, result?: T) => {
      connection.off('error', settle);
      connection.off('end', ended);
      if (error) reject(error);
      else resolve(result);
    };
    const ended = () => settle({ code: 'ECONNECTION' });
    connection.on('error', settle);
    connection.on('end', ended);
    run(settle);
  });

const ignore = () => undefined;

async function connect(
  server: EmailServer,
  address: string,
): Promise<SMTPConnection> {
  const name = server.certificateName || server.host;
  const connection = new SMTPConnection({
    host: address,
    port: server.port,
    secure: server.tls === 'tls',
    // The library's own default sends the password also without encryption.
    requireTLS: server.tls === 'starttls',
    ignoreTLS: server.tls === 'none',
    tls: {
      ...(!isIP(name) && { servername: name }),
      checkServerIdentity: (_host, certificate) =>
        tls.checkServerIdentity(name, certificate),
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      ...(server.ca && { ca: [...tls.rootCertificates, server.ca] }),
    },
    connectionTimeout: STEP_MS,
    greetingTimeout: STEP_MS,
    socketTimeout: STEP_MS * 2,
    logger: false,
  });
  // An error after the last step must not stop the process.
  connection.on('error', ignore);
  try {
    await step(connection, done => connection.connect(done));
    return connection;
  } catch (error) {
    connection.close();
    throw error;
  }
}

/** The server can have several addresses, and not all of them may work. */
async function connectToAny(server: EmailServer): Promise<SMTPConnection> {
  const addresses = await findSmtpAddress(server.host);
  for (const [index, address] of addresses.entries()) {
    try {
      return await connect(server, address);
    } catch (error) {
      if (index === addresses.length - 1) throw error;
    }
  }
  throw new Error('No address');
}

/**
 * Send one email to one person. `handOver` is called after the login and just
 * before the message leaves. If it returns false, nothing is sent and the
 * result is false. Throws an EmailFailure.
 */
export async function sendEmail(
  server: EmailServer,
  email: Email,
  handOver: () => Promise<boolean> = async () => true,
): Promise<boolean> {
  checkSmtpServer(server.host, server.port);
  // Also refused when a channel is saved.
  if (server.tls === 'none' && (server.user || server.password))
    throw refused(
      'LOGIN_NEEDS_TLS',
      'A user name and password are only sent over an encrypted connection.',
    );
  let connection: SMTPConnection | undefined;
  let late = false;
  // A server that answers slowly but steadily never runs into the time-outs
  // of the library.
  const timer = setTimeout(() => {
    late = true;
    connection?.close();
  }, LIMIT_MS);
  try {
    let message: Buffer;
    try {
      message = await compose(server, email);
    } catch {
      throw refused('MESSAGE_INVALID', 'The email could not be written.');
    }
    try {
      connection = await connectToAny(server);
      const { user, password } = server;
      if (user)
        await step(connection, done =>
          connection!.login({ user, pass: password ?? '' }, done),
        );
    } catch (error) {
      throw beforeSending(error);
    }
    if (late) throw beforeSending({ code: 'ETIMEDOUT' });
    if (!(await handOver())) return false;
    try {
      await step(connection, done =>
        connection!.send(
          { from: server.from, to: [email.to], size: message.byteLength },
          message,
          done,
        ),
      );
    } catch (error) {
      throw whileSending(error);
    }
    return true;
  } finally {
    clearTimeout(timer);
    connection?.quit();
  }
}
