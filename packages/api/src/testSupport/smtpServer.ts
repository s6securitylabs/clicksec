import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net, { type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import tls from 'node:tls';

/** A made-up authority and a certificate for the name `mail.example.test`. */
export function makeCertificate(name = 'mail.example.test') {
  const dir = mkdtempSync(path.join(tmpdir(), 'clicksec-smtp-'));
  const at = (file: string) => path.join(dir, file);
  const openssl = (...args: string[]) =>
    execFileSync('openssl', args, { stdio: 'pipe' });
  const newKey = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256'];
  try {
    // prettier-ignore
    openssl('req', '-x509', ...newKey, '-nodes', '-days', '2', '-subj', '/CN=Synthetic authority',
      '-addext', 'keyUsage=critical,keyCertSign', '-keyout', at('ca.key'), '-out', at('ca.crt'));
    // prettier-ignore
    openssl('req', '-new', ...newKey, '-nodes', '-subj', `/CN=${name}`,
      '-keyout', at('server.key'), '-out', at('server.csr'));
    writeFileSync(at('names'), `subjectAltName=DNS:${name}\n`);
    // prettier-ignore
    openssl('x509', '-req', '-in', at('server.csr'), '-CA', at('ca.crt'), '-CAkey', at('ca.key'),
      '-CAcreateserial', '-days', '2', '-extfile', at('names'), '-out', at('server.crt'));
    const read = (file: string) => readFileSync(at(file), 'utf8');
    return {
      ca: read('ca.crt'),
      key: read('server.key'),
      cert: read('server.crt'),
    };
  } finally {
    rmSync(dir, { recursive: true });
  }
}

/** What to answer: a reply, `drop` the connection, or stay `silent`. */
type Answer = string;
type Command =
  | 'GREETING'
  | 'EHLO'
  | 'STARTTLS'
  | 'AUTH'
  | 'MAIL'
  | 'RCPT'
  | 'DATA'
  | 'BODY';

/** A pretend mail server that remembers everything it was told. */
export async function startSmtpServer(
  certificate: { key: string; cert: string },
  {
    answers = {},
    secure = false,
    offersTls = true,
    port = 0,
  }: {
    answers?: Partial<Record<Command, Answer>>;
    secure?: boolean;
    offersTls?: boolean;
    /** To take the place of an earlier one. */
    port?: number;
  } = {},
) {
  const heard: string[] = [];
  const messages: string[] = [];
  const sockets = new Set<Socket>();

  function talk(socket: Socket, encrypted: boolean, greet: boolean) {
    sockets.add(socket);
    socket.on('error', () => undefined);
    let rest = '';
    let body: string | null = null;
    const reply = (command: Command, usual: string) => {
      const answer = answers[command] ?? usual;
      if (answer === 'drop') socket.destroy();
      else if (answer !== 'silent') socket.write(`${answer}\r\n`);
      return answer;
    };
    const command = (line: string) => {
      heard.push(line);
      const word = line.split(' ')[0].toUpperCase();
      if (word === 'EHLO') {
        const more = [
          ...(offersTls && !encrypted ? ['STARTTLS'] : []),
          'AUTH PLAIN LOGIN',
        ];
        reply('EHLO', ['250-fake', ...more.map(one => `250-${one}`), '250 8BITMIME'].join('\r\n')); // prettier-ignore
      } else if (word === 'STARTTLS') {
        if (!reply('STARTTLS', '220 go').startsWith('220')) return;
        socket.removeAllListeners('data');
        const upgraded = new tls.TLSSocket(socket, {
          isServer: true,
          ...certificate,
        });
        talk(upgraded, true, false);
      } else if (word === 'AUTH') reply('AUTH', '235 welcome');
      else if (word === 'MAIL') reply('MAIL', '250 ok');
      else if (word === 'RCPT') reply('RCPT', '250 ok');
      else if (word === 'DATA') {
        if (reply('DATA', '354 go').startsWith('354')) body = '';
      } else if (word === 'QUIT') socket.end('221 bye\r\n');
      else socket.write('500 what\r\n');
    };
    socket.on('data', chunk => {
      rest += chunk;
      for (let end; (end = rest.indexOf('\r\n')) >= 0; ) {
        const line = rest.slice(0, end);
        rest = rest.slice(end + 2);
        if (body == null) command(line);
        else if (line !== '.') body += `${line}\r\n`;
        else {
          messages.push(body);
          body = null;
          reply('BODY', '250 taken');
        }
      }
    });
    if (greet) reply('GREETING', '220 fake');
  }

  const server = secure
    ? tls.createServer(certificate, socket => talk(socket, true, true))
    : net.createServer(socket => talk(socket, false, true));
  server.on('tlsClientError', () => undefined);
  await new Promise<void>(done => server.listen(port, '127.0.0.1', done));
  return {
    port: (server.address() as AddressInfo).port,
    /** Every command, without the bodies. */
    heard,
    messages,
    stop: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise(done => server.close(done));
    },
  };
}
export type SmtpServer = Awaited<ReturnType<typeof startSmtpServer>>;
