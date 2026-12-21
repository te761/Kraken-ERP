/**
 * Sicherheitsköpfe der Weboberfläche (apps/web/nginx.conf) – ohne Datenbank, nur die Konfiguration wird gelesen.
 * Hintergrund: Sobald ein location-Block ein eigenes add_header hat, erbt er NICHTS vom server-Block. Wer dort eine Zeile
 * ergänzt oder entfernt, verliert sonst unbemerkt HSTS oder die Content-Security-Policy.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const conf = readFileSync(path.join(import.meta.dirname, '..', '..', 'web', 'nginx.conf'), 'utf8').replace(/^\s*#.*$/gm, '');

/** location-Blöcke (Kopfzeile + Inhalt); die Konfiguration hat keine geschachtelten Blöcke in location */
const BODY = String.raw`\{((?:[^{}]|\{[^{}]*\})*)\}`; // ein Block, darin höchstens eine Ebene weiter (if { … })
const locations = [...conf.matchAll(new RegExp(String.raw`location\s+([^{]+?)\s*` + BODY, 'g'))].map((m) => ({ name: m[1].trim(), body: m[2] }));
const serverBody = conf.replace(new RegExp(String.raw`location\s+[^{]+` + BODY, 'g'), '');
// Werte in Anführungszeichen dürfen Semikolons enthalten (Content-Security-Policy)
const headers = (body) => [...body.matchAll(/add_header\s+([A-Za-z-]+)\s+((?:"[^"]*"|[^;"])+);/g)].map((m) => [m[1].toLowerCase(), m[2].trim().replace(/\s+always$/, '')]);
const names = (body) => headers(body).map(([n]) => n);
const spa = () => locations.find((l) => l.name === '/');

test('Weboberfläche: HSTS nur über den vorgeschalteten HTTPS-Proxy, nie über reines http', () => {
  assert.match(conf, /map\s+\$http_x_forwarded_proto\s+\$hsts\s*\{[^}]*https\s+"max-age=\d+";[^}]*default\s+"";/);
  assert.ok(names(serverBody).includes('strict-transport-security'), 'server-Block ohne HSTS');
});

test('Weboberfläche: Orte mit eigenem add_header wiederholen die Sicherheitsköpfe des server-Blocks', () => {
  const must = ['x-content-type-options', 'referrer-policy', 'strict-transport-security'];
  for (const l of locations) {
    const own = names(l.body);
    if (!own.length) continue; // erbt alles vom server-Block
    // SCORM-Rahmen: nosniff, Referrer und Schutz vor Einbettung setzt die API selbst (CSP sandbox) – hier zählt nur HSTS
    const need = l.name.startsWith('/api/lms/run') ? ['strict-transport-security'] : must;
    for (const h of need) assert.ok(own.includes(h), `location ${l.name}: ${h} fehlt (add_header erbt nicht!)`);
  }
  // Rahmen-Schutz überall außer dem SCORM-Rahmen (dort schottet die API per CSP sandbox ab)
  for (const l of locations) {
    if (l.name.startsWith('/api/lms/run') || !names(l.body).length) continue;
    assert.ok(names(l.body).includes('x-frame-options'), `location ${l.name}: X-Frame-Options fehlt`);
  }
  assert.match(serverBody, /X-Frame-Options DENY/);
});

