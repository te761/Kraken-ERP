/**
 * PDF eines Datensatzes: eigenes Dokument des Modells (Rechnung, Bestellung, Protokoll …) oder Stammdatenblatt nach DIN 5008.
 * Mit `documentId` eine Dokumentvorlage des Bereichs (printDocument.ts).
 * Genutzt von „Drucken“ und vom E-Mail-Versand (API, Automatisierungen).
 */
import { eq } from 'drizzle-orm';
import { db } from '../db/client';
import { companies } from '../db/schema';
import type { ModelDef, UserContext } from './model';
import { renderLetter, recordSheet } from './pdf';
import { loadLayout } from './printLayout';
import { renderDocument } from './printDocument';
import type { RecordsService } from './records.service';
import { getModel, hasPermission } from './registry';
import { laidOut } from './views';

export async function renderRecordPdf(records: RecordsService, def: ModelDef, user: UserContext, id: number, documentId?: number): Promise<{ buf: Buffer; fileName: string }> {
  if (documentId) return renderDocument(records, def, user, id, documentId);
  const row = await records.read(def, user, id);
  if (def.pdfDocument) {
    const doc = await def.pdfDocument(row, { tx: db, user });
    const companyIdDoc = typeof row.companyId === 'number' ? row.companyId : user.companyId;
    const [comp] = await db.select().from(companies).where(eq(companies.id, companyIdDoc));
    const buf = doc.archived ?? (await renderLetter({ design: (await loadLayout(db, companyIdDoc)).design, company: comp, recipient: doc.recipient, info: doc.info, subject: doc.subject, body: doc.body }));
    return { buf: Buffer.from(buf), fileName: doc.fileName };
  }
  // Stammdatenblatt wie das (angepasste) Formular
  const sheet = laidOut(def, row);
  const children = [];
  for (const [key, f] of Object.entries(sheet.fields)) {
    // im Formular ausgeblendete Positionen auch hier weglassen
    if (f.type !== 'one2many' || (f.hidden && !def.fields[key].hidden)) continue;
    const target = getModel(f.relation!)!;
    if (!hasPermission(user.permissions, target.name, 'read')) continue;
    const { items } = await records.list(target, user, { filters: { [f.inverse!]: String(id) }, active: 'true', limit: 100, offset: 0 });
    children.push({ key, def: target, inverse: f.inverse!, rows: items });
  }
  const companyId = typeof row.companyId === 'number' && def.name !== 'company' ? row.companyId : user.companyId;
  const [company] = await db.select().from(companies).where(eq(companies.id, def.name === 'company' ? id : companyId));
  const display = String(row[def.displayField] ?? `#${id}`);
  const numberKey = ['ref', 'personnelNumber', 'defaultCode', 'code'].find((k) => row[k]);
  const info: [string, string][] = [
    ['Datum', new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'Europe/Berlin' }).format(new Date())],
    ...(numberKey ? [[def.fields[numberKey].label, String(row[numberKey])] as [string, string]] : []),
    ['Erstellt von', user.name],
  ];
  const buf = await renderLetter({
    design: (await loadLayout(db, company?.id)).design,
    company,
    recipient: (def.pdfAddress?.(row) ?? []).filter((l): l is string => !!l && l.trim() !== ''),
    info,
    subject: `Stammdatenblatt ${def.label}: ${display}`,
    body: [...recordSheet(sheet, row, children), ...((await def.pdfAppend?.(row, { tx: db })) ?? [])],
  });
  return { buf: Buffer.from(buf), fileName: `${def.label}_${display}.pdf` };
}
