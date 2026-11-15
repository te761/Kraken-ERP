import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

const KEYLEN = 64;
export const COST = 32768;

function derive(password: string, salt: Buffer, cost: number): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(password, salt, KEYLEN, { N: cost, r: 8, p: 1, maxmem: 128 * cost * 8 * 2 }, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

/** Format: scrypt$<N>$<salt base64>$<hash base64> */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, COST);
  return `scrypt$${COST}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
  if (!stored) return false;
  const [algo, cost, salt, hash] = stored.split('$');
  if (algo !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const key = await derive(password, Buffer.from(salt, 'base64'), Number(cost));
  return key.length === expected.length && timingSafeEqual(key, expected);
}

/** Gespeicherter Hash mit älterem (schwächerem) Aufwand? Dann beim nächsten Login neu berechnen. */
export function needsRehash(stored: string | null): boolean {
  if (!stored) return false;
  const [algo, cost] = stored.split('$');
  return algo === 'scrypt' && Number(cost) < COST;
}