test('Weboberfläche: strenge Content-Security-Policy für die App – ohne unsafe-inline/unsafe-eval bei Skripten', () => {
  const csp = headers(spa().body).find(([n]) => n === 'content-security-policy')?.[1].replace(/^"|"$/g, '');
  assert.ok(csp, 'location / ohne Content-Security-Policy');
  const dir = Object.fromEntries(csp.split(';').map((d) => d.trim()).filter(Boolean).map((d) => [d.split(/\s+/)[0], d.split(/\s+/).slice(1)]));
  assert.deepEqual(dir['default-src'], ["'self'"]);
  assert.ok(!dir['script-src'].some((v) => /^'unsafe-|\*|https?:|data:|blob:/.test(v)), `script-src zu offen: ${dir['script-src']}`);
  assert.deepEqual(dir['script-src'].filter((v) => v !== "'self'"), ["'wasm-unsafe-eval'"], 'nur WebAssembly (Barcode-Scanner) zusätzlich');
  assert.deepEqual(dir['connect-src'], ["'self'"], 'Anfragen der App nur an den eigenen Server');
  assert.deepEqual(dir['frame-ancestors'], ["'none'"]);
  assert.deepEqual(dir['base-uri'], ["'self'"]);
  assert.deepEqual(dir['form-action'], ["'self'"]);
  // gebraucht: Fotos/Unterschriften/PDF als blob:/data:, Kartenkacheln von frei wählbarer Adresse
  assert.ok(dir['img-src'].includes('blob:') && dir['img-src'].includes('data:'));
  assert.ok(dir['frame-src'].includes('blob:'), 'PDF-Vorschau');
});

test('Weboberfläche: die Content-Security-Policy gilt nur für die App, nicht für API und SCORM-Rahmen', () => {
  for (const l of locations) {
    if (l.name === '/') continue;
    assert.ok(!names(l.body).includes('content-security-policy'), `location ${l.name} darf keine eigene CSP der App erhalten`);
  }
  assert.ok(!names(serverBody).includes('content-security-policy'), 'im server-Block würde sie an die API vererbt');
});

test('Weboberfläche: öffentliche Webformulare der Automatisierungen sind begrenzt (Rate und Größe), auch unter der alten Adresse', () => {
  const hooks = locations.find((l) => l.name === '^~ /api/hooks/');
  const legacy = locations.find((l) => l.name === '^~ /prozesse/hook/');
  assert.ok(hooks && legacy, 'eigene Orte für /api/hooks/ und die frühere Adresse /prozesse/hook/');
  for (const l of [hooks, legacy]) {
    assert.match(l.body, /limit_req zone=kraken_hooks burst=\d+/, `${l.name}: limit_req fehlt`);
    assert.match(l.body, /limit_req_status 429/);
    assert.match(l.body, /client_max_body_size 64k/);
    assert.match(l.body, /proxy_pass http:\/\/api:3000;/, `${l.name}: leitet an die API weiter`);
  }
  // frühere Adresse landet beim Webformular mit demselben Namen
  assert.match(legacy.body, /rewrite \^\/prozesse\/hook\/\(\.\*\)\$ \/api\/hooks\/\$1 break;/);
  assert.match(conf, /limit_req_zone \$binary_remote_addr zone=kraken_hooks:\w+ rate=\d+r\/m/);
  // kein Prozess-Editor mehr hinter dem Web-Container
  assert.ok(!locations.some((l) => /^(= )?\/prozesse\/(auth|$)/.test(l.name)), 'keine Orte des früheren Editors');
  assert.doesNotMatch(conf, /nodered|kraken_editor/i);
});

const network = readFileSync(path.join(import.meta.dirname, '..', '..', 'web', 'kraken-network.conf'), 'utf8').replace(/^\s*#.*$/gm, '');

test('Netz-Datei: Client-Adresse nur von privaten Proxys', () => {
  assert.match(conf, /include \/etc\/nginx\/kraken\/network\.conf;/);
  const trusted = [...network.matchAll(/set_real_ip_from\s+([^;\s]+);/g)].map((m) => m[1]);
  assert.ok(trusted.length >= 4);
  const isPrivate = (c) => /^(127\.|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|::1|fc00:)/.test(c);
  assert.ok(trusted.every(isPrivate), `vertraute Proxys nur private Adressen: ${trusted}`);
  assert.match(network, /real_ip_header X-Forwarded-For;/);
  assert.match(network, /real_ip_recursive on;/);
  assert.doesNotMatch(network, /kraken_editor_net/, 'das Editor-Netz gibt es nicht mehr');
});

test('Start der Anmeldung über einen Verzeichnisdienst (öffentlich) ist je Adresse begrenzt, Rückkehr und Anbieterliste nicht', () => {
  const sso = locations.find((l) => l.name.startsWith('~ ^/api/auth/oidc/'));
  assert.ok(sso, 'eigener Ort für den Start');
  assert.match(sso.name, /\/start\$/, 'nur /start, nicht die Rückkehr (callback)');
  assert.match(sso.body, /limit_req zone=kraken_sso_start burst=\d+/);
  assert.match(sso.body, /limit_req_status 429/);
  assert.match(conf, /limit_req_zone \$binary_remote_addr zone=kraken_sso_start:\w+ rate=\d+r\/m/);
  assert.ok(!/limit_req /.test(locations.find((l) => l.name === '/api/').body), 'übrige API unbegrenzt');
});

test('Weboberfläche: Antworten werden komprimiert – API-JSON, Skripte, Stile; nirgends abgeschaltet (Audit P4)', () => {
  assert.match(serverBody, /^\s*gzip on;/m, 'gzip im server-Block (wird an alle location-Blöcke vererbt)');
  assert.match(serverBody, /^\s*gzip_proxied any;/m, 'auch hinter einem vorgeschalteten Proxy');
  assert.match(serverBody, /^\s*gzip_vary on;/m);
  const types = (/^\s*gzip_types\s+([^;]+);/m.exec(serverBody)?.[1] ?? '').split(/\s+/);
  for (const t of ['application/json', 'application/javascript', 'text/css', 'image/svg+xml', 'text/csv']) assert.ok(types.includes(t), `gzip_types ohne ${t}`);
  // bereits komprimierte Formate nicht noch einmal
  for (const t of types) assert.ok(!/^(image\/(png|jpeg|webp|gif)|application\/(pdf|zip|octet-stream))$/.test(t), `${t} ist schon komprimiert`);
  for (const l of locations) assert.doesNotMatch(l.body, /gzip\s+off/, `location ${l.name} schaltet gzip ab`);
});
