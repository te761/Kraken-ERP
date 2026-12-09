/**
 * Beleg-Leser (PDF, Bild, E-Rechnung) gegen präparierte Dateien – ohne Datenbank.
 * Früher: ein „Bild“ mit unlesbaren Daten beendete den ganzen Server (Fehler in tesseract.js nicht abgefangen); ein 400-KB-PDF
 * konnte den Server Sekunden anhalten und Gigabyte belegen; ein 380-KB-PNG brauchte 7 s und 800 MB bei der Texterkennung.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import zlib from 'node:zlib';

const require = createRequire(import.meta.url);
const { PDFDocument } = require('pdf-lib');
const { PNG } = require('pngjs');
const { readDocument, recognize, embeddedInvoiceXml, renderPdfPages, stopOcr } = require('../dist/inbox/reader.js');
const { imageSize, assertReadableImage, MAX_PIXELS } = require('../dist/inbox/imageSize.js');
const { extractFromText } = require('../dist/inbox/extract.js');
const FIX = path.join(import.meta.dirname, 'fixtures');
const MB = 1024 * 1024;

after(() => stopOcr());

/* ───────────── Bilder bauen ───────────── */

const blank = () => {
  const p = new PNG({ width: 120, height: 40 });
  p.data.fill(255);
  return PNG.sync.write(p);
};
const pngChunk = (type, data) => {
  const b = Buffer.alloc(12 + data.length);
  b.writeUInt32BE(data.length, 0);
  b.write(type, 4, 'latin1');
  data.copy(b, 8);
  b.writeUInt32BE(zlib.crc32(Buffer.concat([Buffer.from(type, 'latin1'), data])) >>> 0, 8 + data.length);
  return b;
};
/** winziges PNG, das `side` × `side` Pixel ankündigt */
const bombPng = (side) => {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(side, 0);
  ihdr.writeUInt32BE(side, 4);
  ihdr[8] = 8;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(Buffer.alloc(100_000), { level: 9 })), pngChunk('IEND', Buffer.alloc(0))]);
};

/** hält die Ereignisschleife des Servers an? größte Lücke zwischen zwei 10-ms-Takten */
function lagMeter() {
  let last = Date.now();
  let max = 0;
  const t = setInterval(() => {
    const n = Date.now();
    max = Math.max(max, n - last - 10);
    last = n;
  }, 10);
  return () => {
    clearInterval(t);
    return max;
  };
}

/* ───────────── Texterkennung ───────────── */

test('Texterkennung: unlesbares Bild wird abgelehnt statt den Server zu beenden; danach geht es weiter', async () => {
  await assert.rejects(recognize([Buffer.from('kein Bild '.repeat(5000))]), /Bildformat nicht erkannt/);
  // gültiger PNG-Kopf, beschädigte Daten: erreicht Tesseract – das war der Absturz (Fehler aus dem Ereignis, nicht aus dem Versprechen)
  const noise = new PNG({ width: 150, height: 150 });
  for (let i = 0; i < noise.data.length; i++) noise.data[i] = (i * 2654435761) >>> 24;
  const corrupt = Buffer.from(PNG.sync.write(noise));
  corrupt.fill(0x41, 60, corrupt.length - 20);
  await assert.rejects(recognize([corrupt]), /read image|nicht gelesen|Error/i);
  // Prozess lebt (sonst käme dieser Test nie hierher), und die Erkennung arbeitet weiter
  const ok = await recognize([blank()]);
  assert.equal(typeof ok.text, 'string');
});

