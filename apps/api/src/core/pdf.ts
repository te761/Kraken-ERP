import { htmlToText } from './html';
/**
 * PDF-Belege nach DIN 5008, Form B (pdfmake, MIT-Lizenz).
 *
 * Maße in Millimetern laut Norm: Briefkopf 45 mm, Anschriftfeld 85 × 45 mm ab 20 mm vom linken Rand,
 * Informationsblock ab 125 mm, Text ab 98,46 mm, Falzmarken bei 105 / 210 mm, Lochmarke bei 148,5 mm.
 * Später bauen Angebote, Aufträge und Rechnungen auf demselben Briefbogen auf.
 */
import type { Content, TDocumentDefinitions } from 'pdfmake/interfaces';
import { FieldDef, matchesCondition, ModelDef, resolveOptions } from './model';
import fs from 'node:fs';
import path from 'node:path';
import pdfmake = require('pdfmake');

// Barlow (OFL) wie in der Oberfläche, eingebettet – Pflicht für PDF/A (ZUGFeRD) und einheitliches Schriftbild
const FONT_DIR = path.join(__dirname, '..', '..', 'assets', 'fonts');
const BARLOW = { normal: 'Barlow-Regular.ttf', bold: 'Barlow-SemiBold.ttf', italics: 'Barlow-Italic.ttf', bolditalics: 'Barlow-SemiBoldItalic.ttf' };
const vfs = (pdfmake as unknown as { virtualfs: { writeFileSync(name: string, data: Buffer): void } }).virtualfs;
/** Schriften der Druckvorlagen: vollständige Dateien (auch ł, ş, č …), alle OFL */
export const FONTS: Record<string, { label: string; files: typeof BARLOW }> = {
  Barlow: { label: 'Barlow (Standard)', files: BARLOW },
  Lato: { label: 'Lato', files: { normal: 'Lato-Regular.ttf', bold: 'Lato-Bold.ttf', italics: 'Lato-Italic.ttf', bolditalics: 'Lato-BoldItalic.ttf' } },
  PTSerif: { label: 'PT Serif (mit Serifen)', files: { normal: 'PTSerif-Regular.ttf', bold: 'PTSerif-Bold.ttf', italics: 'PTSerif-Italic.ttf', bolditalics: 'PTSerif-BoldItalic.ttf' } },
};
for (const file of Object.values(FONTS).flatMap((f) => Object.values(f.files))) vfs.writeFileSync(file, fs.readFileSync(path.join(FONT_DIR, file)));
pdfmake.setFonts({
  ...Object.fromEntries(Object.entries(FONTS).map(([k, f]) => [k, f.files])),
  Helvetica: { normal: 'Helvetica', bold: 'Helvetica-Bold', italics: 'Helvetica-Oblique', bolditalics: 'Helvetica-BoldOblique' },
});
// Keine externen Dateien oder URLs nachladen – Belege enthalten nur, was wir hineingeben.
pdfmake.setUrlAccessPolicy(() => false);
const STANDARD_FONTS = ['Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique', 'Helvetica-BoldOblique'];
pdfmake.setLocalAccessPolicy((path) => STANDARD_FONTS.includes(path));

export const mm = (v: number) => (v * 72) / 25.4;
export const BRAND = '#1f7a7a';
export const GREY = '#5c6b6e';

type Row = Record<string, unknown> & { _display?: Record<string, unknown> };

export interface Company {
  name: string;
  street: string | null;
  zip: string | null;
  city: string | null;
  countryCode: string;
  email: string | null;
  phone: string | null;
  website: string | null;
  vatId: string | null;
  taxNumber: string | null;
  registerCourt: string | null;
  registerNumber: string | null;
  managingDirectors: string | null;
  iban: string | null;
  bic: string | null;
  bankName: string | null;
}

