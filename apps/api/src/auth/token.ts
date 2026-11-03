import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from '../config';

/** Minimales JWT (HS256) ohne Fremdbibliothek. */
const b64 = (v: string | Buffer) => Buffer.from(v).toString('base64url');

function sign(data: string) {
  return createHmac('sha256', config.jwtSecret).update(data).digest('base64url');
}

export function issueToken(userId: number): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64(JSON.stringify({ sub: userId, iat: now, exp: now + config.sessionHours * 3600 }));
  return `${header}.${payload}.${sign(`${header}.${payload}`)}`;
}

export function verifyToken(token: string): number | null {
  const [header, payload, sig] = token.split('.');
  if (!header || !payload || !sig) return null;
  const expected = Buffer.from(sign(`${header}.${payload}`));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const { sub, exp } = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (typeof sub !== 'number' || typeof exp !== 'number' || exp < Date.now() / 1000) return null;
    return sub;
  } catch {
    return null;
  }
}