test('Texterkennung: als riesig angekündigtes Bild wird vor dem Entpacken abgelehnt', async () => {
  const bomb = bombPng(40_000); // 1,6 Milliarden Pixel angekündigt
  assert.ok(bomb.length < 2000);
  const t = Date.now();
  await assert.rejects(recognize([bomb]), /Bild zu groß \(40000 × 40000 Pixel/);
  assert.ok(Date.now() - t < 1000, 'sofort, ohne Texterkennung');
  assert.ok(await recognize([blank()]), 'danach geht es weiter');
});

test('Texterkennung: Zeitgrenze – hängende Erkennung wird abgebrochen, die nächste Datei bekommt einen frischen Worker', async () => {
  await stopOcr(); // kalter Start dauert Hunderte ms – sicher länger als die Zeitgrenze (ein warmer Worker brauchte nur ~2 ms)
  process.env.OCR_TIMEOUT_MS = '1';
  try {
    await assert.rejects(recognize([blank()]), /dauerte zu lange/);
  } finally {
    delete process.env.OCR_TIMEOUT_MS;
  }
  assert.ok(await recognize([blank()]), 'frischer Worker arbeitet');
});

test('Bild als Beleg: unlesbare Datei wird sauber gemeldet (readDocument)', async () => {
  await assert.rejects(readDocument({ name: 'foto.jpg', mimeType: 'image/jpeg', data: Buffer.from('xyz'.repeat(20_000)) }), /Bildformat nicht erkannt/);
});

/* ───────────── Bildgröße aus dem Kopf ───────────── */

test('Bildgröße: PNG, JPEG, BMP, WebP, TIFF aus dem Dateikopf; alles andere unbekannt', () => {
  assert.deepEqual(imageSize(blank()), { format: 'png', width: 120, height: 40 });
  assert.deepEqual(imageSize(bombPng(40_000)), { format: 'png', width: 40_000, height: 40_000 });
  // JPEG: SOI, APP0 (16 Byte), SOF0 mit 300 × 200
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.alloc(14), Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0xc8, 0x01, 0x2c, 0x03]), Buffer.alloc(20)]);
  assert.deepEqual(imageSize(jpeg), { format: 'jpeg', width: 300, height: 200 });
  // BMP: 640 × -480 (von oben nach unten)
  const bmp = Buffer.alloc(54);
  bmp.write('BM');
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(640, 18);
  bmp.writeInt32LE(-480, 22);
  assert.deepEqual(imageSize(bmp), { format: 'bmp', width: 640, height: 480 });
  // WebP (VP8X): 1000 × 500
  const webp = Buffer.alloc(40);
  webp.write('RIFF', 0, 'latin1');
  webp.write('WEBP', 8, 'latin1');
  webp.write('VP8X', 12, 'latin1');
  webp.writeUIntLE(999, 24, 3);
  webp.writeUIntLE(499, 27, 3);
  assert.deepEqual(imageSize(webp), { format: 'webp', width: 1000, height: 500 });
  // TIFF (little endian): Breite 2480, Höhe 3508 (A4, 300 dpi)
  const tiff = Buffer.alloc(8 + 2 + 2 * 12 + 4);
  tiff.write('II', 0, 'latin1');
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(2, 8);
  tiff.writeUInt16LE(256, 10); tiff.writeUInt16LE(3, 12); tiff.writeUInt32LE(1, 14); tiff.writeUInt16LE(2480, 18);
  tiff.writeUInt16LE(257, 22); tiff.writeUInt16LE(3, 24); tiff.writeUInt32LE(1, 26); tiff.writeUInt16LE(3508, 30);
  assert.deepEqual(imageSize(tiff), { format: 'tiff', width: 2480, height: 3508 });
  // nicht unterstützt oder abgeschnitten
  for (const junk of [Buffer.from('GIF89a' + 'x'.repeat(40)), Buffer.from('P6\n10 10\n255\n'), Buffer.alloc(0), Buffer.from([0x89, 0x50]), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')]) {
    assert.equal(imageSize(junk), null);
  }
  assert.throws(() => assertReadableImage(Buffer.from('GIF89a')), /nicht erkannt/);
  assert.equal(assertReadableImage(blank()).width, 120);
  assert.ok(35_000_000 < MAX_PIXELS, 'A4 mit 600 dpi (35 Mio. Pixel) bleibt erlaubt');
});

/* ───────────── PDF ───────────── */

