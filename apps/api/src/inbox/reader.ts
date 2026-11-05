/**
 * Belege lesen – alles lokal auf dem eigenen Server, keine fremden Dienste:
 *  - XML (XRechnung): direkt als E-Rechnung
 *  - PDF mit eingebetteter Rechnungs-XML (ZUGFeRD/Factur-X): E-Rechnung + Text
 *  - PDF mit Text: Text über PDFium (BSD/Apache, als WebAssembly über @hyzyla/pdfium, MIT)
 *  - gescanntes PDF oder Foto: Texterkennung mit Tesseract (Apache-2.0, tesseract.js) und deutschem Sprachmodell
 */
import { createRequire } from 'node:module';
import { decodePDFRawStream, PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFString, PDFHexString } from 'pdf-lib';
import { PNG } from 'pngjs';
import { EInvoice, parseEInvoice } from './einvoice';

export interface DocumentFile {
  name: string;
  mimeType: string;
  data: Buffer;
}

export interface ReadResult {
  kind: 'xrechnung' | 'zugferd' | 'pdf' | 'ocr';
  text: string;
  einvoice: EInvoice | null;
  /** nur bei Texterkennung: mittlere Sicherheit 0–100 */
  confidence: number | null;
  pages: number;
}

const MAX_OCR_PAGES = 5;
const OCR_DPI = 300;

export const isPdf = (f: DocumentFile) => f.data.subarray(0, 5).toString('latin1') === '%PDF-';
export const isXml = (f: DocumentFile) => /\.xml$/i.test(f.name) || /xml/.test(f.mimeType) || /^\s*(﻿)?<\?xml/.test(f.data.subarray(0, 100).toString('utf8'));
export const isImage = (f: DocumentFile) => /^image\/(png|jpe?g|bmp|tiff?|webp)$/i.test(f.mimeType) || /\.(png|jpe?g|bmp|tiff?|webp)$/i.test(f.name);

/** Liest einen Beleg; null, wenn es offensichtlich keiner ist (z. B. XML ohne Rechnung). */
export async function readDocument(f: DocumentFile): Promise<ReadResult | null> {
  if (isXml(f)) {
    const einvoice = parseEInvoice(f.data);
    return einvoice ? { kind: 'xrechnung', text: f.data.toString('utf8'), einvoice, confidence: null, pages: 0 } : null;
  }
  if (isPdf(f)) {
    const xml = await embeddedInvoiceXml(f.data).catch(() => null);
    const einvoice = xml ? parseEInvoice(xml) : null;
    const { text, pages, needsOcr } = await pdfText(f.data);
    if (einvoice) return { kind: 'zugferd', text, einvoice, confidence: null, pages };
    if (!needsOcr) return { kind: 'pdf', text, einvoice: null, confidence: null, pages };
    const ocr = await ocrPdf(f.data, pages);
    return { kind: 'ocr', text: ocr.text, einvoice: null, confidence: ocr.confidence, pages };
  }
  if (isImage(f)) {
    const ocr = await recognize([f.data]);
    return { kind: 'ocr', text: ocr.text, einvoice: null, confidence: ocr.confidence, pages: 1 };
  }
  return null;
}

/* ───────────── ZUGFeRD: eingebettete XML ───────────── */

const INVOICE_XML = /^(factur-x|zugferd-invoice|xrechnung|order-x)\.xml$/i;

/** Sucht in den eingebetteten Dateien des PDFs nach der Rechnungs-XML (Name-Tree „EmbeddedFiles“ und /AF). */
export async function embeddedInvoiceXml(pdf: Buffer): Promise<Buffer | null> {
  const doc = await PDFDocument.load(pdf, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false });
  const ctx = doc.context;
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
  for (const f of files) {
    if (!INVOICE_XML.test(f.name) && !/\.xml$/i.test(f.name)) continue;
    const data = Buffer.from(decodePDFRawStream(f.stream as PDFRawStream).decode());
    if (parseEInvoice(data)) return data;
  }
  void ctx;
  return null;
}

/* ───────────── PDF-Text und Seitenbilder (PDFium) ───────────── */

