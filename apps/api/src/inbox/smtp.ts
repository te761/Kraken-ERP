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
import { acceptsRecipient, inboxBacklog, inboxBytesLastDay, queueMessage, resumePending, storeMail } from './intake';
import { errText } from '../core/logsafe';

const log = new Logger('Posteingang');
const MAX_SIZE = 30 * 1024 * 1024;
const MINUTE = 60_000;

/** Grenzen gegen Überlastung; alle per Umgebung einstellbar (INBOX_SMTP_MAX_CLIENTS, _RATE, _BACKLOG, _DAILY_MB) */
export interface SmtpLimits {
  /** Größe einer Mail in Byte; was darüber hinausgeht, wird nicht gespeichert, sondern verworfen */
  maxSize: number;
  /** gleichzeitige Verbindungen */
  maxClients: number;
  /** Mails je Minute und Absenderadresse (Rechner) */
  perMinute: number;
  /** höchstens so viele Mails warten auf die Verarbeitung */
  maxBacklog: number;
  /** Summe der Mails der letzten 24 Stunden in Byte */
  dailyBytes: number;
  /** falsche Anmeldungen je Rechner in 10 Minuten */
  authFailures: number;
}

const num = (v: string | undefined, fallback: number) => (Number(v) > 0 ? Number(v) : fallback);

export const limitsFromEnv = (env: NodeJS.ProcessEnv = process.env): SmtpLimits => ({
  maxSize: MAX_SIZE,
  maxClients: num(env.INBOX_SMTP_MAX_CLIENTS, 10),
  perMinute: num(env.INBOX_SMTP_RATE, 120),
  maxBacklog: num(env.INBOX_SMTP_BACKLOG, 50),
  dailyBytes: num(env.INBOX_SMTP_DAILY_MB, 3000) * 1024 * 1024,
  authFailures: 10,
});

/** Was der Empfang vom Rest braucht – austauschbar, damit er ohne Datenbank geprüft werden kann */
export interface SmtpDeps {
  acceptsRecipient(address: string): Promise<boolean>;
  storeMail(raw: Buffer, envelope: { from?: string | null; to: string[] }): Promise<{ id: number; duplicate: boolean }>;
  queueMessage(id: number): Promise<unknown>;
  backlog(): number;
  bytesLastDay(): Promise<number>;
}

const realDeps: SmtpDeps = { acceptsRecipient, storeMail, queueMessage, backlog: inboxBacklog, bytesLastDay: inboxBytesLastDay };

/** Zeitpunkte je Schlüssel der letzten `windowMs` – für Mails je Minute und Anmeldefehler je Rechner */
class Recent {
  private readonly hits = new Map<string, number[]>();
  constructor(private readonly windowMs: number) {}
  count(key: string, now = Date.now()) {
    const fresh = (this.hits.get(key) ?? []).filter((t) => t > now - this.windowMs);
    if (fresh.length) this.hits.set(key, fresh);
    else this.hits.delete(key);
    return fresh.length;
  }
  add(key: string, now = Date.now()) {
    if (this.hits.size > 5000) for (const k of [...this.hits.keys()].slice(0, 2500)) this.hits.delete(k);
    this.hits.set(key, [...(this.hits.get(key) ?? []).filter((t) => t > now - this.windowMs), now]);
  }
}

const reply = (message: string, responseCode: number) => Object.assign(new Error(message), { responseCode });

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