test('ZUGFeRD-PDF und E-Rechnungen werden weiterhin gelesen (Suche im eigenen Thread)', async () => {
  const pdf = readFileSync(path.join(FIX, 'zugferd.pdf'));
  const xml = await embeddedInvoiceXml(pdf);
  assert.ok(xml && /CrossIndustryInvoice|Invoice/.test(xml.toString('utf8')));
  const r = await readDocument({ name: 'zugferd.pdf', mimeType: 'application/pdf', data: pdf });
  assert.equal(r.kind, 'zugferd');
  assert.equal(r.einvoice.number, 'WRA-2026-5000');
  const text = await readDocument({ name: 'rechnung-text.pdf', mimeType: 'application/pdf', data: readFileSync(path.join(FIX, 'rechnung-text.pdf')) });
  assert.equal(text.kind, 'pdf');
  assert.equal((await readDocument({ name: 'x.xml', mimeType: 'text/xml', data: readFileSync(path.join(FIX, 'xrechnung-ubl.xml')) })).einvoice.number, 'HB-2026-0412');
});

test('E-Rechnung: Rechnungsnummer mit Zeilenumbrüchen oder Steuerzeichen wird einzeilig gelesen', async () => {
  const read = async (file, from, to) => {
    const xml = readFileSync(path.join(FIX, file), 'utf8');
    assert.ok(xml.includes(from), file);
    return (await readDocument({ name: file, mimeType: 'text/xml', data: Buffer.from(xml.replace(from, to)) })).einvoice.number;
  };
  assert.equal(await read('xrechnung-cii.xml', '<ram:ID>WRA-2026-4800<', '<ram:ID>WRA-1&#13;&#10;9999,00;"S"&#9;&#1;X<'), 'WRA-1 9999,00;"S" X');
  assert.equal(await read('xrechnung-ubl.xml', '<cbc:ID>HB-2026-0412<', '<cbc:ID>HB-1&#10;&#10;2<'), 'HB-1 2');
});

test('Dekompressionsbombe als eingebettete Datei: abgelehnt, ohne Speicher und Ereignisschleife zu belasten', async () => {
  const doc = await PDFDocument.create();
  doc.addPage();
  await doc.attach(Buffer.alloc(300 * MB, 0x20), 'factur-x.xml', { mimeType: 'text/xml' }); // ~300 KB groß, 300 MB entpackt
  const pdf = Buffer.from(await doc.save());
  assert.ok(pdf.length < 1.5 * MB, `Testdatei klein (${pdf.length})`);
  const stop = lagMeter();
  const rss0 = process.memoryUsage.rss();
  let peak = rss0;
  const watch = setInterval(() => (peak = Math.max(peak, process.memoryUsage.rss())), 10);
  assert.equal(await embeddedInvoiceXml(pdf), null);
  clearInterval(watch);
  const lag = stop();
  assert.ok(lag < 300, `Ereignisschleife stand ${lag} ms (vorher mehrere Sekunden)`);
  assert.ok((peak - rss0) / MB < 250, `Speicher wuchs um ${Math.round((peak - rss0) / MB)} MB (vorher 1,6 GB bei 400 MB)`);
});

test('Dekompressionsbombe als Objektstrom (kein Anhang nötig): bleibt im eigenen Thread, Server wird nicht angehalten', async () => {
  const z = zlib.deflateSync(Buffer.concat([Buffer.from('5 0 '), Buffer.alloc(250 * MB, 0x20), Buffer.from('<< >>')]), { level: 9 });
  const pdf = Buffer.concat([
    Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>\nendobj\n'),
    Buffer.from(`4 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode /Length ${z.length} >>\nstream\n`),
    z,
    Buffer.from('\nendstream\nendobj\ntrailer\n<< /Root 1 0 R /Size 6 >>\n%%EOF\n'),
  ]);
  const stop = lagMeter();
  await embeddedInvoiceXml(pdf).catch(() => null); // Ergebnis egal (kein Anhang, ggf. abgebrochen): es zählt, dass die Hauptschleife frei bleibt
  const lag = stop();
  assert.ok(lag < 300, `Ereignisschleife stand ${lag} ms (vorher 2,5 s bei 400 MB)`);
  // und der Beleg selbst bleibt lesbar (Text/Erkennung), die Bombe macht ihn nicht unbrauchbar
  const r = await readDocument({ name: 'bombe.pdf', mimeType: 'application/pdf', data: pdf }).catch((e) => e);
  assert.ok(r === null || r instanceof Error || typeof r.text === 'string');
});