type Pdfium = Awaited<ReturnType<typeof import('@hyzyla/pdfium').PDFiumLibrary.init>>;
let pdfiumLib: Promise<Pdfium> | null = null;
function pdfium() {
  // CommonJS-Einstieg des Pakets (der Typ-Import oben ist nur für TypeScript)
  pdfiumLib ??= (createRequire(__filename)('@hyzyla/pdfium') as typeof import('@hyzyla/pdfium')).PDFiumLibrary.init();
  return pdfiumLib;
}

async function pdfText(data: Buffer) {
  const lib = await pdfium();
  const doc = await lib.loadDocument(new Uint8Array(data));
  try {
    const pages = doc.getPageCount();
    const texts: string[] = [];
    for (let i = 0; i < pages; i++) texts.push(doc.getPage(i).getText());
    const text = texts.join('\n\f\n');
    // Scan: kaum lesbare Zeichen auf den Seiten
    const meaningful = text.replace(/[^\p{L}\p{N}]/gu, '').length;
    return { text, pages, needsOcr: meaningful < 40 * Math.min(pages, 2) };
  } finally {
    doc.destroy();
  }
}

/** Seiten eines PDFs als PNG (z. B. für die Texterkennung oder die Vorschau) */
export async function renderPdfPages(data: Buffer, opts: { dpi?: number; maxPages?: number } = {}): Promise<Buffer[]> {
  const lib = await pdfium();
  const doc = await lib.loadDocument(new Uint8Array(data));
  const images: Buffer[] = [];
  try {
    const pages = doc.getPageCount();
    for (let i = 0; i < Math.min(pages, opts.maxPages ?? MAX_OCR_PAGES); i++) {
      const img = await doc.getPage(i).render({
        scale: (opts.dpi ?? OCR_DPI) / 72,
        // die Bibliothek liefert die Pixel schon als RGBA
        render: async ({ data: rgba, width, height }) => {
          const png = new PNG({ width, height });
          for (let p = 0; p < rgba.length; p += 4) {
            png.data[p] = rgba[p];
            png.data[p + 1] = rgba[p + 1];
            png.data[p + 2] = rgba[p + 2];
            png.data[p + 3] = 255;
          }
          return PNG.sync.write(png);
        },
      });
      images.push(Buffer.from(img.data));
    }
  } finally {
    doc.destroy();
  }
  return images;
}

async function ocrPdf(data: Buffer, pages: number) {
  return recognize(await renderPdfPages(data, { maxPages: Math.min(pages, MAX_OCR_PAGES) }));
}

/* ───────────── Texterkennung (Tesseract, deutsch) ───────────── */

type Worker = Awaited<ReturnType<typeof import('tesseract.js').createWorker>>;
let worker: Promise<Worker> | null = null;
let idle: NodeJS.Timeout | undefined;
let queue: Promise<unknown> = Promise.resolve();

function ocrWorker() {
  if (!worker) {
    const req = createRequire(__filename);
    const { createWorker } = req('tesseract.js') as typeof import('tesseract.js');
    const deu = req('@tesseract.js-data/deu') as { langPath: string };
    // Sprachmodell aus dem npm-Paket, kein Nachladen aus dem Internet
    worker = createWorker('deu', 1, { langPath: deu.langPath, gzip: true, cacheMethod: 'none', logger: () => undefined });
  }
  return worker;
}

/** Erkennt Text auf Seitenbildern; eine Erkennung nach der anderen (Speicher), Worker wird nach 2 min Ruhe beendet. */
export function recognize(images: Buffer[]): Promise<{ text: string; confidence: number }> {
  const job = queue.then(async () => {
    clearTimeout(idle);
    const w = await ocrWorker();
    const texts: string[] = [];
    let conf = 0;
    for (const img of images) {
      const { data } = await w.recognize(img);
      texts.push(data.text);
      conf += data.confidence;
    }
    idle = setTimeout(() => void stopOcr(), 120_000);
    idle.unref();
    return { text: texts.join('\n\f\n'), confidence: images.length ? Math.round(conf / images.length) : 0 };
  });
  queue = job.catch(() => undefined);
  return job;
}

export async function stopOcr() {
  const w = worker;
  worker = null;
  if (w) await (await w).terminate();
}