export function createSmtpServer(deps: SmtpDeps = realDeps, limits: SmtpLimits = limitsFromEnv(), env: NodeJS.ProcessEnv = process.env) {
  const allow = allowList(env.INBOX_SMTP_ALLOW ?? '127.0.0.0/8,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,::1/128,fc00::/7');
  const user = env.INBOX_SMTP_USER;
  const password = env.INBOX_SMTP_PASSWORD;
  const keyFile = env.INBOX_SMTP_TLS_KEY;
  const certFile = env.INBOX_SMTP_TLS_CERT;
  const tls = keyFile && certFile ? { key: readFileSync(keyFile), cert: readFileSync(certFile) } : null;
  const mails = new Recent(MINUTE);
  const authFails = new Recent(10 * MINUTE);

  const server = new SMTPServer({
    name: env.INBOX_SMTP_HOSTNAME ?? 'kraken',
    banner: 'Kraken Posteingang',
    size: limits.maxSize,
    // ohne diese Grenzen könnte ein einzelner Rechner mit vielen Verbindungen den Speicher füllen
    maxClients: limits.maxClients,
    maxAllowedUnauthenticatedCommands: 10,
    logger: false,
    disabledCommands: user ? [] : ['AUTH'],
    authOptional: !user,
    allowInsecureAuth: !tls,
    hideSTARTTLS: !tls,
    ...(tls ?? {}),
    onConnect(session, cb) {
      if (!allowed(allow, session.remoteAddress)) {
        log.warn(`Verbindung von ${session.remoteAddress} abgelehnt (nicht in INBOX_SMTP_ALLOW)`);
        return cb(reply('Relay nicht erlaubt', 554));
      }
      cb();
    },
    onAuth(auth, session, cb) {
      const from = session.remoteAddress;
      if (authFails.count(from) >= limits.authFailures) return cb(reply('Zu viele Fehlversuche, bitte später erneut versuchen', 454));
      if (user && password && auth.username === user && same(auth.password ?? '', password)) return cb(null, { user });
      authFails.add(from);
      cb(reply('Anmeldung fehlgeschlagen', 535));
    },
    onMailFrom(_address, session, cb) {
      const from = session.remoteAddress;
      // je Rechner nicht mehr als N Mails pro Minute; bei Überschreitung meldet der Mailserver „später wieder“ und versucht es erneut
      if (mails.count(from) >= limits.perMinute) return cb(reply('Zu viele E-Mails von dieser Adresse, bitte später erneut senden', 451));
      // Verarbeitung (Texterkennung) kommt nicht hinterher
      if (deps.backlog() >= limits.maxBacklog) return cb(reply('Posteingang ist ausgelastet, bitte später erneut senden', 452));
      deps
        .bytesLastDay()
        .then((bytes) => {
          if (bytes >= limits.dailyBytes) return cb(reply('Tagesgrenze des Posteingangs erreicht, bitte später erneut senden', 452));
          mails.add(from);
          cb();
        })
        .catch(() => cb(reply('Vorübergehend nicht möglich', 451)));
    },
    onRcptTo(address, _session, cb) {
      deps
        .acceptsRecipient(address.address)
        .then((ok) => (ok ? cb() : cb(reply('Unbekannter Empfänger', 550))))
        .catch(() => cb(reply('Vorübergehend nicht möglich', 451)));
    },
    onData(stream, session, cb) {
      // Nur bis zur Grenze mitschreiben; was darüber hinausgeht, wird gelesen und weggeworfen. Die Option „size“ allein schützt nicht:
      // sie setzt am Ende nur ein Kennzeichen, der Datenstrom läuft weiter (ein Rechner konnte so den Speicher des Servers füllen).
      let chunks: Buffer[] = [];
      let received = 0;
      let tooBig = false;
      stream.on('data', (c: Buffer) => {
        received += c.length;
        if (received > limits.maxSize) {
          tooBig = true;
          chunks = [];
          return;
        }
        if (!tooBig) chunks.push(c);
      });
      stream.on('end', () => {
        if (tooBig || (stream as unknown as { sizeExceeded?: boolean }).sizeExceeded) {
          chunks = [];
          return cb(reply(`E-Mail zu groß (höchstens ${Math.round(limits.maxSize / 1024 / 1024)} MB)`, 552));
        }
        const from = session.envelope.mailFrom ? session.envelope.mailFrom.address : null;
        const to = session.envelope.rcptTo.map((r) => r.address);
        deps
          .storeMail(Buffer.concat(chunks), { from, to })
          .then(({ id, duplicate }) => {
            cb(null, duplicate ? 'Schon erhalten' : `Gespeichert (#${id})`);
            if (!duplicate) {
              log.log(`E-Mail #${id} erhalten`); // ohne Absender: Adressen gehören nicht ins Protokoll (Issue #12)
              void deps.queueMessage(id).catch((e) => log.error(`E-Mail #${id}: ${errText(e)}`));
            }
          })
          .catch((e) => {
            log.error(`E-Mail nicht gespeichert: ${errText(e)}`);
            cb(reply('Vorübergehend nicht möglich', 451));
          });
      });
    },
  });
  server.on('error', (e) => log.error(errText(e)));
  return server;
}

export function startSmtp(port: number) {
  const server = createSmtpServer();
  const user = process.env.INBOX_SMTP_USER;
  const tls = !!(process.env.INBOX_SMTP_TLS_KEY && process.env.INBOX_SMTP_TLS_CERT);
  // „Docker“: von außen ankommende Verbindungen erscheinen mit der Adresse des Docker-Netzes (privat) – die Absenderliste schützt dann nicht
  const bind = process.env.INBOX_SMTP_BIND ?? '';
  const exposed = bind !== '' && !/^(127\.|::1$|localhost$)/.test(bind);
  if (exposed && !user) {
    log.warn(`SMTP-Empfang ist im Netz erreichbar (${bind}) ohne Anmeldung: jeder Rechner, der den Port erreicht, kann E-Mails einliefern – INBOX_SMTP_USER und INBOX_SMTP_PASSWORD setzen`);
  }
  if ((process.env.INBOX_SMTP_ALLOW ?? '').split(',').map((x) => x.trim()).includes('*') && !user) {
    log.warn('INBOX_SMTP_ALLOW=* ohne Anmeldung: jeder darf E-Mails einliefern – nur hinter einer Firewall sinnvoll');
  }
  if (user && !tls) log.warn('SMTP-Anmeldung ohne TLS (INBOX_SMTP_TLS_KEY/_CERT): Benutzername und Passwort laufen unverschlüsselt durchs Netz');
  server.listen(port, () => log.log(`SMTP-Empfang (Eingangsrechnungen, Kundendienst) auf Port ${port}${user ? ' (mit Anmeldung)' : ''}${tls ? ' mit STARTTLS' : ''}`));
  void resumePending().then((n) => n && log.log(`${n} liegengebliebene E-Mail(s) werden verarbeitet`)).catch((e) => log.error(`Liegengebliebene E-Mails: ${errText(e)}`));
  return server;
}