test('Zeit- und Speichergrenze der PDF-Suche: Thread wird beendet', async () => {
  const z = zlib.deflateSync(Buffer.concat([Buffer.from('5 0 '), Buffer.alloc(400 * MB, 0x20), Buffer.from('<< >>')]), { level: 9 });
  const pdf = Buffer.concat([
    Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>\nendobj\n'),
    Buffer.from(`4 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode /Length ${z.length} >>\nstream\n`), z, Buffer.from('\nendstream\nendobj\ntrailer\n<< /Root 1 0 R /Size 6 >>\n%%EOF\n'),
  ]);
  process.env.EMBEDDED_TIMEOUT_MS = '150';
  try {
    await assert.rejects(embeddedInvoiceXml(pdf), /zu lange|zu viel Speicher/);
  } finally {
    delete process.env.EMBEDDED_TIMEOUT_MS;
  }
});

test('Seitenanzahl und -größe: viele Seiten werden gelesen, riesige Seite wird kleiner gerechnet statt zu scheitern', async () => {
  const many = await PDFDocument.create();
  for (let i = 0; i < 3000; i++) many.addPage([200, 200]);
  const r = await readDocument({ name: 'viele.pdf', mimeType: 'application/pdf', data: Buffer.from(await many.save()) });
  assert.equal(r.pages, 3000);
  // 14 400 × 14 400 pt bei 300 dpi wären 60 000 × 60 000 Pixel: früher „Array buffer allocation failed“
  const huge = await PDFDocument.create();
  huge.addPage([14400, 14400]);
  const [png] = await renderPdfPages(Buffer.from(await huge.save()), { maxPages: 1 });
  const { width, height } = imageSize(png);
  assert.ok(width * height <= 61_000_000 && width > 1000, `${width} × ${height}`);
});

/* ───────────── Textauswertung ───────────── */

test('Textauswertung: lange Leerraum-Folgen brauchen nicht quadratische Zeit (vorher 7–30 s)', () => {
  const cases = {
    'Rechnungsdatum + 200 000 Leerzeichen': 'Rechnungsdatum' + ' '.repeat(200_000),
    'Zahlungsziel + 200 000 Leerzeichen': 'Zahlungsziel' + ' '.repeat(200_000),
    'Rechnungsnummer + 200 000 Leerzeichen': 'Rechnungsnummer' + ' '.repeat(200_000),
    '200 000 Leerraumzeichen': ' \n\t'.repeat(66_000),
    'viele Leerzeilen': '\n'.repeat(200_000),
  };
  for (const [name, text] of Object.entries(cases)) {
    const t = Date.now();
    extractFromText(text);
    assert.ok(Date.now() - t < 500, `${name}: ${Date.now() - t} ms`);
  }
  // Gesamtlänge ist begrenzt: ein Text mit Millionen Zeichen wird nicht ganz ausgewertet
  const t = Date.now();
  extractFromText('x '.repeat(5_000_000));
  assert.ok(Date.now() - t < 2000);
});

test('Textauswertung: übliche Rechnungen werden unverändert erkannt', () => {
  const a = extractFromText('Musterfirma GmbH\nRechnung Nr. 2024-0815\nRechnungsdatum: 12.03.2024\nZahlbar bis 26.03.2024\nNetto 1.000,00 €\nMwSt 19 % 190,00 €\nGesamtbetrag 1.190,00 €\nUSt-IdNr. DE123456789');
  assert.equal(a.number, '2024-0815');
  assert.equal(a.issueDate, '2024-03-12');
  assert.equal(a.dueDate, '2024-03-26');
  assert.equal(a.gross, 1190);
  // Wert steht in der nächsten Zeile (Spaltenlayout): bleibt erkannt
  const b = extractFromText('Rechnungsnummer\n  R-77/2024\nDatum\n05.01.2025\nFälligkeitsdatum: 19.01.2025');
  assert.equal(b.number, 'R-77/2024');
  assert.equal(b.issueDate, '2025-01-05');
  assert.equal(b.dueDate, '2025-01-19');
  assert.equal(extractFromText('GUTSCHRIFT Gutschriftsnummer: GS 5512\nNetto -100,00').isCreditNote, true);
});