/** Briefbogen (Druckvorlage, core/printLayout.ts) */
export interface Design {
  /** Bild als Daten-URL */
  logo: string | null;
  logoPosition: 'left' | 'right';
  /** gewünschte Höhe in mm; begrenzt durch den Platz im Briefkopf */
  logoHeight: number;
  /** Farbe für Firmenname, Überschriften und Summen */
  accent: string;
  /** Balken am oberen Rand der ersten Seite, null = keiner */
  bar: string | null;
  font: string;
  showName: boolean;
  showAddress: boolean;
  headerText: string;
  footerText: string;
  footerContact: boolean;
  footerBank: boolean;
  foldMarks: boolean;
}
export const STANDARD_DESIGN: Design = {
  logo: null,
  logoPosition: 'right',
  logoHeight: 20,
  accent: BRAND,
  bar: '#6dc4c4',
  font: 'Barlow',
  showName: true,
  showAddress: true,
  headerText: '',
  footerText: '',
  footerContact: true,
  footerBank: true,
  foldMarks: true,
};

export interface Letter {
  design?: Design;
  company: Company;
  /** Zeilen im Anschriftfeld (leer = kein Empfänger). */
  recipient: string[];
  /** ohne Anschriftfeld: der Inhalt beginnt gleich unter dem Briefkopf, die Angaben stehen unter dem Titel */
  compact?: boolean;
  /** Informationsblock rechts: [Beschriftung, Wert]. */
  info: [string, string][];
  subject: string;
  body: Content[];
  /** ZUGFeRD/Factur-X: XML einbetten und als PDF/A-3b ausgeben */
  einvoice?: { xml: Buffer; fileName: string; conformance: string };
}

