/**
 * Rechnungs-XML in einem PDF finden (ZUGFeRD/Factur-X). Läuft in einem eigenen Thread (embeddedWorker.ts), weil pdf-lib das PDF
 * beim Laden vollständig einliest und dabei jeden Datenstrom ohne Obergrenze entpackt – auch Objektströme: ein 400-KB-PDF kann so
 * mehrere Sekunden den ganzen Server anhalten und Gigabyte belegen („Dekompressionsbombe“).
 */
import { inflateSync } from 'node:zlib';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFString } from 'pdf-lib';
import { parseEInvoice } from './einvoice';

/** größte erlaubte Rechnungs-XML nach dem Entpacken (übliche sind unter 1 MB) */
export const MAX_EMBEDDED_XML = 20 * 1024 * 1024;

const INVOICE_XML = /^(factur-x|zugferd-invoice|xrechnung|order-x)\.xml$/i;

/** Inhalt eines eingebetteten Datenstroms – nur unverschlüsselt oder mit FlateDecode, höchstens MAX_EMBEDDED_XML Byte; sonst null */
export function boundedStreamBytes(stream: PDFRawStream, max = MAX_EMBEDDED_XML): Buffer | null {
  const filter = stream.dict.lookup(PDFName.of('Filter'));
  const names = filter instanceof PDFName ? [filter.asString()] : filter instanceof PDFArray ? filter.asArray().map((n) => (n instanceof PDFName ? n.asString() : '?')) : [];
  // Vorhersage-Verfahren (Predictor > 1) kennen wir hier nicht – solche Dateien lassen wir aus
  const parms = stream.dict.lookup(PDFName.of('DecodeParms')) ?? stream.dict.lookup(PDFName.of('DP'));
  if (parms instanceof PDFDict) {
    const predictor = parms.lookup(PDFName.of('Predictor'));
    if (predictor instanceof PDFNumber && predictor.asNumber() > 1) return null;
  } else if (parms) return null;
  const raw = stream.getContents();
  if (!names.length) return raw.length <= max ? Buffer.from(raw) : null;
  if (names.length === 1 && (names[0] === '/FlateDecode' || names[0] === '/Fl')) {
    try {
      return inflateSync(raw, { maxOutputLength: max });
    } catch {
      return null; // zu groß oder beschädigt
    }
  }
  return null;
}

/** Sucht in den eingebetteten Dateien des PDFs nach der Rechnungs-XML (Name-Tree „EmbeddedFiles“ und /AF). */
export async function findEmbeddedInvoiceXml(pdf: Buffer): Promise<Buffer | null> {
  const doc = await PDFDocument.load(pdf, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false });
  const specs: PDFDict[] = [];
  const walk = (node: PDFDict | undefined, depth = 0) => {
    if (!node || depth > 10) return;
    const names = node.lookupMaybe(PDFName.of('Names'), PDFArray);
    if (names) for (let i = 1; i < names.size(); i += 2) {
      const spec = names.lookup(i);
      if (spec instanceof PDFDict) specs.push(spec);
    }
    const kids = node.lookupMaybe(PDFName.of('Kids'), PDFArray);
    if (kids) for (let i = 0; i < kids.size(); i++) walk(kids.lookup(i) as PDFDict, depth + 1);
  };
  const namesDict = doc.catalog.lookupMaybe(PDFName.of('Names'), PDFDict);
  walk(namesDict?.lookupMaybe(PDFName.of('EmbeddedFiles'), PDFDict));
  const af = doc.catalog.lookupMaybe(PDFName.of('AF'), PDFArray);
  if (af) for (let i = 0; i < af.size(); i++) {
    const spec = af.lookup(i);
    if (spec instanceof PDFDict) specs.push(spec);
  }
  const files = specs
    .map((spec) => {
      const nameObj = spec.lookup(PDFName.of('UF')) ?? spec.lookup(PDFName.of('F'));
      const name = nameObj instanceof PDFString || nameObj instanceof PDFHexString ? nameObj.decodeText() : '';
      const ef = spec.lookupMaybe(PDFName.of('EF'), PDFDict);
      const stream = ef?.lookup(PDFName.of('F')) ?? ef?.lookup(PDFName.of('UF'));
      return { name, stream };
    })
    .filter((x) => x.stream instanceof PDFRawStream);
  // bekannte Namen zuerst, dann jede XML
  files.sort((a, b) => Number(INVOICE_XML.test(b.name)) - Number(INVOICE_XML.test(a.name)));
  for (const f of files.slice(0, 20)) {
    if (!INVOICE_XML.test(f.name) && !/\.xml$/i.test(f.name)) continue;
    const data = boundedStreamBytes(f.stream as PDFRawStream);
    if (data && parseEInvoice(data)) return data;
  }
  return null;
}
