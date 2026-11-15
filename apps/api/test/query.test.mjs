/**
 * Abfrageparameter und Fehlerumwandlung – ohne Datenbank.
 * Vorher: ein wiederholter Schlüssel (`?q=a&q=b`) ergab eine Liste und ließ `q.trim()` & Co. abstürzen → „Interner Fehler“ (500);
 * ein ungültiger Filterwert (`f.datum=abc`) scheiterte erst in der Datenbank → ebenfalls 500.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseQuery, listParams } = require('../dist/core/query.js');
const { ErrorFilter } = require('../dist/core/errors.js');

test('Abfrageparameter: immer einfacher Text, wiederholte Schlüssel mit Komma, Klammern wirkungslos', () => {
  assert.deepEqual(parseQuery('a=1&b=zwei'), { a: '1', b: 'zwei' });
  assert.deepEqual(parseQuery('ids=1&ids=2&ids=3'), { ids: '1,2,3' }, 'wie früher String([…])');
  assert.deepEqual(parseQuery(''), {});
  assert.equal(parseQuery('q=a&q=b').q, 'a,b', 'wiederholter Schlüssel: Text statt Liste (vorher Absturz bei q.trim())');
  const nested = parseQuery('q[]=x&f[a]=1&q=ok');
  assert.equal(nested.q, 'ok', 'q bleibt Text');
  assert.equal(typeof nested['q[]'], 'string', 'Klammern sind nur Teil des Namens');
  for (const v of Object.values(nested)) assert.equal(typeof v, 'string');
  // __proto__ wird ein gewöhnlicher Eintrag und verändert den Prototyp nicht
  const evil = parseQuery('__proto__=x&constructor=y');
  assert.equal(Object.getPrototypeOf(evil), Object.prototype);
  assert.equal({}.x, undefined);
  assert.equal(Object.keys(evil).length, 2);
});

test('Listenparameter: Filter, Archiv, Sortierung, Seite – auch mit unsinnigen Werten ohne Absturz', () => {
  const p = listParams(parseQuery('q=Müller&f.state=open&f.id=1&f.id=2&active=all&sort=-name&offset=40'));
  assert.deepEqual(p, { q: 'Müller', filters: { state: 'open', id: '1,2' }, active: 'all', sort: '-name', offset: 40 });
  assert.equal(listParams(parseQuery('active=egal&offset=-5')).active, 'true');
  assert.equal(listParams(parseQuery('active=egal&offset=-5')).offset, 0);
  assert.equal(listParams(parseQuery('offset=abc')).offset, 0);
  // genau die Eingaben, die früher `q.trim is not a function` auslösten
  const weird = listParams(parseQuery('q=a&q=b&sort=name&sort=-id&f.date=abc&f.date=x'));
  assert.equal(weird.q, 'a,b');
  assert.equal(typeof weird.q.trim, 'function');
  assert.equal(weird.sort, 'name,-id');
  assert.deepEqual(weird.filters, { date: 'abc,x' });
  const bracket = listParams(parseQuery('q[]=x&sort[a]=1&f[x]=1'));
  assert.equal(bracket.q, undefined);
  assert.deepEqual(bracket.filters, {});
});

const respond = (err) => {
  const out = {};
  const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
  new ErrorFilter().catch(err, { switchToHttp: () => ({ getResponse: () => res }) });
  return out;
};
const pgError = (code) => Object.assign(new Error('x'), { cause: { code } });

test('Fehler aus der Datenbank: ungültige Eingabe ist 400, vorhandene Zuordnungen und echte Fehler bleiben', () => {
  for (const code of ['22P02', '22007', '22008', '22003', '22021', '22023']) {
    const r = respond(pgError(code));
    assert.equal(r.status, 400, code);
    assert.match(r.body.message, /ungültiges Format/);
    assert.ok(!JSON.stringify(r.body).includes('22'), 'keine Details der Datenbank nach außen');
  }
  assert.equal(respond(pgError('23505')).status, 409, 'bestehende Zuordnung unverändert');
  assert.equal(respond(pgError('22001')).status, 400, 'Text zu lang unverändert');
  const real = respond(pgError('XX000'));
  assert.equal(real.status, 500, 'unbekannter Fehler bleibt 500');
  assert.equal(real.body.message, 'Interner Fehler');
  assert.equal(respond(new TypeError('Programmfehler')).status, 500, 'Programmfehler bleiben 500');
});

test('Express nimmt den Abfrage-Parser an: wiederholte Schlüssel kommen als Text an, nicht als Liste', async () => {
  const { Controller, Get, Module, Query } = require('@nestjs/common');
  const { NestFactory } = require('@nestjs/core');
  class T { echo(q) { return { q, types: Object.fromEntries(Object.entries(q).map(([k, v]) => [k, typeof v])) }; } }
  Controller('t')(T);
  Get()(T.prototype, 'echo', Object.getOwnPropertyDescriptor(T.prototype, 'echo'));
  Query()(T.prototype, 'echo', 0);
  class M {}
  Module({ controllers: [T] })(M);
  const app = await NestFactory.create(M, { logger: false });
  app.set('query parser', parseQuery);
  await app.listen(0);
  try {
    const url = (await app.getUrl()).replace('[::1]', 'localhost');
    const r = await (await fetch(`${url}/t?q=a&q=b&f[a]=1&ids=1&ids=2&sort=name`)).json();
    assert.ok(Object.values(r.types).every((t) => t === 'string'), JSON.stringify(r.types));
    assert.equal(r.q.ids, '1,2');
    assert.equal(r.q.q, 'a,b');
    assert.equal(r.q.sort, 'name');
  } finally {
    await app.close();
  }
});
