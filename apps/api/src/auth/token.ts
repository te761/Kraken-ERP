import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from '../config';

/** Minimales JWT (HS256) ohne Fremdbibliothek. */
const b64 = (v: string | Buffer) => Buffer.from(v).toString('base64url');

function sign(data: string) {
  return createHmac('sha256', config.jwtSecret).update(data).digest('base64url');
}

/**
 * Sitzungstoken: `sub` = Benutzer, `iat`/`exp` in Sekunden, `ims` = Ausstellzeit in Millisekunden (zum Vergleich mit
 * „Sitzungen gültig ab“ beim Benutzer), `jti` = Kennung für das Abmelden genau dieser Sitzung.
 */
export interface TokenClaims {
  sub: number;
  /** Ausstellzeit in ms (ältere Token ohne `ims`: iat × 1000) */
  ims: number;
  exp: number;
  jti: string | null;
}

export function issueToken(userId: number): string {
  const ms = Date.now();
  const now = Math.floor(ms / 1000);
  const header = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64(JSON.stringify({ sub: userId, iat: now, ims: ms, exp: now + config.sessionHours * 3600, jti: randomBytes(12).toString('base64url') }));
  return `${header}.${payload}.${sign(`${header}.${payload}`)}`;
}

/** Signatur und Ablauf prüfen; ob die Sitzung beendet wurde, prüft der AuthGuard gegen die Datenbank. */
export function verifyClaims(token: string): TokenClaims | null {
  const [header, payload, sig] = token.split('.');
  if (!header || !payload || !sig) return null;
  const expected = Buffer.from(sign(`${header}.${payload}`));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const { sub, exp, iat, ims, jti } = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (typeof sub !== 'number' || typeof exp !== 'number' || exp < Date.now() / 1000) return null;
    return { sub, exp, ims: typeof ims === 'number' ? ims : typeof iat === 'number' ? iat * 1000 : 0, jti: typeof jti === 'string' ? jti : null };
  } catch {
    return null;
  }
}

/** nur Signatur und Ablauf (Vorprüfungen ohne Datenbank, z. B. Größenlimit für Uploads) */
export function verifyToken(token: string): number | null {
  return verifyClaims(token)?.sub ?? null;
}