export const money = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' });
export const dateFmt = new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'Europe/Berlin' });
const dateTimeFmt = new Intl.DateTimeFormat('de-DE', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Berlin' });

export function formatIban(iban: string) {
  return iban.replace(/\s+/g, '').replace(/(.{4})/g, '$1 ').trim();
}

/** Wert als lesbarer Text in deutscher Schreibweise. */
export function textValue(f: FieldDef, key: string, row: Row): string {
  const v = row[key];
  if (v === null || v === undefined || v === '') return '';
  switch (f.type) {
    case 'money':
      return money.format(Number(v));
    case 'decimal':
      return Number(v).toLocaleString('de-DE', { maximumFractionDigits: 2 });
    case 'minutes': {
      const m = Math.abs(Math.round(Number(v)));
      return `${Number(v) < 0 ? '−' : ''}${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')} h`;
    }
    case 'bool':
      return v ? 'Ja' : 'Nein';
    case 'date': {
      const [y, m, d] = String(v).split('-').map(Number);
      return dateFmt.format(new Date(Date.UTC(y, m - 1, d, 12)));
    }
    case 'datetime':
      return dateTimeFmt.format(new Date(String(v)));
    case 'selection':
      return resolveOptions(f).find(([k]) => k === v)?.[1] ?? String(v);
    case 'multiselect':
      return (v as string[]).map((x) => resolveOptions(f).find(([k]) => k === x)?.[1] ?? x).join(', ');
    case 'many2one':
      return String(row._display?.[key] ?? `#${v}`);
    case 'many2many':
      return ((row._display?.[key] as { name: string }[]) ?? []).map((d) => d.name).join(', ');
    case 'password':
    case 'secret':
      return '';
    case 'json':
      return JSON.stringify(v);
    case 'html':
      return htmlToText(String(v));
    default:
      return key.toLowerCase().includes('iban') ? formatIban(String(v)) : String(v);
  }
}

const join = (parts: (string | null | undefined)[], sep = ' ') => parts.filter(Boolean).join(sep);

/** Name, Anschrift, Register, Geschäftsführung und Steuernummer stehen immer da (Pflichtangaben, § 35a GmbHG, § 14 UStG) */
function footer(c: Company, d: Design): Content {
  const col = (lines: (string | null | undefined)[]) => ({ stack: lines.filter(Boolean) as string[], width: '*' as const });
  return {
    margin: [mm(25), 0, mm(20), 0] as [number, number, number, number],
    columns: [
      col([c.name, c.street, join([c.zip, c.city])]),
      ...(d.footerContact ? [col([c.phone && `Tel. ${c.phone}`, c.email, c.website])] : []),
      ...(d.footerBank ? [col([c.bankName, c.iban && `IBAN ${formatIban(c.iban)}`, c.bic && `BIC ${c.bic}`])] : []),
      col([
        c.city && `Sitz ${c.city}`,
        join([c.registerCourt, c.registerNumber], ', '),
        c.managingDirectors && `Geschäftsführung: ${c.managingDirectors}`,
        c.vatId ? `USt-IdNr. ${c.vatId}` : c.taxNumber && `St.-Nr. ${c.taxNumber}`,
      ]),
    ],
    columnGap: mm(4),
    fontSize: 6.5,
    lineHeight: 1.2,
    color: GREY,
  };
}

/** Hausfarbe im fertig gebauten Inhalt durch die der Vorlage ersetzen – so gilt sie für jedes Schreiben, egal welcher Bereich es baut */
function recolor(node: unknown, accent: string): void {
  if (Array.isArray(node)) return node.forEach((n) => recolor(n, accent));
  if (!node || typeof node !== 'object' || Buffer.isBuffer(node)) return;
  const o = node as Record<string, unknown>;
  for (const [k, v] of Object.entries(o)) {
    if (v === BRAND) o[k] = accent;
    else if (k === 'hLineColor' && typeof v === 'function') {
      o[k] = (...args: unknown[]) => {
        const r = (v as (...a: unknown[]) => unknown)(...args);
        return r === BRAND ? accent : r;
      };
    } else recolor(v, accent);
  }
}

/** Kopf der ersten Seite: Logo, Firmenname, Anschrift, eigene Zeile. Bis 48 mm – darunter beginnt der Informationsblock. */
function letterhead(c: Company, d: Design): Content[] {
  const out: Content[] = [];
  if (d.bar) out.push({ canvas: [{ type: 'rect', x: 0, y: 0, w: mm(210), h: mm(3), color: d.bar }], absolutePosition: { x: 0, y: 0 } });
  if (d.logo) {
    const right = d.logoPosition === 'right';
    // rechts teilt sich das Logo den Platz mit Name und Anschrift
    const room = !right ? 35 : d.showName ? 13 : d.showAddress || d.headerText ? 20 : 35;
    const top = right ? 6 : 8;
    out.push({ image: d.logo, fit: [mm(right ? 65 : 90), mm(Math.min(d.logoHeight, room))], absolutePosition: { x: mm(right ? 125 : 25), y: mm(top) } });
  }
  if (d.showName) out.push({ text: c.name, fontSize: 16, bold: true, color: d.accent, absolutePosition: { x: mm(125), y: mm(20) } });
  const lines = [...(d.showAddress ? [c.street, join([c.zip, c.city])] : []), d.headerText].filter(Boolean);
  if (lines.length) out.push({ text: lines.join('\n'), fontSize: 8.5, color: GREY, absolutePosition: { x: mm(125), y: mm(28) } });
  return out;
}

export async function renderLetter(l: Letter): Promise<Buffer> {
  const c = l.company;
  const d = l.design ?? STANDARD_DESIGN;
  if (d.accent !== BRAND) recolor(l.body, d.accent);
  const senderLine = join([c.name, c.street, join([c.zip, c.city])], ', ');

  const doc: TDocumentDefinitions = {
    pageSize: 'A4',
    // Folgeseiten: Text ab 27 mm; Seite 1 schiebt den Text per Abstand auf 98,46 mm.
    pageMargins: [mm(25), mm(27), mm(20), mm(30)],
    info: { title: l.subject, author: c.name, creator: 'Kraken' },
    defaultStyle: { font: d.font, fontSize: 10, lineHeight: 1.2, color: '#1b2a2c' },
    background: (page) => {
      const marks = [
        // Falzmarken und Lochmarke
        { type: 'line' as const, x1: mm(4), y1: mm(105), x2: mm(9), y2: mm(105), lineWidth: 0.4, lineColor: GREY },
        { type: 'line' as const, x1: mm(4), y1: mm(148.5), x2: mm(11), y2: mm(148.5), lineWidth: 0.4, lineColor: GREY },
        { type: 'line' as const, x1: mm(4), y1: mm(210), x2: mm(9), y2: mm(210), lineWidth: 0.4, lineColor: GREY },
      ];
      const items: Content[] = d.foldMarks ? [{ canvas: marks, absolutePosition: { x: 0, y: 0 } }] : [];
      if (page === 1) {
        items.push(...letterhead(c, d));
        if (l.compact) return items;
        items.push(
          // Rücksendeangabe in der Zusatz- und Vermerkzone
          { text: senderLine, fontSize: 7, color: GREY, decoration: 'underline', absolutePosition: { x: mm(25), y: mm(57.5) } },
          { text: l.recipient.join('\n'), fontSize: 10, absolutePosition: { x: mm(25), y: mm(62.7) } },
          {
            table: {
              widths: [mm(27), mm(46)],
              body: l.info.map(([k, v]) => [{ text: k, color: GREY }, { text: v }]),
            },
            layout: 'noBorders',
            fontSize: 8.5,
            absolutePosition: { x: mm(125), y: mm(50) },
          },
        );
      }
      return items;
    },
    footer: (page, pages): Content => ({
      stack: [
        { text: `Seite ${page} von ${pages}`, alignment: 'right', fontSize: 7, color: GREY, margin: [0, 0, mm(20), mm(2)] },
        footer(c, d),
        ...(d.footerText ? [{ text: d.footerText, fontSize: 6.5, color: GREY, margin: [mm(25), mm(1.5), mm(20), 0] as [number, number, number, number] }] : []),
      ],
      margin: [0, mm(d.footerText ? 5 : 8), 0, 0],
    }),
    content: [
      { text: '', margin: [0, mm((l.compact ? 50 : 98.46) - 27), 0, 0] },
      { text: l.subject, bold: true, fontSize: l.compact ? 14 : 11, margin: [0, 0, 0, mm(l.compact ? 3 : 6)] },
      ...(l.compact && l.info.length
        ? [{ table: { widths: [mm(35), '*'], body: l.info.map(([k, v]) => [{ text: k, color: GREY }, { text: v }]) }, layout: 'noBorders', fontSize: 9, margin: [0, 0, 0, mm(4)] } as Content]
        : []),
      ...l.body,
    ],
    styles: {
      section: { bold: true, fontSize: 10, color: d.accent, margin: [0, mm(4), 0, mm(1.5)] },
    },
  };
  if (!l.einvoice) return pdfmake.createPdf(doc).getBuffer();

  // ZUGFeRD 2.3 / Factur-X: PDF/A-3b mit eingebetteter Rechnungs-XML (Beziehung „Alternative“) und XMP-Erweiterung
  Object.assign(doc, { version: '1.7', subset: 'PDF/A-3b', language: 'de-DE' });
  const out = pdfmake.createPdf(doc) as unknown as { pdfDocumentPromise: Promise<PdfKitDoc>; getBuffer(): Promise<Buffer> };
  const kit = await out.pdfDocumentPromise;
  kit.file(l.einvoice.xml, {
    name: l.einvoice.fileName,
    type: 'text/xml',
    relationship: 'Alternative',
    description: 'Rechnungsdaten (XRechnung, CII)',
    creationDate: new Date(),
    modifiedDate: new Date(),
  });
  kit.appendXML(facturXmp(l.einvoice.fileName, l.einvoice.conformance));
  return out.getBuffer();
}

interface PdfKitDoc {
  file(src: Buffer, options: Record<string, unknown>): void;
  appendXML(xml: string): void;
}

function facturXmp(fileName: string, conformance: string) {
  const prop = (name: string, description: string) =>
    `<rdf:li rdf:parseType="Resource"><pdfaProperty:name>${name}</pdfaProperty:name><pdfaProperty:valueType>Text</pdfaProperty:valueType><pdfaProperty:category>external</pdfaProperty:category><pdfaProperty:description>${description}</pdfaProperty:description></rdf:li>`;
  return `
        <rdf:Description xmlns:fx="urn:factur-x:pdfa:CrossIndustryDocument:invoice:1p0#" rdf:about="">
            <fx:DocumentType>INVOICE</fx:DocumentType>
            <fx:DocumentFileName>${fileName}</fx:DocumentFileName>
            <fx:Version>1.0</fx:Version>
            <fx:ConformanceLevel>${conformance}</fx:ConformanceLevel>
        </rdf:Description>
        <rdf:Description xmlns:pdfaExtension="http://www.aiim.org/pdfa/ns/extension/" xmlns:pdfaSchema="http://www.aiim.org/pdfa/ns/schema#" xmlns:pdfaProperty="http://www.aiim.org/pdfa/ns/property#" rdf:about="">
            <pdfaExtension:schemas><rdf:Bag><rdf:li rdf:parseType="Resource">
                <pdfaSchema:schema>Factur-X PDFA Extension Schema</pdfaSchema:schema>
                <pdfaSchema:namespaceURI>urn:factur-x:pdfa:CrossIndustryDocument:invoice:1p0#</pdfaSchema:namespaceURI>
                <pdfaSchema:prefix>fx</pdfaSchema:prefix>
                <pdfaSchema:property><rdf:Seq>
                    ${prop('DocumentFileName', 'name of the embedded XML invoice file')}
                    ${prop('DocumentType', 'INVOICE')}
                    ${prop('Version', 'The actual version of the Factur-X XML schema')}
                    ${prop('ConformanceLevel', 'The conformance level of the embedded Factur-X data')}
                </rdf:Seq></pdfaSchema:property>
            </rdf:li></rdf:Bag></pdfaExtension:schemas>
        </rdf:Description>
        `;
}

/** Stammdatenblatt: alle Felder eines Datensatzes nach Formularabschnitten, dazu untergeordnete Listen. */
export function recordSheet(
  def: ModelDef,
  row: Row,
  children: { key: string; def: ModelDef; inverse: string; rows: Row[] }[],
): Content[] {
  const out: Content[] = [];
  const groups = def.groups?.length ? def.groups : [{ key: '', label: '' }];
  const first = groups[0].key;
  for (const g of groups) {
    const fields = Object.entries(def.fields).filter(
      ([, f]) => (f.group ?? first) === g.key && !['one2many', 'password', 'secret'].includes(f.type) && !f.hidden && matchesCondition(f.showIf, row),
    );
    const pairs = fields.map(([k, f]) => [f.label, textValue(f, k, row)] as const).filter(([, v]) => v !== '');
    const sub = children.filter((c) => (def.fields[c.key]?.group ?? first) === g.key);
    if (!pairs.length && !sub.length) continue;
    const parts: Content[] = [];
    if (g.label) parts.push({ text: g.label, style: 'section' });
    if (pairs.length) {
      parts.push({
        table: { widths: [mm(55), '*'], body: pairs.map(([k, v]) => [{ text: k, color: GREY }, v]) },
        layout: 'noBorders',
      });
    }
    for (const c of sub) parts.push(childTable(c));
    // Kurze Abschnitte zusammenhalten, damit keine Überschrift allein am Seitenende steht.
    const lines = pairs.length + sub.reduce((n, c) => n + c.rows.length + 1, 0);
    out.push({ stack: parts, unbreakable: lines <= 25 });
  }
  return out;
}

function childTable(c: { def: ModelDef; inverse: string; rows: Row[] }): Content {
  const cols = Object.entries(c.def.fields)
    .filter(([k, f]) => f.list && !f.hidden && k !== c.inverse && !['one2many', 'many2many', 'password', 'secret'].includes(f.type))
    .slice(0, 4);
  if (!c.rows.length) return { text: '—', color: GREY };
  return {
    table: {
      headerRows: 1,
      widths: cols.map(() => '*'),
      body: [
        cols.map(([, f]) => ({ text: f.label, bold: true, fontSize: 8.5, color: GREY })),
        ...c.rows.map((r) => cols.map(([k, f]) => ({ text: textValue(f, k, r), fontSize: 9 }))),
      ],
    },
    layout: 'lightHorizontalLines',
  };
}

/** ISO-Datum (JJJJ-MM-TT) als TT.MM.JJJJ */
export function formatDate(v: unknown): string {
  if (!v) return '';
  const [y, m, d] = String(v).slice(0, 10).split('-').map(Number);
  return dateFmt.format(new Date(Date.UTC(y, m - 1, d, 12)));
}

/* ───────────── Etiketten mit QR-Code ───────────── */

export interface Label {
  /** Inhalt des QR-Codes, z. B. „LP-00012“ – der Scanner löst ihn wieder auf */
  code: string;
  title: string;
  subtitle?: string | null;
}

/**
 * Etikettenbogen A4 mit 3 × 8 Etiketten à 70 × 37 mm (gängiges Format, z. B. Zweckform 3474).
 * Jedes Etikett: QR-Code links, Name, Pfad und Code rechts – lesbar auch ohne Scanner.
 */
export function renderLabels(labels: Label[], opts: { skip?: number } = {}): Promise<Buffer> {
  const W = 70;
  const H = 37;
  const COLS = 3;
  const ROWS = 8;
  const TOP = (297 - ROWS * H) / 2;
  const content: Content[] = [];
  const PER_SHEET = COLS * ROWS;
  // leere Etiketten am Anfang eines angebrochenen Bogens: höchstens ein Bogen (0–23). Der Wert kommt vom Benutzer –
  // ungeprüft hätte z. B. 1e9 ein riesiges Array angelegt. Die Etiketten rücken nur um so viele Plätze weiter.
  const skip = Math.min(Math.max(Math.trunc(Number(opts.skip) || 0), 0), PER_SHEET - 1);
  labels.forEach((l, n) => {
    const i = n + skip;
    const slot = i % PER_SHEET;
    if (slot === 0 && i > 0) content.push({ text: '', pageBreak: 'before' });
    const x = (slot % COLS) * W;
    const y = TOP + Math.floor(slot / COLS) * H;
    content.push({ qr: l.code, fit: mm(27), margin: [0, 0, 0, 0], absolutePosition: { x: mm(x + 4), y: mm(y + 5) } } as Content);
    content.push({
      absolutePosition: { x: mm(x + 33), y: mm(y + 6) },
      // feste Spaltenbreite, damit lange Namen umbrechen statt ins Nachbaretikett zu laufen
      columns: [
        {
          width: mm(W - 36),
          stack: [
            { text: l.title, bold: true, fontSize: 11, lineHeight: 1.05 },
            ...(l.subtitle ? [{ text: l.subtitle, fontSize: 7.5, color: GREY, margin: [0, mm(1), 0, 0] }] : []),
            { text: l.code, fontSize: 9, margin: [0, mm(1.5), 0, 0], characterSpacing: 0.5 },
          ],
        },
      ],
    } as Content);
  });
  if (!content.length) content.push({ text: 'Keine Etiketten', margin: [mm(20), mm(20), 0, 0] });
  const doc: TDocumentDefinitions = {
    pageSize: 'A4',
    pageMargins: [0, 0, 0, 0],
    defaultStyle: { font: 'Barlow', fontSize: 9 },
    info: { title: 'Etiketten', creator: 'Kraken ERP' },
    content,
  };
  return pdfmake.createPdf(doc).getBuffer();
}

/** beliebiges pdfmake-Dokument (Schrift Barlow, ohne Nachladen von außen) */
export function renderPdfDoc(doc: TDocumentDefinitions): Promise<Buffer> {
  return pdfmake.createPdf({ ...doc, defaultStyle: { font: 'Barlow', fontSize: 10, lineHeight: 1.25, color: '#1b2a2c', ...doc.defaultStyle } }).getBuffer();
}
