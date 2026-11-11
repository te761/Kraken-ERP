/**
 * SMTP-Empfang für Rechnungseingang und Kundendienst (smtp-server aus dem Nodemailer-Projekt, MIT-0).
 *
 * Der Mailserver der Firma leitet Mails an die Rechnungsadresse (z. B. eingangsrechnungen@firma.de) und die
 * Kundendienst-Adresse (z. B. service@firma.de, wird ein Ticket) per SMTP-Relay an
 * Kraken weiter. Angenommen wird nur:
 *  - von erlaubten Absender-Rechnern (INBOX_SMTP_ALLOW, Standard: private Netze),
 *  - an Adressen, die bei einem Unternehmen als „Rechnungseingang“ oder „Kundendienst“ eingetragen sind,
 *  - optional nur mit Anmeldung (INBOX_SMTP_USER / INBOX_SMTP_PASSWORD) und TLS (INBOX_SMTP_TLS_KEY / _CERT).
 * Die Mail wird erst gespeichert, dann bestätigt („250“) und danach verarbeitet – nichts geht verloren.
 */
import { Logger } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { BlockList, isIPv4, isIPv6 } from 'node:net';
import { timingSafeEqual } from 'node:crypto';
import { SMTPServer } from 'smtp-server';
import { acceptsRecipient, queueMessage, resumePending, storeMail } from './intake';

const log = new Logger('Posteingang');
const MAX_SIZE = 30 * 1024 * 1024;

function allowList(spec: string) {
  const list = new BlockList();
  for (const raw of spec.split(',').map((s) => s.trim()).filter(Boolean)) {
    if (raw === '*') return null; // alles erlaubt (nur hinter einer Firewall sinnvoll)
    const [ip, bits] = raw.split('/');
    const type = isIPv6(ip) ? 'ipv6' : 'ipv4';
    if (bits) list.addSubnet(ip, Number(bits), type);
    else list.addAddress(ip, type);
  }
  return list;
}

function allowed(list: BlockList | null, address: string) {
  if (!list) return true;
  const ip = address.replace(/^::ffff:/, '');
  return isIPv4(ip) ? list.check(ip, 'ipv4') : list.check(ip, 'ipv6');
}

const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export function startSmtp(port: number) {
  const allow = allowList(process.env.INBOX_SMTP_ALLOW ?? '127.0.0.0/8,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,::1/128,fc00::/7');
  const user = process.env.INBOX_SMTP_USER;
  const password = process.env.INBOX_SMTP_PASSWORD;
  const keyFile = process.env.INBOX_SMTP_TLS_KEY;
  const certFile = process.env.INBOX_SMTP_TLS_CERT;
  const tls = keyFile && certFile ? { key: readFileSync(keyFile), cert: readFileSync(certFile) } : null;

  const server = new SMTPServer({
    name: process.env.INBOX_SMTP_HOSTNAME ?? 'kraken',
    banner: 'Kraken Posteingang',
    size: MAX_SIZE,
    logger: false,
    disabledCommands: user ? [] : ['AUTH'],
    authOptional: !user,
    allowInsecureAuth: !tls,
    hideSTARTTLS: !tls,
    ...(tls ?? {}),
    onConnect(session, cb) {
      if (!allowed(allow, session.remoteAddress)) {
        log.warn(`Verbindung von ${session.remoteAddress} abgelehnt (nicht in INBOX_SMTP_ALLOW)`);
        return cb(Object.assign(new Error('Relay nicht erlaubt'), { responseCode: 554 }));
      }
      cb();
    },
    onAuth(auth, _session, cb) {
      if (user && password && auth.username === user && same(auth.password ?? '', password)) return cb(null, { user });
      cb(Object.assign(new Error('Anmeldung fehlgeschlagen'), { responseCode: 535 }));
    },
    onRcptTo(address, _session, cb) {
      acceptsRecipient(address.address)
        .then((ok) => (ok ? cb() : cb(Object.assign(new Error('Unbekannter Empfänger'), { responseCode: 550 }))))
        .catch(() => cb(Object.assign(new Error('Vorübergehend nicht möglich'), { responseCode: 451 })));
    },
    onData(stream, session, cb) {
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', () => {
        if ((stream as unknown as { sizeExceeded?: boolean }).sizeExceeded) {
          return cb(Object.assign(new Error('E-Mail zu groß (höchstens 30 MB)'), { responseCode: 552 }));
        }
        const from = session.envelope.mailFrom ? session.envelope.mailFrom.address : null;
        const to = session.envelope.rcptTo.map((r) => r.address);
        storeMail(Buffer.concat(chunks), { from, to })
          .then(({ id, duplicate }) => {
            cb(null, duplicate ? 'Schon erhalten' : `Gespeichert (#${id})`);
            if (!duplicate) {
              log.log(`E-Mail #${id} von ${from ?? '?'} erhalten`);
              void queueMessage(id).catch((e) => log.error(`E-Mail #${id}: ${String(e)}`));
            }
          })
          .catch((e) => {
            log.error(`E-Mail nicht gespeichert: ${String(e)}`);
            cb(Object.assign(new Error('Vorübergehend nicht möglich'), { responseCode: 451 }));
          });
      });
    },
  });
  server.on('error', (e) => log.error(String(e)));
  server.listen(port, () => log.log(`SMTP-Empfang (Eingangsrechnungen, Kundendienst) auf Port ${port}${user ? ' (mit Anmeldung)' : ''}${tls ? ' mit STARTTLS' : ''}`));
  void resumePending().then((n) => n && log.log(`${n} liegengebliebene E-Mail(s) werden verarbeitet`));
  return server;
}
