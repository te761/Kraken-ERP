/** PDF-Text und Seitenbilder mit PDFium. Läuft in einem eigenen Thread (pdfWorker.ts); aufgerufen wird es über reader.ts. */
import { createRequire } from 'node:module';
import { PNG } from 'pngjs';

export type PdfJob = { data: Uint8Array } & ({ kind: 'text' } | { kind: 'render'; dpi: number; maxPages: number });
export interface PdfText {
  text: string;
  pages: number;
  needsOcr: boolean;
}

/** Text wird aus höchstens so vielen Seiten bzw. Zeichen gelesen (eine Rechnung hat selten mehr als ein paar Seiten) */
const MAX_TEXT_PAGES = 100;
const MAX_TEXT_CHARS = 1_000_000;
/** Seitenbild für die Texterkennung: höchstens so viele Pixel (eine als riesig angegebene Seite wird kleiner gerechnet) */
const MAX_RENDER_PIXELS = 60_000_000;
/** Arbeitsspeicher von PDFium: die Bibliothek selbst nähme bis zu 2 GB */
const MAX_PDFIUM_BYTES = 1024 * 1024 * 1024;

/** nur im Thread aufrufen: die Grenze gilt für alles WebAssembly dort */
export function limitPdfiumMemory() {
  const grow = WebAssembly.Memory.prototype.grow;
  WebAssembly.Memory.prototype.grow = function (pages) {
    if (this.buffer.byteLength + pages * 65536 > MAX_PDFIUM_BYTES) throw new RangeError('PDF braucht zu viel Speicher');
    return grow.call(this, pages);
  };
}

type Pdfium = Awaited<ReturnType<typeof import('@hyzyla/pdfium').PDFiumLibrary.init>>;
let pdfiumLib: Promise<Pdfium> | null = null;
function pdfium() {
  // CommonJS-Einstieg des Pakets (der Typ-Import oben ist nur für TypeScript)
  pdfiumLib ??= (createRequire(__filename)('@hyzyla/pdfium') as typeof import('@hyzyla/pdfium')).PDFiumLibrary.init();
  return pdfiumLib;
}

async function pdfText(data: Uint8Array): Promise<PdfText> {
  const lib = await pdfium();
  const doc = await lib.loadDocument(data);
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

/** Seiten als PNG */
async function renderPages(data: Uint8Array, dpi: number, maxPages: number): Promise<Uint8Array[]> {
  const lib = await pdfium();
  const doc = await lib.loadDocument(data);
  const images: Uint8Array[] = [];
  try {
    const pages = doc.getPageCount();
    for (let i = 0; i < Math.min(pages, maxPages); i++) {
      const page = doc.getPage(i);
      // als riesig angegebene Seite (z. B. 14 400 × 14 400 pt): kleiner rechnen statt Gigabyte zu belegen
      const { originalWidth, originalHeight } = page.getOriginalSize();
      const scale = Math.min(dpi / 72, Math.sqrt(MAX_RENDER_PIXELS / Math.max(1, originalWidth * originalHeight)));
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
      images.push(img.data);
    }
  } finally {
    doc.destroy();
  }
  return images;
}

export const runPdfJob = (job: PdfJob) => (job.kind === 'text' ? pdfText(job.data) : renderPages(job.data, job.dpi, job.maxPages));
