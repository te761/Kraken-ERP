// Gespeicherte Geheimnisse: SECRET_KEY nachträglich gesetzt – alte Werte (Schlüssel aus JWT_SECRET) bleiben lesbar und werden als „legacy“ erkannt
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
delete process.env.SECRET_KEY;
process.env.JWT_SECRET ||= 'Zt5Xc8Vb2Nm6Lk0Jh3Gf7Ds1Aq9Wp4Ey';
const { encryptSecret, decryptSecret, decryptSecretInfo } = require('../dist/core/secrets.js');

test('ohne SECRET_KEY verschlüsselt, mit SECRET_KEY lesbar (alter Schlüssel), neu verschlüsselt mit SECRET_KEY', () => {
  const old = encryptSecret('bind-passwort');
  assert.deepEqual(decryptSecretInfo(old), { plain: 'bind-passwort', legacy: false });
  process.env.SECRET_KEY = 'Qa4Ws8Ed2Rf6Tg0Yh3Uj7Ik1Ol5Pm9Nb';
  try {
    assert.deepEqual(decryptSecretInfo(old), { plain: 'bind-passwort', legacy: true });
    const fresh = encryptSecret('bind-passwort');
    assert.deepEqual(decryptSecretInfo(fresh), { plain: 'bind-passwort', legacy: false });
    // anderer SECRET_KEY: neuer Wert nicht mehr lesbar, alter (JWT) schon
    process.env.SECRET_KEY = 'Pl9Ok8Ij7Uh6Yg5Tf4Rd3Es2Wa1Qz0Xc';
    assert.throws(() => decryptSecret(fresh), /nicht entschlüsseln/);
    assert.equal(decryptSecret(old), 'bind-passwort');
  } finally {
    delete process.env.SECRET_KEY;
  }
  assert.equal(decryptSecret(null), null);
});
