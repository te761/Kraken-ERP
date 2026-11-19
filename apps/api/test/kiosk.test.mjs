/** Kiosk-Schutz (Issue #4) ohne Datenbank: Grenzen mit einer Testuhr. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { KioskLimiter, kioskLimits, backdateHours, LOCK_MS } = createRequire(import.meta.url)('../dist/attendance/kioskLimit.js');

test('Einstellungen: Standard 10 unbekannte und 120 Buchungen je Minute, Nachsenden 72 Stunden (höchstens 168)', () => {
  assert.deepEqual(kioskLimits({}), { unknownPerMin: 10, scansPerMin: 120 });
  assert.deepEqual(kioskLimits({ KIOSK_UNKNOWN_PER_MIN: '3', KIOSK_SCANS_PER_MIN: 'x' }), { unknownPerMin: 3, scansPerMin: 120 });
  assert.equal(backdateHours({}), 72);
  assert.equal(backdateHours({ ATTENDANCE_BACKDATE_HOURS: '24' }), 24);
  assert.equal(backdateHours({ ATTENDANCE_BACKDATE_HOURS: '1000' }), 168);
  assert.equal(backdateHours({ ATTENDANCE_BACKDATE_HOURS: '0' }), 72);
});

test('unbekannte Ausweise: Sperre nach der Grenze, 5 Minuten lang, andere Schlüssel unberührt', () => {
  let now = 1_000_000;
  const l = new KioskLimiter({ unknownPerMin: 3, scansPerMin: 100 }, () => now);
  const k = ['u:1', 'ip:a'];
  for (let i = 0; i < 3; i++) {
    assert.equal(l.check(k), null);
    assert.equal(l.unknownBadge(k), false);
  }
  assert.equal(l.check(k), null);
  assert.equal(l.unknownBadge(k), true, 'vierte in der Minute sperrt');
  assert.equal(l.check(k).reason, 'locked');
  assert.equal(l.check(['u:2', 'ip:b']), null, 'anderer Kiosk an anderer Adresse');
  assert.equal(l.check(['u:2', 'ip:a']).reason, 'locked', 'gleiche Adresse mit anderem Schlüssel ebenfalls');
  now += LOCK_MS - 1;
  assert.equal(l.check(k).reason, 'locked');
  now += 2;
  assert.equal(l.check(k), null, 'nach 5 Minuten wieder frei');
});

test('unbekannte über die Zeit verteilt sperren nicht (Fehllesungen)', () => {
  let now = 0;
  const l = new KioskLimiter({ unknownPerMin: 3, scansPerMin: 100 }, () => now);
  for (let i = 0; i < 20; i++) {
    now += 25_000;
    assert.equal(l.check(['u:1']), null);
    assert.equal(l.unknownBadge(['u:1']), false);
  }
});

test('Buchungen je Minute: darüber 429 (Kiosk sendet später), nach einer Minute wieder frei', () => {
  let now = 0;
  const l = new KioskLimiter({ unknownPerMin: 10, scansPerMin: 5 }, () => now);
  for (let i = 0; i < 5; i++) assert.equal(l.check(['u:1']), null);
  assert.equal(l.check(['u:1']).reason, 'rate');
  now += 60_001;
  assert.equal(l.check(['u:1']), null);
});
