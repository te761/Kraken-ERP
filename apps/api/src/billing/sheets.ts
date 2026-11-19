/**
 * Aufmaßblätter (Vorlage: Odoo-Eigenmodul LHInvoice „Massenupload Aufmaßblätter, OCR“).
 * Die Blätter sind Vordrucke des Auftraggebers, von Hand ausgefüllt und gescannt:
 *  1. Hochladen – ein Sammelscan (PDF mit vielen Seiten) oder Fotos; jede Seite wird ein Blatt (AB-00001 …),
 *     dieselbe Seite zweimal wird erkannt (Prüfsumme).
 *  2. Lesen – Text aus dem PDF oder per Texterkennung (Tesseract, lokal).
 *  3. Zuordnen – Kraken sucht bekannte Kundenreferenzen, Nummern aus eigenen Feldern (zum Zuordnen markiert), Bestellnummern und Adressen der Einsatzorte im Text;
 *     eindeutige Treffer ordnen das Blatt Aufgabe → Projekt → Auftrag zu, sonst entscheidet das Büro.
 *  4. Übernehmen – Mengen je Auftragsposition (Vorschläge aus dem Text, handschriftliche Zahlen sind unsicher)
 *     ins Aufmaß des Auftrags; das Blatt hängt danach als Beleg am Aufmaß.
 */
