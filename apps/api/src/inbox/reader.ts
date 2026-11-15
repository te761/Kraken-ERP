/**
 * Belege lesen – alles lokal auf dem eigenen Server, keine fremden Dienste:
 *  - XML (XRechnung): direkt als E-Rechnung
 *  - PDF mit eingebetteter Rechnungs-XML (ZUGFeRD/Factur-X): E-Rechnung + Text
 *  - PDF mit Text: Text über PDFium (BSD/Apache, als WebAssembly über @hyzyla/pdfium, MIT)
 *  - gescanntes PDF oder Foto: Texterkennung mit Tesseract (Apache-2.0, tesseract.js) und deutschem Sprachmodell
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { Worker as Thread } from 'node:worker_threads';
import { PNG } from 'pngjs';
import { EInvoice, parseEInvoice } from './einvoice';
import { assertReadableImage } from './imageSize';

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
/** Text wird aus höchstens so vielen Seiten bzw. Zeichen gelesen (eine Rechnung hat selten mehr als ein paar Seiten) */
const MAX_TEXT_PAGES = 100;
const MAX_TEXT_CHARS = 1_000_000;
/** Seitenbild für die Texterkennung: höchstens so viele Pixel (eine als riesig angegebene Seite wird kleiner gerechnet) */
const MAX_RENDER_PIXELS = 60_000_000;
/** PDFs über dieser Größe werden nicht nach eingebetteten Dateien durchsucht (ZUGFeRD-PDFs sind klein; große sind Scans) */
const MAX_EMBEDDED_SCAN = 20 * 1024 * 1024;
/** Zeit und Speicher für die Suche nach der eingebetteten Rechnung; danach wird der Thread beendet */
const EMBEDDED_MAX_GROWTH = 1024 * 1024 * 1024;
const embeddedTimeout = () => Number(process.env.EMBEDDED_TIMEOUT_MS) || 20_000;
/** höchstens so lange darf die Erkennung an einem Dokument arbeiten */
const ocrTimeout = () => Number(process.env.OCR_TIMEOUT_MS) || 120_000;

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

/**
 * Sucht die Rechnungs-XML im PDF – in einem eigenen Thread mit Zeit- und Speichergrenze (siehe embedded.ts):
 * ein präpariertes PDF kann dort nur den Thread beenden, der Server läuft weiter. Wirft bei Fehler, Zeit- oder Speicherüberschreitung.
 */
export function embeddedInvoiceXml(pdf: Buffer): Promise<Buffer | null> {
  if (pdf.length > MAX_EMBEDDED_SCAN) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const thread = new Thread(path.join(__dirname, 'embeddedWorker.js'), {
      workerData: { pdf },
      resourceLimits: { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 64 },
    });
    const baseline = process.memoryUsage.rss();
    let done = false;
    const end = (settle: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(watch);
      void thread.terminate();
      settle();
    };
    const timer = setTimeout(() => end(() => reject(new Error('PDF-Anhänge lesen dauerte zu lange'))), embeddedTimeout());
    // Dekompressionsbomben wachsen schnell: Speicher des Servers beobachten, nicht nur die Zeit
    const watch = setInterval(() => process.memoryUsage.rss() - baseline > EMBEDDED_MAX_GROWTH && end(() => reject(new Error('PDF-Anhänge lesen braucht zu viel Speicher'))), 50);
    timer.unref();
    watch.unref();
    thread.on('message', (m: { ok: boolean; xml?: Uint8Array | null; error?: string }) => end(() => (m.ok ? resolve(m.xml ? Buffer.from(m.xml) : null) : reject(new Error(m.error ?? 'PDF nicht lesbar')))));
    thread.on('error', (e) => end(() => reject(e)));
    thread.on('exit', (code) => end(() => reject(new Error(`PDF-Thread beendet (${code})`))));
  });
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
    let chars = 0;
    for (let i = 0; i < Math.min(pages, MAX_TEXT_PAGES) && chars < MAX_TEXT_CHARS; i++) {
      const t = doc.getPage(i).getText();
      texts.push(t);
      chars += t.length;
    }
    const text = texts.join('\n\f\n').slice(0, MAX_TEXT_CHARS);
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
      const page = doc.getPage(i);
      // als riesig angegebene Seite (z. B. 14 400 × 14 400 pt): kleiner rechnen statt Gigabyte zu belegen
      const { originalWidth, originalHeight } = page.getOriginalSize();
      const scale = Math.min((opts.dpi ?? OCR_DPI) / 72, Math.sqrt(MAX_RENDER_PIXELS / Math.max(1, originalWidth * originalHeight)));
      const img = await page.render({
        scale,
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
    // Sprachmodell aus dem npm-Paket, kein Nachladen aus dem Internet.
    // errorHandler: tesseract.js meldet einen Fehler (z. B. „Bild nicht lesbar“) erst über das Versprechen und wirft ihn dann
    // zusätzlich noch einmal aus dem Ereignis – ohne eigenen Handler beendet das den ganzen Server (Absturz durch eine einzige E-Mail).
    const w = createWorker('deu', 1, { langPath: deu.langPath, gzip: true, cacheMethod: 'none', logger: () => undefined, errorHandler: () => undefined });
    worker = w;
    // Start gescheitert: nicht für immer merken, der nächste Aufruf versucht es neu
    w.catch(() => {
      if (worker === w) worker = null;
    });
  }
  return worker;
}

/** Erkennt Text auf Seitenbildern; eine Erkennung nach der anderen (Speicher), Worker wird nach 2 min Ruhe beendet. */
export function recognize(images: Buffer[]): Promise<{ text: string; confidence: number }> {
  const job = queue.then(async () => {
    // Größe aus dem Dateikopf prüfen, bevor etwas entpackt wird (Dekompressionsbomben, unbekannte Formate)
    for (const img of images) assertReadableImage(img);
    clearTimeout(idle);
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    try {
      const work = (async () => {
        const w = await ocrWorker();
        const texts: string[] = [];
        let conf = 0;
        for (const img of images) {
          // Nach der Zeitgrenze nie mehr an den (beendeten) Worker: tesseract.js wirft dann aus seinem Inneren einen Fehler, der
          // nirgends abgefangen werden kann und den ganzen Server beendet
          if (timedOut) throw new Error('Texterkennung abgebrochen: dauerte zu lange');
          const { data } = await w.recognize(img);
          texts.push(data.text);
          conf += data.confidence;
        }
        return { text: texts.join('\n\f\n'), confidence: images.length ? Math.round(conf / images.length) : 0 };
      })();
      work.catch(() => undefined);
      return await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error('Texterkennung abgebrochen: dauerte zu lange'));
          }, ocrTimeout());
        }),
      ]);
    } finally {
      clearTimeout(timer);
      // hängende Erkennung: Worker beenden, die nächste Datei bekommt einen frischen
      if (timedOut) await stopOcr().catch(() => undefined);
      else if (worker) {
        idle = setTimeout(() => void stopOcr(), 120_000);
        idle.unref();
      }
    }
  });
  queue = job.catch(() => undefined);
  return job;
}

export async function stopOcr() {
  const w = worker;
  worker = null;
  if (w) await (await w).terminate();
}
