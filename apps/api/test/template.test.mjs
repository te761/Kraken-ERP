/**
 * Platzhalter der Automatisierungen (automation/template.ts), ohne Datenbank: Felder vom Typ „html“ werden zu reinem Text –
 * mit dem Zerleger aus core/html.ts statt Suchmustern (CodeQL: doppeltes Auflösen, unvollständiges Entfernen von Tags).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const req = createRequire(import.meta.url);
const { readable } = req('../dist/automation/template.js');
const html = { label: 'Text', type: 'html' };

test('html: Absätze und Umbrüche als Zeilen, Zeichenreferenzen genau einmal aufgelöst', () => {
  assert.equal(readable(html, '<p>Eins &amp; zwei</p><p>Drei<br>Vier</p>'), 'Eins & zwei\nDrei\nVier');
  assert.equal(readable(html, '<p>A &amp;lt; B</p>'), 'A &lt; B');
  assert.equal(readable(html, '<p>1&nbsp;m</p>'), '1 m');
});

test('html: keine Reste von Tags, Skripte fallen weg', () => {
  const out = readable(html, '<scr<script>ipt>alert(1)</script><p>ok</p>');
  assert.doesNotMatch(out, /<script/i);
  assert.match(out, /ok$/);
  assert.equal(readable(html, '<p>vor</p><script>alert(1)</script><p>nach</p>'), 'vor\nnach');
});
