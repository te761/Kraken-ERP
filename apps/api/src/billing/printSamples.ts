/** Beispielbelege für die Vorschau der Druckvorlagen: erfundene Daten, gebaut mit denselben Funktionen wie die echten Belege. */
import type { companies } from '../db/schema';
import type { FieldDef } from '../core/model';
import { resolveOptions } from '../core/model';
import { DOCUMENTS, type DocKind, type ResolvedDoc } from '../core/printLayout';
import { getModel } from '../core/registry';
import { buildPurchase, type LoadedPurchase } from '../models/purchase';
import { buildOrder, invoiceDocument, type Loaded, type LoadedOrder } from './invoicing';

const PARTNER = { name: 'Beispielkunde GmbH', street: 'Beispielweg 12', street2: null, zip: '12345', city: 'Musterstadt', isCompany: true, parentId: null, debitorNumber: 10042, creditorNumber: 70015, ref: 'KD-4711', reverseCharge: false };
const LINES = [
  { code: 'A-100', description: 'Leitungen verlegen, einschließlich Befestigung und Kleinmaterial', quantity: '48', uom: 'm', unitPrice: '64.50', discount: '0', subtotal: '3096.00' },
  { code: 'A-220', description: 'Gerät liefern und montieren', quantity: '3', uom: 'Stk', unitPrice: '780.00', discount: '5', subtotal: '2223.00' },
  { code: 'A-310', description: 'Oberfläche ausbessern und reinigen', quantity: '22.5', uom: 'm²', unitPrice: '58.00', discount: '0', subtotal: '1305.00' },
];
const NET = '6624.00';
const TOTAL = '7882.56';

function sampleValue(f: FieldDef): unknown {
  switch (f.type) {
    case 'int':
    case 'decimal':
      return 12;
    case 'money':
      return 125.5;
    case 'minutes':
      return 90;
    case 'bool':
      return true;
    case 'date':
      return '2026-03-16';
    case 'datetime':
      return '2026-03-16T09:00:00Z';
    case 'selection':
      return resolveOptions(f)[0]?.[0];
    case 'multiselect':
      return resolveOptions(f).slice(0, 1).map(([k]) => k);
    default:
      return 'Beispiel';
  }
}
const sampleCustom = (model: string) =>
  Object.fromEntries(
    Object.values(getModel(model)?.fields ?? {})
      .filter((f) => f.custom && f.type !== 'many2one')
      .map((f) => [f.custom!, sampleValue(f)]),
  );

export function sampleDocument(kind: DocKind, company: typeof companies.$inferSelect, layout: ResolvedDoc) {
  const custom = sampleCustom(DOCUMENTS[kind].lineModel);
  const lines = LINES.map(({ uom, code, ...l }, i) => ({ uom, code, l: { id: i + 1, ...l, taxRate: '19', displayType: 'item', optional: false, longText: null, gaeb: null, position: null, custom } }));
  const head = { id: 0, companyId: company.id, custom: sampleCustom(DOCUMENTS[kind].model), customerRef: 'BE-2026-118', frameOrderRef: null, amountUntaxed: NET };
  const project = { name: 'Umbau Musterstraße' };
  if (kind === 'invoice') {
    const inv = {
      ...head, number: 'RE-2026-0042', state: 'posted', kind: 'invoice', invoiceType: 'standard', invoiceDate: '2026-03-20', dueDate: '2026-04-19', serviceStart: '2026-03-02', serviceEnd: '2026-03-16',
      reverseCharge: false, amountTotal: TOTAL, paymentTermDays: 30, paymentMethod: 'transfer', introText: 'für die Arbeiten am Projekt {projekt} berechnen wir Ihnen:', footerText: 'Vielen Dank für die gute Zusammenarbeit.',
    };
    return invoiceDocument({ inv, lines, partner: PARTNER, company, order: { number: 'AU-00017', name: project.name }, project, reversed: undefined, taxNoteTexts: [] } as unknown as Loaded, layout);
  }
  if (kind === 'purchase') {
    const o = { ...head, number: 'BE-00023', state: 'ordered', date: '2026-03-20', expectedDate: '2026-04-02', notes: 'Anlieferung bitte bis 10 Uhr.' };
    return buildPurchase({ o, partner: { ...PARTNER, name: 'Großhandel Beispiel KG' }, lines, loc: { name: 'Hauptlager' } } as unknown as LoadedPurchase, layout);
  }
  const quote = kind === 'quote';
  const o = { ...head, number: quote ? 'AN-00031' : 'AU-00017', name: project.name, state: quote ? 'sent' : 'confirmed', date: '2026-03-02', validUntil: '2026-04-01', paymentTermDays: 30, billingMethod: 'fixed', printLongText: true };
  return buildOrder({ o, partner: PARTNER, lines, project, company, intro: null, footer: 'Für Rückfragen stehen wir gerne zur Verfügung.' } as unknown as LoadedOrder, layout);
}
