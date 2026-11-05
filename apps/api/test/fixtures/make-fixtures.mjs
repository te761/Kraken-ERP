/**
 * Erzeugt Beispiel-Belege für die Tests des Rechnungseingangs (einmalig; die Dateien liegen im Repository):
 *   node test/fixtures/make-fixtures.mjs
 * - rechnung-text.pdf       PDF mit Text (Lieferant mit USt-IdNr., Bestellnummer)
 * - rechnung-scan.pdf       dieselbe Art Rechnung nur als Bild (Scan) → Texterkennung
 * - xrechnung-cii.xml       XRechnung (UN/CEFACT CII)
 * - xrechnung-ubl.xml       XRechnung (UBL) mit § 13b
 * - zugferd.pdf             PDF mit eingebetteter factur-x.xml
 * Platzhalter {{BE}} wird im Test durch die echte Bestellnummer ersetzt (bei XML); in PDFs steht BE-00001.
 */
import { createRequire } from 'node:module';
import { writeFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
const require = createRequire(import.meta.url);
const pdfmake = require('pdfmake');
const { PDFiumLibrary } = require('@hyzyla/pdfium');
const { PNG } = require('pngjs');
const { PDFDocument, AFRelationship } = require('pdf-lib');
const dir = path.dirname(new URL(import.meta.url).pathname);

pdfmake.setFonts({ Helvetica: { normal: 'Helvetica', bold: 'Helvetica-Bold', italics: 'Helvetica-Oblique', bolditalics: 'Helvetica-BoldOblique' } });
pdfmake.setUrlAccessPolicy(() => false);

function invoice({ number, date, order, lines, rc = false, sender = 'Westfalen Rohr & Armatur GmbH · Industriestraße 40 · 44379 Dortmund' }) {
  const net = lines.reduce((s, l) => s + l[1] * l[2], 0);
  const tax = rc ? 0 : Math.round(net * 19) / 100;
  const eur = (n) => n.toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return {
    pageSize: 'A4',
    pageMargins: [60, 50, 50, 50],
    defaultStyle: { font: 'Helvetica', fontSize: 10 },
    content: [
      { text: 'Westfalen Rohr & Armatur GmbH', fontSize: 18, bold: true },
      { text: sender, fontSize: 8, margin: [0, 2, 0, 24] },
      { text: 'Testfirma GmbH\nMusterweg 1\n12345 Musterstadt', margin: [0, 0, 0, 24] },
      { text: 'Rechnung', fontSize: 16, bold: true, margin: [0, 0, 0, 8] },
      { text: `Rechnungsnummer: ${number}\nRechnungsdatum: ${date}\nIhre Bestellung: ${order}\nKundennummer: 40211`, margin: [0, 0, 0, 14] },
      {
        table: {
          widths: ['*', 50, 70, 80],
          body: [
            [{ text: 'Artikel', bold: true }, { text: 'Menge', bold: true }, { text: 'Preis', bold: true }, { text: 'Betrag', bold: true }],
            ...lines.map(([d, q, p]) => [d, String(q), eur(p), eur(q * p)]),
          ],
        },
        layout: 'lightHorizontalLines',
      },
      { text: `Nettobetrag ${eur(net)} EUR`, alignment: 'right', margin: [0, 14, 0, 2] },
      rc ? { text: 'Steuerschuldnerschaft des Leistungsempfängers (§ 13b UStG)', alignment: 'right' } : { text: `zzgl. 19 % USt ${eur(tax)} EUR`, alignment: 'right' },
      { text: `Gesamtbetrag ${eur(net + tax)} EUR`, alignment: 'right', bold: true, margin: [0, 2, 0, 18] },
      { text: 'Zahlbar innerhalb von 14 Tagen ohne Abzug.', margin: [0, 0, 0, 30] },
      { text: 'Sparkasse Dortmund · IBAN DE89 3704 0044 0532 0130 00 · USt-IdNr. DE 811 234 567', fontSize: 8 },
    ],
  };
}

const textPdf = await pdfmake.createPdf(invoice({ number: 'WRA-2026-4711', date: '03.11.2026', order: 'BE-00001', lines: [['PE-Rohr da32 gelb', 100, 2.5], ['Anbohrarmatur da63/32', 2, 180]] })).getBuffer();
writeFileSync(path.join(dir, 'rechnung-text.pdf'), textPdf);

// Scan: Seite rendern (150 dpi, Graustufen-artig) und als Bild-PDF ohne Text speichern
const scanSrc = await pdfmake.createPdf(invoice({ number: 'WRA-2026-4799', date: '04.11.2026', order: 'BE-00001', lines: [['PE-Rohr da32 gelb', 40, 2.5]] })).getBuffer();
const lib = await PDFiumLibrary.init();
const doc = await lib.loadDocument(new Uint8Array(scanSrc));
const img = await doc.getPage(0).render({
  scale: 150 / 72,
  render: async ({ data, width, height }) => {
    const png = new PNG({ width, height });
    for (let i = 0; i < data.length; i += 4) {
      const g = Math.round((data[i] + data[i + 1] + data[i + 2]) / 3);
      png.data[i] = png.data[i + 1] = png.data[i + 2] = g;
      png.data[i + 3] = 255;
    }
    return PNG.sync.write(png);
  },
});
doc.destroy();
lib.destroy();
const scan = await PDFDocument.create();
const png = await scan.embedPng(img.data);
const page = scan.addPage([595.28, 841.89]);
page.drawImage(png, { x: 0, y: 0, width: 595.28, height: 841.89 });
writeFileSync(path.join(dir, 'rechnung-scan.pdf'), await scan.save());

// ZUGFeRD: Text-PDF + eingebettete factur-x.xml
const z = await PDFDocument.load(await pdfmake.createPdf(invoice({ number: 'WRA-2026-5000', date: '05.11.2026', order: 'BE-00001', lines: [['Anbohrarmatur da63/32', 1, 180]] })).getBuffer());
const ciiXml = readFileSync(path.join(dir, 'xrechnung-cii.xml'), 'utf8').replace('WRA-2026-4800', 'WRA-2026-5000');
await z.attach(Buffer.from(ciiXml), 'factur-x.xml', { mimeType: 'text/xml', description: 'Rechnungsdaten', afRelationship: AFRelationship.Alternative });
writeFileSync(path.join(dir, 'zugferd.pdf'), await z.save());
console.log('fertig');
