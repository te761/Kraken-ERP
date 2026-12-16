/**
 * Zeitbasierte Einmal-Codes (TOTP, RFC 6238) für die Zwei-Faktor-Anmeldung – ohne Fremdbibliothek.
 * Wie alle gängigen Authenticator-Apps (Microsoft/Google Authenticator, Aegis, FreeOTP, 1Password …): HMAC-SHA1, 30 Sekunden, 6 Ziffern.
 * Angenommen wird der aktuelle Zeitschritt und je einer davor und danach (Uhren gehen nicht genau); welcher Schritt zuletzt
 * benutzt wurde, merkt sich der Aufrufer – so gilt jeder Code nur einmal.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const PERIOD = 30;
export const DIGITS = 6;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Buffer {
  const clean = text.toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) throw new Error('Ungültiges Zeichen im Schlüssel');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** neues Geheimnis: 160 Bit (Empfehlung RFC 4226), Base32 wie in der Einrichtungs-Adresse */
export const newSecret = () => base32Encode(randomBytes(20));

export const stepAt = (ms: number) => Math.floor(ms / 1000 / PERIOD);

/** Code zu einem Zeitschritt (RFC 4226, dynamische Kürzung) */
export function codeAt(secret: string, step: number, digits = DIGITS): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 10 ** digits).padStart(digits, '0');
}

/** Eingabe „123 456“ → „123456“; null, wenn es kein sechsstelliger Code ist */
export const totpInput = (raw: string) => {
  const s = raw.replace(/[\s-]/g, '');
  return /^\d{6}$/.test(s) ? s : null;
};

/**
 * Zeitschritt, zu dem der Code passt (aktueller ±1), sonst null. `after`: zuletzt benutzter Schritt – er und ältere zählen nicht.
 * Alle Schritte werden verglichen (gleich lange Antwortzeit, egal welcher passt).
 */
export function matchStep(secret: string, code: string, now = Date.now(), after: number | null = null): number | null {
  const given = Buffer.from(code);
  const cur = stepAt(now);
  let found: number | null = null;
  for (const step of [cur - 1, cur, cur + 1]) {
    const expected = Buffer.from(codeAt(secret, step));
    if (expected.length === given.length && timingSafeEqual(expected, given) && (after == null || step > after) && found == null) found = step;
  }
  return found;
}

/** Adresse für den QR-Code der Authenticator-App */
export function otpauthUri(issuer: string, account: string, secret: string): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${PERIOD}`;
}

/* ───────────── Wiederherstellungscodes ─────────────
 * Für ein verlorenes Handy: 10 Codes, je einmal gültig, 12 Zeichen aus Crockford-Base32 (60 Bit, ohne i, l, o, u) in Dreiergruppen
 * à vier Zeichen. Gespeichert nur als SHA-256 – bei 60 Bit Zufall lässt sich der Wert nicht durchprobieren.
 */
const RECOVERY_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

export function newRecoveryCodes(count = 10): { codes: string[]; hashes: string[] } {
  const codes = Array.from({ length: count }, () => {
    const raw = [...randomBytes(12)].map((b) => RECOVERY_ALPHABET[b & 31]).join('');
    return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8)}`;
  });
  return { codes, hashes: codes.map(hashRecovery) };
}

/** Schreibweise egal: Groß/klein, Bindestriche, Leerzeichen; o→0, i/l→1 wie bei Crockford */
export function normalizeRecovery(raw: string): string | null {
  const s = raw.toLowerCase().replace(/[\s-]/g, '').replace(/o/g, '0').replace(/[il]/g, '1');
  return s.length === 12 && [...s].every((c) => RECOVERY_ALPHABET.includes(c)) ? s : null;
}

export const hashRecovery = (code: string) => createHash('sha256').update(normalizeRecovery(code) ?? code).digest('hex');
