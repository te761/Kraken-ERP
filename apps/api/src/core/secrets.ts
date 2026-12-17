/**
 * Geheimnisse in der Datenbank (z. B. Client-Secret, Bind-Passwort eines Verzeichnisdienstes): AES-256-GCM,
 * Schlüssel aus SECRET_KEY. Ohne SECRET_KEY (nur ältere Installationen; neue starten in Produktion nicht ohne)
 * gilt ein aus JWT_SECRET abgeleiteter Schlüssel. Wird SECRET_KEY nachträglich gesetzt, lassen sich alte Werte
 * weiter lesen und werden beim Start neu verschlüsselt (`reencryptLegacySecrets`). Kraken gibt sie nie über die API zurück.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { config } from '../config';

const derive = (secret: string) => createHash('sha256').update(`kraken-secret:${secret}`).digest();
const key = () => derive(process.env.SECRET_KEY || config.jwtSecret);
/** Früherer Schlüssel aus JWT_SECRET – nur zum Lesen, wenn inzwischen SECRET_KEY gesetzt ist */
const legacyKey = () => (process.env.SECRET_KEY ? derive(config.jwtSecret) : null);

export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return `v1:${Buffer.concat([iv, c.getAuthTag(), data]).toString('base64')}`;
}

function open(raw: Buffer, k: Buffer): string | null {
  const d = createDecipheriv('aes-256-gcm', k, raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  try {
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/** Entschlüsselt; `legacy` sagt, ob dafür noch der alte Schlüssel aus JWT_SECRET nötig war. */
export function decryptSecretInfo(stored: string): { plain: string; legacy: boolean } {
  if (!stored.startsWith('v1:')) throw new Error('Unbekanntes Format eines gespeicherten Geheimnisses');
  const raw = Buffer.from(stored.slice(3), 'base64');
  const plain = open(raw, key());
  if (plain !== null) return { plain, legacy: false };
  const old = legacyKey();
  const legacyPlain = old ? open(raw, old) : null;
  if (legacyPlain !== null) return { plain: legacyPlain, legacy: true };
  throw new Error('Gespeichertes Geheimnis lässt sich nicht entschlüsseln (Schlüssel geändert?) – bitte neu eingeben');
}

export function decryptSecret(stored: string | null | undefined): string | null {
  if (!stored) return null;
  return decryptSecretInfo(stored).plain;
}

/** Verschlüsselte Spalten: Tabelle → Spalten */
export const ENCRYPTED_COLUMNS: Record<string, string[]> = { auth_providers: ['client_secret_enc', 'bind_password_enc'], users: ['totp_secret_enc', 'totp_pending_enc'], calendar_feeds: ['token_enc'] };
