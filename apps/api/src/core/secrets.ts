/**
 * Geheimnisse in der Datenbank (z. B. Client-Secret, Bind-Passwort eines Verzeichnisdienstes): AES-256-GCM,
 * Schlüssel aus SECRET_KEY (sonst JWT_SECRET). Wer JWT_SECRET wechselt, ohne SECRET_KEY zu setzen, muss die
 * Geheimnisse neu eingeben. Kraken gibt sie nie über die API zurück.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { config } from '../config';

const key = () => createHash('sha256').update(`kraken-secret:${process.env.SECRET_KEY || config.jwtSecret}`).digest();

export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return `v1:${Buffer.concat([iv, c.getAuthTag(), data]).toString('base64')}`;
}

export function decryptSecret(stored: string | null | undefined): string | null {
  if (!stored) return null;
  if (!stored.startsWith('v1:')) throw new Error('Unbekanntes Format eines gespeicherten Geheimnisses');
  const raw = Buffer.from(stored.slice(3), 'base64');
  const d = createDecipheriv('aes-256-gcm', key(), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  try {
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
  } catch {
    throw new Error('Gespeichertes Geheimnis lässt sich nicht entschlüsseln (Schlüssel geändert?) – bitte neu eingeben');
  }
}