import { createHash, randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { and, asc, eq, inArray, isNotNull, or, sql } from 'drizzle-orm';
import { PDFDocument } from 'pdf-lib';
import { db, type Tx } from '../db/client';
import { attachments, customFields, measurementLines, measurements, measurementSheets, messages, products, saleOrderLines, saleOrders, tasks, uoms } from '../db/schema';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import { nextSequence } from '../core/sequences';
import { isImage, isPdf, readDocument } from '../inbox/reader';
import { errText } from '../core/logsafe';

const log = new Logger('Aufmaßblätter');
const MAX_PAGES = 200;

export interface SheetRecognition {
  /** im Text gefundene Kennzeichen, z. B. „Beleg-Nr. 4711“ */
  labels: string[];
  date: string | null;
  candidates: { taskId: number; name: string; voucherNumber: string | null; score: number; reasons: string[] }[];
  orders: { orderId: number; number: string; reason: string }[];
  quantities: { orderLineId: number; quantity: number; text: string }[];
}

/* ───────────── 1. Hochladen ───────────── */

export async function uploadSheets(user: UserContext, files: { name: string; mimeType: string; data: Buffer }[]) {
  const batch = randomUUID().slice(0, 8);
  const created: number[] = [];
  const duplicates: string[] = [];
  const rejected: string[] = [];
  let page = 0;
  await db.transaction(async (tx) => {
    for (const f of files) {
      let parts: { data: Buffer; mimeType: string; name: string }[];
      if (isPdf(f)) {
        const src = await PDFDocument.load(f.data, { ignoreEncryption: true }).catch(() => null);
        if (!src) {
          rejected.push(`${f.name} (PDF nicht lesbar)`);
          continue;
        }
        const n = src.getPageCount();
        if (page + n > MAX_PAGES) throw new UserError(`Höchstens ${MAX_PAGES} Seiten auf einmal`, 400);
        parts = [];
        for (let i = 0; i < n; i++) {
          // feste Datumswerte: sonst schreibt pdf-lib die aktuelle Zeit hinein und dieselbe Seite hätte je Sekunde einen anderen Fingerabdruck (Dubletten-Erkennung)
          const one = await PDFDocument.create({ updateMetadata: false });
          one.setCreationDate(new Date(0));
          one.setModificationDate(new Date(0));
          const [p] = await one.copyPages(src, [i]);
          one.addPage(p);
          parts.push({ data: Buffer.from(await one.save()), mimeType: 'application/pdf', name: n > 1 ? `${f.name.replace(/\.pdf$/i, '')} – Seite ${i + 1}.pdf` : f.name });
        }
      } else if (isImage(f)) {
        parts = [{ data: f.data, mimeType: f.mimeType || 'image/jpeg', name: f.name }];
      } else {
        rejected.push(`${f.name} (nur PDF oder Bild)`);
        continue;
      }
      for (const part of parts) {
        page++;
        const sha = createHash('sha256').update(part.data).digest('hex');
        const [dup] = await tx
          .select({ number: measurementSheets.number })
          .from(measurementSheets)
          .where(and(eq(measurementSheets.companyId, user.companyId), eq(measurementSheets.sha256, sha)));
        if (dup) {
          duplicates.push(`${part.name} (schon als ${dup.number})`);
          continue;
        }
        const number = await nextSequence(tx, 'measurement_sheet');
        const [s] = await tx
          .insert(measurementSheets)
          .values({ number, fileName: part.name.slice(0, 200), batch, pageInBatch: page, sha256: sha, companyId: user.companyId, createdBy: user.id, updatedBy: user.id })
          .returning({ id: measurementSheets.id });
        await tx.insert(attachments).values({
          model: 'measurement_sheet',
          recordId: s.id,
          name: part.name.slice(0, 200),
          mimeType: part.mimeType,
          size: part.data.length,
          data: part.data,
          purpose: 'sheet',
          createdBy: user.id,
        });
        created.push(s.id);
      }
    }
  });
  for (const id of created) queueSheet(id);
  return { batch, created: created.length, ids: created, duplicates, rejected };
}

/* ───────────── 2./3. Lesen und zuordnen (im Hintergrund, eins nach dem anderen) ───────────── */

let chain: Promise<unknown> = Promise.resolve();
const queued = new Set<number>();
let idleWaiters: (() => void)[] = [];

export function queueSheet(id: number) {
  if (queued.has(id)) return;
  queued.add(id);
  chain = chain
    .then(() => processSheet(id))
    .catch((e) => log.error(`Blatt ${id}: ${errText(e)}`))
    .finally(() => {
      queued.delete(id);
      if (!queued.size) {
        const w = idleWaiters;
        idleWaiters = [];
        w.forEach((f) => f());
      }
    });
}

/** für Tests: warten, bis alle Blätter gelesen sind */
export function sheetsIdle() {
  return queued.size ? new Promise<void>((r) => idleWaiters.push(r)) : Promise.resolve();
}

/** nach einem Neustart: liegengebliebene Blätter weiterlesen */
export async function resumeSheets() {
  const rows = await db.select({ id: measurementSheets.id }).from(measurementSheets).where(eq(measurementSheets.state, 'processing'));
  for (const r of rows) queueSheet(r.id);
}

export async function processSheet(id: number) {
  const [file] = await db
    .select({ name: attachments.name, mimeType: attachments.mimeType, data: attachments.data })
    .from(attachments)
    .where(and(eq(attachments.model, 'measurement_sheet'), eq(attachments.recordId, id), eq(attachments.purpose, 'sheet')))
    .limit(1);
  const [sheet] = await db.select().from(measurementSheets).where(eq(measurementSheets.id, id));
  if (!sheet || !file) return;
  let text = '';
  let confidence: number | null = null;
  try {
    const r = await readDocument({ name: file.name, mimeType: file.mimeType, data: file.data });
    text = r?.text ?? '';
    confidence = r?.confidence ?? null;
  } catch (e) {
    await db.update(measurementSheets).set({ state: 'error', matchNote: `Nicht lesbar: ${String((e as Error).message).slice(0, 200)}` }).where(eq(measurementSheets.id, id));
    return;
  }
  await db.transaction(async (tx) => {
    const rec = await recognizeSheet(tx, sheet.companyId, text);
    const best = rec.candidates[0];
    const sure = best && best.score >= 6 && (!rec.candidates[1] || rec.candidates[1].score < best.score);
    const order = !sure && rec.orders.length === 1 ? rec.orders[0] : null;
    await tx
      .update(measurementSheets)
      .set({
        state: 'new', // der Trigger macht daraus „zugeordnet“, sobald ein Auftrag feststeht
        ocrText: text.slice(0, 50_000),
        confidence,
        recognized: rec,
        taskId: sure ? best.taskId : null,
        orderId: order?.orderId ?? null,
        voucherNumber: sure ? best.voucherNumber : null,
        matchNote: sure
          ? `Erkannt: ${best.reasons.join(', ')}`
          : order
            ? `Erkannt: ${order.reason}`
            : rec.candidates.length
              ? `Mehrdeutig: ${rec.candidates.slice(0, 3).map((c) => c.name).join(' / ')}`
              : text.trim()
                ? 'Keine bekannte Belegnummer oder Adresse gefunden'
                : 'Kein Text erkannt',
        updatedAt: new Date(),
      })
      .where(eq(measurementSheets.id, id));
    // Mengenvorschläge brauchen den Auftrag – nach der Zuordnung nachziehen
    const [after] = await tx.select().from(measurementSheets).where(eq(measurementSheets.id, id));
    if (after.orderId) {
      rec.quantities = await suggestQuantities(tx, after.orderId, text);
      await tx.update(measurementSheets).set({ recognized: rec }).where(eq(measurementSheets.id, id));
    }
  });
}

/** Buchstaben und Ziffern, groß; Umlaute bleiben erhalten */
const norm = (s: string | null | undefined) => (s ?? '').toUpperCase().replace(/[^A-Z0-9ÄÖÜ]/g, '');
const words = (s: string) =>
  s
    .toLowerCase()
    .replace(/ß/g, 'ss')
    .split(/[^a-z0-9äöü]+/)
    .filter(Boolean);

/** Tokens und Nachbarpaare/-tripel normalisiert – „HA 4711 / 08“ findet „4711/08“ und „471108“ */
function tokenSet(text: string) {
  const toks = text.split(/[\s|:;,()[\]]+/).map(norm).filter(Boolean);
  const set = new Set<string>();
  for (let i = 0; i < toks.length; i++) {
    set.add(toks[i]);
    if (i + 1 < toks.length) set.add(toks[i] + toks[i + 1]);
    if (i + 2 < toks.length) set.add(toks[i] + toks[i + 1] + toks[i + 2]);
  }
  return set;
}

const streetKey = (street: string) => {
  const m = /^(.*?)[\s.]*(\d+\s*[a-z]?)\s*$/i.exec(street.trim());
  const name = (m ? m[1] : street).toLowerCase().replace(/ß/g, 'ss').replace(/(strasse|straße|str\.?)$/i, '').replace(/[^a-z0-9äöü]/g, '');
  return { name, no: m ? m[2].replace(/\s+/g, '').toLowerCase() : null };
};

export async function recognizeSheet(tx: Tx, companyId: number | null, text: string): Promise<SheetRecognition> {
  const tokens = tokenSet(text);
  const flat = text.toLowerCase().replace(/ß/g, 'ss').replace(/[^a-z0-9äöü]/g, '');
  // eigene Felder der Aufgaben, die als Nummer zum Zuordnen markiert sind (z. B. Objekt-ID des Auftraggebers)
  const refFields = await tx
    .select({ code: customFields.code, label: customFields.label })
    .from(customFields)
    .where(and(eq(customFields.model, 'task'), eq(customFields.reference, true), eq(customFields.active, true)));
  const words = new Set(['Beleg', 'Auftrags?', 'Bestell', 'Vorgangs', 'Referenz', 'Kunden', 'Objekt', 'Projekt']);
  for (const r of refFields) {
    const w = r.label.split(/[\s(\-/]/)[0].replace(/[^\p{L}\p{N}]/gu, '');
    if (w.length >= 3) words.add(w);
  }
  const labelRe = new RegExp(`(${[...words].join('|')})[\\s-]*(?:nr|nummer|no|id)\\.?\\s*[:#]?\\s*([A-Z0-9][A-Z0-9\\-/.]{2,24})`, 'gi');
  const labels = [...text.matchAll(labelRe)].map((m) => `${m[1]}-Nr. ${m[2]}`);
  const dm = /\b(\d{1,2})\.(\d{1,2})\.(\d{2,4})\b/.exec(text);
  const date = dm ? `${dm[3].length === 2 ? `20${dm[3]}` : dm[3]}-${dm[2].padStart(2, '0')}-${dm[1].padStart(2, '0')}` : null;

  const taskRows = await tx
    .select({ id: tasks.id, name: tasks.name, voucher: tasks.voucherNumber, custom: tasks.custom, street: tasks.siteStreet, zip: tasks.siteZip })
    .from(tasks)
    .where(
      and(
        eq(tasks.active, true),
        companyId == null ? sql`true` : or(eq(tasks.companyId, companyId), sql`${tasks.companyId} IS NULL`),
        or(isNotNull(tasks.voucherNumber), isNotNull(tasks.siteStreet), sql`${tasks.custom} <> '{}'::jsonb`),
      ),
    );
  const candidates: SheetRecognition['candidates'] = [];
  for (const t of taskRows) {
    let score = 0;
    const reasons: string[] = [];
    const v = norm(t.voucher);
    if (v.length >= 4 && tokens.has(v)) {
      score += 10;
      reasons.push(`Kundenreferenz ${t.voucher}`);
    }
    for (const r of refFields) {
      const raw = (t.custom as Record<string, unknown>)?.[r.code];
      const o = norm(raw == null ? null : String(raw));
      if (o.length >= 4 && tokens.has(o)) {
        score += 6;
        reasons.push(`${r.label} ${String(raw)}`);
      }
    }
    if (t.street) {
      const s = streetKey(t.street);
      if (s.name.length >= 4 && flat.includes(s.name) && (!s.no || new RegExp(`(^|[^0-9])${s.no.replace(/[a-z]$/, '')}`, 'i').test(text))) {
        score += 4;
        reasons.push(`Adresse ${t.street}`);
        if (t.zip && tokens.has(norm(t.zip))) score += 2;
      }
    }
    if (score > 0) candidates.push({ taskId: t.id, name: t.name, voucherNumber: t.voucher, score, reasons });
  }
  candidates.sort((a, b) => b.score - a.score);

  const orderRows = await tx
    .select({ id: saleOrders.id, number: saleOrders.number, customerRef: saleOrders.customerRef, frameOrderRef: saleOrders.frameOrderRef })
    .from(saleOrders)
    .where(and(inArray(saleOrders.state, ['confirmed', 'done']), companyId == null ? sql`true` : eq(saleOrders.companyId, companyId)));
  const orders: SheetRecognition['orders'] = [];
  for (const o of orderRows) {
    const hit = [
      ['Bestellnummer', o.customerRef],
      ['Rahmenbestellnummer', o.frameOrderRef],
      ['Auftrag', o.number],
    ].find(([, v]) => norm(v).length >= 5 && tokens.has(norm(v)));
    if (hit) orders.push({ orderId: o.id, number: o.number ?? '', reason: `${hit[0]} ${hit[1]}` });
  }
  return { labels: [...new Set(labels)].slice(0, 8), date, candidates: candidates.slice(0, 5), orders: orders.slice(0, 5), quantities: [] };
}

/**
 * Mengen-Vorschläge: Zeilen des Blatts, in denen die Leistung der Auftragsposition steht (Artikelnummer oder
 * die meisten Wörter der Beschreibung), und eine Zahl dahinter. Handschrift erkennt die Texterkennung oft nicht –
 * deshalb nur Vorschläge, das Büro bestätigt jede Menge.
 */
export async function suggestQuantities(tx: Tx, orderId: number, text: string): Promise<SheetRecognition['quantities']> {
  const lines = await tx
    .select({ id: saleOrderLines.id, description: saleOrderLines.description, code: products.defaultCode })
    .from(saleOrderLines)
    .leftJoin(products, eq(products.id, saleOrderLines.productId))
    .where(and(eq(saleOrderLines.orderId, orderId), eq(saleOrderLines.active, true)));
  const out: SheetRecognition['quantities'] = [];
  const textLines = text.split(/\r?\n/).filter((l) => l.trim().length > 2);
  for (const ol of lines) {
    const key = words(ol.description).filter((w) => w.length >= 4);
    for (const tl of textLines) {
      const lw = words(tl);
      const byCode = ol.code && norm(ol.code).length >= 3 && tokenSet(tl).has(norm(ol.code));
      const hits = key.filter((w) => lw.some((x) => x === w || (w.length >= 6 && x.startsWith(w.slice(0, 6)))));
      const byWords = key.length > 0 && hits.length >= Math.max(1, Math.ceil(key.length * 0.6));
      if (!byCode && !byWords) continue;
      // Zahl hinter der Leistung (letzte Zahl der Zeile, ohne die Artikelnummer)
      const rest = byCode ? tl.slice(tl.toUpperCase().indexOf(String(ol.code).toUpperCase()) + String(ol.code).length) : tl;
      const nums = [...rest.matchAll(/(?<![\w,.])(\d{1,5}(?:[.,]\d{1,3})?)(?![\w])/g)].map((m) => Number(m[1].replace(',', '.'))).filter((n) => Number.isFinite(n) && n > 0 && n < 100_000);
      if (!nums.length) continue;
      out.push({ orderLineId: ol.id, quantity: nums[nums.length - 1], text: tl.trim().slice(0, 160) });
      break;
    }
  }
  return out;
}

/* ───────────── 4. Ins Aufmaß übernehmen ───────────── */

export async function takeOver(
  tx: Tx,
  user: UserContext,
  input: { sheetIds: number[]; measurementId?: number | null; lines: { orderLineId: number | null; quantity: number; description?: string | null }[] },
) {
  const sheets = await tx.select().from(measurementSheets).where(inArray(measurementSheets.id, input.sheetIds)).for('update');
  if (sheets.length !== input.sheetIds.length) throw new UserError('Aufmaßblatt nicht gefunden', 404);
  for (const s of sheets) {
    if (s.companyId != null && !user.companyIds.includes(s.companyId)) throw new UserError('Aufmaßblatt nicht gefunden', 404);
    if (s.state === 'done') throw new UserError(`${s.number} ist schon ins Aufmaß übernommen`, 409);
    if (s.state === 'processing') throw new UserError(`${s.number} wird noch gelesen`, 409);
  }
  const orderIds = [...new Set(sheets.map((s) => s.orderId))];
  if (orderIds.length !== 1 || !orderIds[0]) throw new UserError('Die Blätter müssen demselben Auftrag zugeordnet sein', 400);
  const orderId = orderIds[0];
  const [order] = await tx.select().from(saleOrders).where(eq(saleOrders.id, orderId));
  if (order.state !== 'confirmed') throw new UserError(`Der Auftrag ${order.number} ist nicht beauftragt (oder schon abgeschlossen)`, 409);
  const positions = input.lines.filter((l) => l.quantity > 0);
  if (!positions.length) throw new UserError('Mindestens eine Menge eintragen', 400);

  // Ziel: angegebenes Aufmaß (Entwurf desselben Auftrags) oder ein neues
  let m: typeof measurements.$inferSelect | undefined;
  if (input.measurementId) {
    [m] = await tx.select().from(measurements).where(eq(measurements.id, input.measurementId));
    if (!m || m.orderId !== orderId) throw new UserError('Das Aufmaß gehört zu einem anderen Auftrag', 400);
    if (!['draft', 'rejected'].includes(m.state)) throw new UserError(`Das Aufmaß ${m.number} ist schon in Prüfung oder freigegeben`, 409);
  } else {
    [m] = await tx
      .insert(measurements)
      .values({
        number: await nextSequence(tx, 'measurement'),
        orderId,
        projectId: order.projectId,
        partnerId: order.partnerId,
        companyId: order.companyId,
        createdBy: user.id,
        updatedBy: user.id,
      })
      .returning();
  }
  const orderLines = await tx
    .select({ l: saleOrderLines, uom: uoms.id })
    .from(saleOrderLines)
    .leftJoin(uoms, eq(uoms.id, saleOrderLines.uomId))
    .where(eq(saleOrderLines.orderId, orderId));
  const first = sheets.sort((a, b) => a.id - b.id)[0];
  for (const p of positions) {
    const ol = p.orderLineId ? orderLines.find((x) => x.l.id === p.orderLineId)?.l : undefined;
    if (p.orderLineId && !ol) throw new UserError('Die Position gehört nicht zum Auftrag', 400);
    if (!ol && !p.description) throw new UserError('Nachträge brauchen eine Beschreibung', 400);
    await tx.insert(measurementLines).values({
      measurementId: m.id,
      orderLineId: ol?.id ?? null,
      productId: ol?.productId ?? null,
      description: (ol?.description ?? p.description ?? 'Leistung').slice(0, 500),
      quantity: String(p.quantity),
      uomId: ol?.uomId ?? null,
      unitPrice: ol?.unitPrice ?? '0',
      taskId: first.taskId,
      voucherNumber: first.voucherNumber,
      sheetId: first.id,
      include: !!ol,
      createdBy: user.id,
      updatedBy: user.id,
    });
  }
  // Blätter als Beleg ans Aufmaß hängen, Zeitraum aus dem Datum auf dem Blatt
  const files = await tx
    .select()
    .from(attachments)
    .where(and(eq(attachments.model, 'measurement_sheet'), inArray(attachments.recordId, input.sheetIds), eq(attachments.purpose, 'sheet')))
    .orderBy(asc(attachments.recordId));
  for (const f of files) {
    const s = sheets.find((x) => x.id === f.recordId)!;
    await tx.insert(attachments).values({
      model: 'measurement',
      recordId: m.id,
      name: `${s.number} ${f.name}`.slice(0, 200),
      mimeType: f.mimeType,
      size: f.size,
      data: f.data,
      purpose: 'sheet',
      createdBy: user.id,
    });
  }
  const dates = sheets.map((s) => (s.recognized as SheetRecognition | null)?.date).filter((d): d is string => !!d && /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  if (dates.length) {
    await tx
      .update(measurements)
      .set({ periodStart: sql`least(coalesce(${measurements.periodStart}, ${dates[0]}::date), ${dates[0]}::date)`, periodEnd: sql`greatest(coalesce(${measurements.periodEnd}, ${dates.at(-1)}::date), ${dates.at(-1)}::date)` })
      .where(eq(measurements.id, m.id));
  }
  await tx.update(measurementSheets).set({ state: 'done', measurementId: m.id, updatedBy: user.id, updatedAt: new Date() }).where(inArray(measurementSheets.id, input.sheetIds));
  const numbers = sheets.map((s) => s.number).join(', ');
  await tx.insert(messages).values({ model: 'measurement', recordId: m.id, body: `${positions.length} Position(en) aus Aufmaßblatt ${numbers} übernommen.`, createdBy: user.id });
  for (const s of sheets) await tx.insert(messages).values({ model: 'measurement_sheet', recordId: s.id, body: `Ins Aufmaß ${m.number} übernommen.`, createdBy: user.id });
  return { measurementId: m.id, number: m.number, lines: positions.length };
}
