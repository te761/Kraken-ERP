/** Sitzungstoken (Issue #3): Kennung und Ausstellzeit in ms; ältere Token ohne diese Angaben bleiben lesbar. Ohne Datenbank. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHmac } from 'node:crypto';

process.env.JWT_SECRET ??= 'test-geheimnis-test-geheimnis-test-geheimnis-1234';
process.env.ALLOW_WEAK_SECRETS ??= '1';
const { issueToken, verifyClaims, verifyToken } = createRequire(import.meta.url)('../dist/auth/token.js');
const { config } = createRequire(import.meta.url)('../dist/config.js');

test('neues Token: eigene Kennung je Anmeldung, Ausstellzeit in ms', () => {
  const before = Date.now();
  const a = verifyClaims(issueToken(7));
  const b = verifyClaims(issueToken(7));
  assert.equal(a.sub, 7);
  assert.ok(a.ims >= before && a.ims <= Date.now());
  assert.match(a.jti, /^[A-Za-z0-9_-]{16}$/);
  assert.notEqual(a.jti, b.jti);
  assert.equal(verifyToken(issueToken(9)), 9);
});

test('altes Token (ohne ims/jti) gilt weiter, Ausstellzeit aus iat; Fälschung und Ablauf abgelehnt', () => {
  const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const make = (payload, secret = config.jwtSecret) => {
    const h = b64({ alg: 'HS256', typ: 'JWT' });
    const p = b64(payload);
    return `${h}.${p}.${createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url')}`;
  };
  const now = Math.floor(Date.now() / 1000);
  assert.deepEqual(verifyClaims(make({ sub: 3, iat: now - 60, exp: now + 60 })), { sub: 3, exp: now + 60, ims: (now - 60) * 1000, jti: null });
  assert.equal(verifyClaims(make({ sub: 3, iat: now, exp: now - 1 })), null, 'abgelaufen');
  assert.equal(verifyClaims(make({ sub: 3, iat: now, exp: now + 60 }, 'anderes-geheimnis-anderes-geheimnis-1234')), null, 'falsche Signatur');
  assert.equal(verifyClaims('a.b'), null);
});
