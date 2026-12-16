/**
 * Einmal-Codes für die Zwei-Faktor-Anmeldung (src/auth/totp.ts) gegen die Prüfwerte aus RFC 6238 (Anhang B, SHA-1).
 * Braucht den gebauten Stand (npm run build).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';

const t = createRequire(import.meta.url)(path.join(import.meta.dirname, '..', 'dist', 'auth', 'totp.js'));

test('RFC 6238: Prüfwerte mit dem Schlüssel „12345678901234567890“', () => {
  const secret = t.base32Encode(Buffer.from('12345678901234567890'));
  assert.equal(secret, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  for (const [time, code] of [
    [59, '94287082'],
    [1111111109, '07081804'],
    [1111111111, '14050471'],
    [1234567890, '89005924'],
    [2000000000, '69279037'],
    [20000000000, '65353130'],
  ]) {
    assert.equal(t.codeAt(secret, Math.floor(time / 30), 8), code, `T=${time}`);
    assert.equal(t.codeAt(secret, Math.floor(time / 30)), code.slice(2), `T=${time}, 6 Ziffern`);
  }
  assert.equal(t.base32Decode('gezd gnbv-gy3t qojq gezd gnbv gy3t qojq').toString(), '12345678901234567890');
});

test('ein Schritt Spielraum, benutzte Schritte zählen nicht', () => {
  const secret = t.newSecret();
  assert.match(secret, /^[A-Z2-7]{32}$/);
  const now = 1_800_000_015_000;
  const step = t.stepAt(now);
  assert.equal(t.matchStep(secret, t.codeAt(secret, step), now), step);
  assert.equal(t.matchStep(secret, t.codeAt(secret, step - 1), now), step - 1);
  assert.equal(t.matchStep(secret, t.codeAt(secret, step + 1), now), step + 1);
  assert.equal(t.matchStep(secret, t.codeAt(secret, step - 2), now), null);
  assert.equal(t.matchStep(secret, t.codeAt(secret, step), now, step), null, 'derselbe Code nicht zweimal');
  assert.equal(t.matchStep(secret, t.codeAt(secret, step + 1), now, step), step + 1);
  assert.equal(t.totpInput(' 123 456 '), '123456');
  assert.equal(t.totpInput('12345'), null);
});

test('Wiederherstellungscodes: 12 Zeichen, Schreibweise egal, nur der Hash wird gespeichert', () => {
  const { codes, hashes } = t.newRecoveryCodes();
  assert.equal(codes.length, 10);
  for (const [i, c] of codes.entries()) {
    assert.match(c, /^[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}$/);
    assert.ok(!/[ilou]/.test(c), 'ohne verwechselbare Buchstaben');
    assert.equal(t.hashRecovery(c.toUpperCase().replaceAll('-', ' ')), hashes[i]);
    assert.match(hashes[i], /^[0-9a-f]{64}$/);
  }
  assert.equal(t.normalizeRecovery('AB0O-1ILx-yz23'), 'ab00111xyz23', 'O → 0, I/L → 1 (Crockford)');
  assert.equal(t.normalizeRecovery('zu kurz'), null);
});

test('Einrichtungs-Adresse für den QR-Code', () => {
  assert.equal(
    t.otpauthUri('Kraken (Muster GmbH)', 'max@muster.de', 'ABCDEFGHIJKLMNOP'),
    'otpauth://totp/Kraken%20(Muster%20GmbH):max%40muster.de?secret=ABCDEFGHIJKLMNOP&issuer=Kraken%20(Muster%20GmbH)&algorithm=SHA1&digits=6&period=30',
  );
});
