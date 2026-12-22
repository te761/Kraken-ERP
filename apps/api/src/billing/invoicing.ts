/**
 * Faktura-Abläufe (angelehnt an Odoo Verkauf/Rechnung und das Eigenmodul LHInvoice):
 *  - Aufmaß aus unterschriebenen Bautagesberichten übernehmen
 *  - Rechnung aus Auftrag: nach Aufmaß oder nach Auftrag, je Position oder je Beleg,
 *    Abschlagsrechnung (Prozent oder Betrag), Schlussrechnung mit Abzug der Abschläge, Sammelrechnung
 *  - Buchen mit Archiv (PDF + XRechnung), Storno per Gutschrift
 * Summen, Sperren und Nummern rechnet die Datenbank (Trigger), hier wird nur zusammengestellt.
 */
import { and, asc, eq, gte, inArray, isNotNull, isNull, lte, ne, sql } from 'drizzle-orm';
import type { Content } from 'pdfmake/interfaces';
import type { Tx } from '../db/client';
import {
  attachments,
  auditLog,
  companies,
  invoiceLines,
  invoices,
  measurementLines,
  measurements,
  partnerBanks,
  partners,
  projects,
  products, saleOrderLines,
  type GaebLineInfo,
  saleOrders,
  tasks,
  taxNotes,
  uoms,
  vendorBillLines,
  vendorBills,
  workReportLines,
  workReports,
  datevDocExports,
} from '../db/schema';
import { UserError } from '../core/errors';
import { splitTax } from './tax-split';
import type { UserContext } from '../core/model';
import { BRAND, formatDate, formatIban, GREY, mm, money, renderLetter } from '../core/pdf';
import { arrange, COLUMN_WIDTH, CUSTOM_WIDTH, customText, infoRows, loadLayout, type ResolvedDoc, STANDARD_LAYOUT } from '../core/printLayout';
import { buildXRechnung } from './xrechnung';
import { lvStructure, type LvLine, type LvRow } from './structure';
import { defaultSnippet, fillPlaceholders, snippetDocuments, type SnippetValues } from './snippets';

type Row = Record<string, unknown>;
const num = (v: unknown) => Number(v ?? 0);
const r2 = (n: number) => Math.round(n * 100) / 100;
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });

/* ───────────── Aufmaß aus Bautagesberichten ───────────── */

export async function importReportLines(tx: Tx, m: Row) {
  const [order] = await tx.select().from(saleOrders).where(eq(saleOrders.id, m.orderId as number));
  if (!order?.projectId) throw new UserError('Der Auftrag hat kein Projekt – Berichte lassen sich keinem Auftrag zuordnen');
  const conds = [eq(workReports.projectId, order.projectId), eq(workReports.state, 'signed'), eq(workReportLines.active, true), isNull(measurementLines.id)];
  if (m.periodStart) conds.push(gte(workReports.date, m.periodStart as string));
  if (m.periodEnd) conds.push(lte(workReports.date, m.periodEnd as string));
  const found = await tx
    .select({
      lineId: workReportLines.id,
      productId: workReportLines.productId,
      description: workReportLines.description,
      quantity: workReportLines.quantity,
      uomId: workReportLines.uomId,
      date: workReports.date,
      taskId: workReports.taskId,
      voucherNumber: tasks.voucherNumber,
    })
    .from(workReportLines)
    .innerJoin(workReports, eq(workReports.id, workReportLines.reportId))
    .innerJoin(tasks, eq(tasks.id, workReports.taskId))
    .leftJoin(measurementLines, eq(measurementLines.workReportLineId, workReportLines.id))
    .where(and(...conds))
    .orderBy(asc(workReports.date), asc(workReportLines.id));
  if (!found.length) return { added: 0, unmatched: 0 };

  const orderLines = await tx
    .select()
    .from(saleOrderLines)
    .where(and(eq(saleOrderLines.orderId, order.id), eq(saleOrderLines.active, true)))
    .orderBy(asc(saleOrderLines.sequence), asc(saleOrderLines.id));
  let unmatched = 0;
  for (const f of found) {
    const ol = orderLines.find((l) => f.productId && l.productId === f.productId);
    if (!ol) unmatched++;
    await tx.insert(measurementLines).values({
      measurementId: m.id as number,
      orderLineId: ol?.id ?? null,
      productId: f.productId,
      description: (ol ? withOz(ol) : (f.description ?? 'Leistung')).slice(0, 500),
      quantity: f.quantity,
      uomId: f.uomId ?? ol?.uomId ?? null,
      unitPrice: ol?.unitPrice ?? '0',
      taskId: f.taskId,
      voucherNumber: f.voucherNumber,
      workReportLineId: f.lineId,
      include: !!ol,
    });
  }
  await widenPeriod(tx, m, found.map((f) => f.date));
  return { added: found.length, unmatched };
}

/** Zeitraum des Aufmaßes auf die übernommenen Belege ausdehnen, wenn keiner vorgegeben war */
async function widenPeriod(tx: Tx, m: Row, dates: string[]) {
  if (!dates.length || (m.periodStart && m.periodEnd)) return;
  const [cur] = await tx.select({ s: measurements.periodStart, e: measurements.periodEnd }).from(measurements).where(eq(measurements.id, m.id as number));
  const all = [...dates, ...(cur?.s ? [cur.s] : []), ...(cur?.e ? [cur.e] : [])].sort();
  await tx
    .update(measurements)
    .set({ periodStart: (m.periodStart as string) ?? all[0], periodEnd: (m.periodEnd as string) ?? all[all.length - 1] })
    .where(eq(measurements.id, m.id as number));
}

/* ───────────── Leistungen aus Formularen ───────────── */

/**
 * Abgeschlossene Formulare des Projekts: jedes angekreuzte oder gezählte Feld, das in der Vorlage an ein Produkt
 * gekoppelt ist, wird eine Aufmaßposition. Welche Felder das sind, liefert die Datenbankfunktion form_entry_services();
 * der eindeutige Index auf (Formular, Feld) verhindert doppelte Übernahme.
 */
export async function importFormServices(tx: Tx, m: Row, order: Row) {
  const conds = [sql`fe.project_id = ${order.projectId}`, sql`fe.state = 'done'`, sql`fe.active`];
  if (m.periodStart) conds.push(sql`fe.date >= ${m.periodStart}`);
  if (m.periodEnd) conds.push(sql`fe.date <= ${m.periodEnd}`);
  const res = await tx.execute(sql`
    SELECT fe.id AS "entryId", fe.date::text AS date, fe.task_id AS "taskId", s.field_key AS "fieldKey", s.label, s.quantity::text AS quantity,
           coalesce(s.voucher, tk.voucher_number, fe.number) AS "voucherNumber", p.id AS "productId", p.name AS "productName", p.uom_id AS "uomId"
    FROM form_entries fe
    CROSS JOIN LATERAL form_entry_services(fe.id) s
    LEFT JOIN tasks tk ON tk.id = fe.task_id
    LEFT JOIN LATERAL (
      SELECT pr.id, pr.name, pr.uom_id FROM products pr
      WHERE pr.default_code = s.product_code AND pr.active
      ORDER BY (pr.company_id IS NOT DISTINCT FROM ${order.companyId}) DESC, pr.company_id IS NULL DESC, pr.id
      LIMIT 1
    ) p ON true
    WHERE ${sql.join(conds, sql` AND `)}
      AND NOT EXISTS (SELECT 1 FROM measurement_lines ml WHERE ml.form_entry_id = fe.id AND ml.form_field_key = s.field_key)
    ORDER BY fe.date, fe.id, s.sort`);
  const found = res.rows as {
    entryId: number;
    date: string;
    taskId: number | null;
    fieldKey: string;
    label: string;
    quantity: string;
    voucherNumber: string | null;
    productId: number | null;
    productName: string | null;
    uomId: number | null;
  }[];
  if (!found.length) return { added: 0, unmatched: 0 };

  const orderLines = await tx
    .select()
    .from(saleOrderLines)
    .where(and(eq(saleOrderLines.orderId, order.id as number), eq(saleOrderLines.active, true)))
    .orderBy(asc(saleOrderLines.sequence), asc(saleOrderLines.id));
  let unmatched = 0;
  for (const f of found) {
    const ol = orderLines.find((l) => f.productId && l.productId === f.productId);
    if (!ol) unmatched++;
    await tx.insert(measurementLines).values({
      measurementId: m.id as number,
      orderLineId: ol?.id ?? null,
      productId: f.productId,
      description: (ol ? withOz(ol) : (f.productName ?? f.label)).slice(0, 500),
      quantity: f.quantity,
      uomId: ol?.uomId ?? f.uomId ?? null,
      unitPrice: ol?.unitPrice ?? '0',
      taskId: f.taskId,
      voucherNumber: f.voucherNumber?.slice(0, 50) ?? null,
      formEntryId: f.entryId,
      formFieldKey: f.fieldKey,
      include: !!ol,
    });
  }
  await widenPeriod(tx, m, found.map((f) => f.date));
  return { added: found.length, unmatched };
}

/** „Leistungen übernehmen“: unterschriebene Bautagesberichte und abgeschlossene Formulare */
export async function importServices(tx: Tx, m: Row) {
  const reports = await importReportLines(tx, m);
  const [order] = await tx.select().from(saleOrders).where(eq(saleOrders.id, m.orderId as number));
  const forms = await importFormServices(tx, m, order as Row);
  return { reports: reports.added, forms: forms.added, added: reports.added + forms.added, unmatched: reports.unmatched + forms.unmatched };
}

/** Text für die Rückmeldung, z. B. „3 aus Bautagesberichten, 2 aus Formularen“ */
export function servicesSummary(r: { reports: number; forms: number }) {
  const parts = [];
  if (r.reports) parts.push(`${r.reports} aus Bautagesberichten`);
  if (r.forms) parts.push(`${r.forms} aus Formularen`);
  return parts.join(', ');
}

/* ───────────── Rechnung aus Auftrag ───────────── */

export interface InvoiceOptions {
  invoiceType: 'standard' | 'down_payment' | 'final';
  basis?: 'measured' | 'ordered';
  layout?: 'position' | 'voucher';
  dpMode?: 'percent' | 'amount';
  dpValue?: string | number;
  invoiceDate?: string | null;
  extraOrderIds?: number[];
  /** weiterzuberechnende Fremdkosten der Projekte übernehmen (Standard: ja) */
  rebill?: boolean;
}

type NewLine = typeof invoiceLines.$inferInsert;

/** Beschreibung mit Ordnungszahl, damit Rechnung und Aufmaß des Kunden zum Leistungsverzeichnis passen */
export const withOz = (l: { positionNo: string | null; description: string }) => (l.positionNo ? `${l.positionNo} ${l.description}` : l.description);

export async function createInvoiceFromOrder(tx: Tx, user: UserContext, order: Row, opts: InvoiceOptions): Promise<number> {
  const ids = [order.id as number, ...(opts.extraOrderIds ?? []).filter((id) => id !== order.id)];
  const orders = await tx.select().from(saleOrders).where(inArray(saleOrders.id, ids));
  for (const o of orders) {
    if (o.partnerId !== order.partnerId) throw new UserError(`Auftrag ${o.number} gehört zu einem anderen Kunden – Sammelrechnungen nur je Kunde`, 400, { extraOrderIds: 'Anderer Kunde' });
    if (o.state !== 'confirmed') throw new UserError(`Auftrag ${o.number} ist nicht bestätigt`, 400, { extraOrderIds: 'Nicht bestätigt' });
    if (o.companyId !== order.companyId) throw new UserError(`Auftrag ${o.number} gehört zu einem anderen Unternehmen`);
    if (!o.companyId || !user.companyIds.includes(o.companyId)) throw new UserError('Kein Zugriff auf diesen Auftrag', 403);
  }
  orders.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
  const [partner] = await tx.select().from(partners).where(eq(partners.id, order.partnerId as number));

  const lines: NewLine[] = [];
  const draftIds = new Set<number>();
  /** Aufmaße, in denen die offene Auftragsmenge schon steht (Grundlage „bestellt“) */
  const inMeasurements = new Set<string>();
  let periodStart: string | null = null;
  let periodEnd: string | null = null;
  const multi = orders.length > 1;

  if (opts.invoiceType === 'down_payment') {
    const o = orders[0];
    const base = num(o.amountUntaxed);
    if (base <= 0) throw new UserError('Der Auftrag hat keinen Auftragswert');
    const value = num(String(opts.dpValue ?? '').replace(',', '.'));
    if (!(value > 0)) throw new UserError('Bitte den Abschlag angeben', 400, { dpValue: 'Größer als 0' });
    const total = opts.dpMode === 'amount' ? r2(value) : r2((base * value) / 100);
    if (total > base - num(o.amountInvoiced) + 0.001) {
      throw new UserError(`Der Abschlag übersteigt den noch offenen Auftragswert (${money.format(base - num(o.amountInvoiced))})`, 400, { dpValue: 'Zu hoch' });
    }
    // Abschlag nach Steuersätzen des Auftrags aufteilen
    const byRate = await tx
      .select({ taxRate: saleOrderLines.taxRate, net: sql<string>`sum(${saleOrderLines.subtotal})` })
      .from(saleOrderLines)
      .where(and(eq(saleOrderLines.orderId, o.id), eq(saleOrderLines.active, true), eq(saleOrderLines.displayType, 'item'), eq(saleOrderLines.optional, false)))
      .groupBy(saleOrderLines.taxRate);
    let rest = total;
    byRate.forEach((g, i) => {
      const part = i === byRate.length - 1 ? rest : r2((total * num(g.net)) / base);
      rest = r2(rest - part);
      const label = opts.dpMode === 'amount' ? `Abschlag auf Auftrag ${o.number}` : `Abschlag ${value.toLocaleString('de-DE')} % auf Auftrag ${o.number}`;
      lines.push({ invoiceId: 0, description: byRate.length > 1 ? `${label} (${g.taxRate} % USt)` : label, quantity: '1', unitPrice: part.toFixed(2), taxRate: g.taxRate, isDownPayment: true });
    });
  } else {
    const basis = opts.basis ?? (order.billingMethod as 'measured' | 'ordered');
    for (const o of orders) {
      const before = lines.length;
      // nur echte Positionen – Überschriften und Hinweistexte haben weder Menge noch Preis
      const olines = await tx
        .select()
        .from(saleOrderLines)
        .where(and(eq(saleOrderLines.orderId, o.id), eq(saleOrderLines.active, true), eq(saleOrderLines.displayType, 'item')))
        .orderBy(asc(saleOrderLines.sequence), asc(saleOrderLines.id));
      const prefix = multi ? `${o.number}: ` : '';
      if (basis === 'measured') {
        const ms = await tx.select().from(measurements).where(and(eq(measurements.orderId, o.id), eq(measurements.state, 'approved'))).orderBy(asc(measurements.periodStart), asc(measurements.id));
        // Positionen, die (auch) nach Auftragsmenge berechnet sind – gebucht oder im Entwurf –, kommen mit dem Aufmaß höchstens auf
        // die Auftragsmenge (sonst wäre dieselbe Menge doppelt berechnet); rein nach Aufmaß bleiben Mehrmengen möglich
        const direct = await directlyBilled(tx, olines.map((l) => l.id));
        const measuredNow = new Map<number, { qty: number; sheets: Set<string> }>();
        for (const m of ms) {
          if (m.periodStart && (!periodStart || m.periodStart < periodStart)) periodStart = m.periodStart;
          if (m.periodEnd && (!periodEnd || m.periodEnd > periodEnd)) periodEnd = m.periodEnd;
          const mls = await tx
            .select()
            .from(measurementLines)
            .where(and(eq(measurementLines.measurementId, m.id), eq(measurementLines.include, true), eq(measurementLines.active, true), isNotNull(measurementLines.orderLineId)))
            .orderBy(asc(measurementLines.id));
          const groups = new Map<string, { ol: (typeof olines)[number]; qty: number; taskId: number | null; voucher: string | null }>();
          for (const ml of mls) {
            const ol = olines.find((l) => l.id === ml.orderLineId);
            if (!ol) continue;
            const now = measuredNow.get(ol.id) ?? { qty: 0, sheets: new Set<string>() };
            now.qty = r2(now.qty + num(ml.quantity));
            now.sheets.add(m.number ?? `#${m.id}`);
            measuredNow.set(ol.id, now);
            const key = opts.layout === 'voucher' ? `${ol.id}|${ml.taskId ?? ''}|${ml.voucherNumber ?? ''}` : String(ol.id);
            const g = groups.get(key) ?? { ol, qty: 0, taskId: opts.layout === 'voucher' ? ml.taskId : null, voucher: opts.layout === 'voucher' ? ml.voucherNumber : null };
            g.qty = r2(g.qty + num(ml.quantity));
            groups.set(key, g);
          }
          const sorted = [...groups.values()].sort((a, b) => a.ol.sequence - b.ol.sequence || a.ol.id - b.ol.id || String(a.voucher).localeCompare(String(b.voucher)));
          for (const g of sorted) {
            const suffix = [g.voucher && `Beleg ${g.voucher}`, ms.length > 1 && `Aufmaß ${m.number}`].filter(Boolean).join(', ');
            lines.push({
              invoiceId: 0,
              productId: g.ol.productId,
              description: `${prefix}${withOz(g.ol)}${suffix ? ` (${suffix})` : ''}`.slice(0, 500),
              quantity: g.qty.toFixed(2),
              uomId: g.ol.uomId,
              unitPrice: g.ol.unitPrice,
              discount: g.ol.discount,
              taxRate: g.ol.taxRate,
              orderLineId: g.ol.id,
              measurementId: m.id,
              taskId: g.taskId,
              voucherNumber: g.voucher,
            });
          }
        }
        for (const [olId, now] of measuredNow) {
          const d = direct.get(olId);
          const ol = olines.find((l) => l.id === olId)!;
          if (!d) continue;
          const total = r2(num(ol.qtyInvoiced) + d.drafted + now.qty);
          if (total > num(ol.quantity) + 0.005) {
            throw new UserError(
              `Auftrag ${o.number}: „${ol.description.slice(0, 60)}“ ist (auch) nach Auftragsmenge abgerechnet (${d.refs}) – mit dem Aufmaß ${[...now.sheets].join(', ')} ` +
                `käme sie auf ${total.toLocaleString('de-DE')} von ${num(ol.quantity).toLocaleString('de-DE')}, die Menge wäre doppelt berechnet. ` +
                'Bitte im Aufmaß auf „nicht abrechnen“ setzen (Freigabe zurücknehmen); eine Mehrmenge zuerst als Nachtrag am Auftrag eintragen.',
              409,
            );
          }
        }
      } else {
        // Mengen, die schon in einem Rechnungsentwurf stehen, nicht noch einmal abrechnen (zwei Klicks, zwei Mitarbeitende)
        const drafted = olines.length
          ? await tx
              .select({ lineId: invoiceLines.orderLineId, qty: sql<string>`sum(${invoiceLines.quantity})`, invoiceId: sql<number>`min(${invoices.id})` })
              .from(invoiceLines)
              .innerJoin(invoices, eq(invoices.id, invoiceLines.invoiceId))
              .where(
                and(
                  inArray(invoiceLines.orderLineId, olines.map((l) => l.id)),
                  eq(invoiceLines.active, true),
                  eq(invoiceLines.isDownPayment, false),
                  isNull(invoiceLines.deductsInvoiceId),
                  // Aufmaßpositionen im Entwurf zählen unten mit ihrem (noch freigegebenen) Aufmaß
                  isNull(invoiceLines.measurementId),
                  eq(invoices.kind, 'invoice'),
                  eq(invoices.state, 'draft'),
                ),
              )
              .groupBy(invoiceLines.orderLineId)
          : [];
        // freigegebene, noch nicht abgerechnete Aufmaße: diese Mengen werden nach Aufmaß berechnet, nicht noch einmal nach Auftrag
        const pending = await pendingMeasured(tx, olines.map((l) => l.id));
        for (const ol of olines) {
          const d = drafted.find((x) => x.lineId === ol.id);
          if (d && num(d.qty) > 0) draftIds.add(Number(d.invoiceId));
          const p = pending.get(ol.id);
          const rest = r2(num(ol.quantity) - num(ol.qtyInvoiced) - Math.max(0, num(d?.qty)));
          const open = r2(rest - (p?.qty ?? 0));
          if (p && rest > 0 && open <= 0) p.refs.forEach((r) => inMeasurements.add(r));
          if (open <= 0) continue;
          lines.push({
            invoiceId: 0,
            productId: ol.productId,
            description: `${prefix}${withOz(ol)}`.slice(0, 500),
            quantity: open.toFixed(2),
            uomId: ol.uomId,
            unitPrice: ol.unitPrice,
            discount: ol.discount,
            taxRate: ol.taxRate,
            orderLineId: ol.id,
          });
        }
      }
      const ownEnd = lines.length;
      // Fremdkosten aus freigegebenen Eingangsrechnungen des Projekts, mit Zuschlag
      if (opts.rebill !== false && o.projectId) lines.push(...(await rebillLines(tx, o.projectId, o.companyId, prefix)));
      // Handlingsfee (Zuschlag in %) auf die Positionen dieses Auftrags.
      // Bewusst immer 19 % USt: Die Gebühr ist eine eigene sonstige Leistung (Abwicklung), keine Nebenleistung zum ermäßigten
      // Satz der Positionen (Entscheidung, siehe docs/betrieb.md). Wer das anders sieht, ändert den Satz im Entwurf vor dem Buchen.
      // Nur auf die eigenen Positionen des Auftrags: Weiterberechnete Fremdkosten tragen schon den Zuschlag (kein Zuschlag auf den Zuschlag).
      const fee = num(o.handlingFeePercent);
      if (fee > 0 && ownEnd > before) {
        const net = lines.slice(before, ownEnd).reduce((s, l) => s + r2(num(l.quantity) * num(l.unitPrice) * (1 - num(l.discount) / 100)), 0);
        lines.push({ invoiceId: 0, description: `${prefix}Handlingsfee ${fee.toLocaleString('de-DE')} %`, quantity: '1', unitPrice: r2((net * fee) / 100).toFixed(2), taxRate: '19' });
      }
    }
    if (opts.invoiceType === 'final') {
      // Gebuchte, noch nicht verrechnete Abschläge abziehen
      for (const dp of await openDownPayments(tx, ids)) {
        const dpl = await tx.select().from(invoiceLines).where(and(eq(invoiceLines.invoiceId, dp.id), eq(invoiceLines.isDownPayment, true), eq(invoiceLines.active, true)));
        for (const l of dpl) {
          lines.push({
            invoiceId: 0,
            description: `Abzüglich Abschlagsrechnung ${dp.number} vom ${formatDate(dp.invoiceDate)}${dpl.length > 1 ? ` (${l.taxRate} % USt)` : ''}`,
            quantity: '-1',
            unitPrice: l.unitPrice,
            taxRate: l.taxRate,
            deductsInvoiceId: dp.id,
          });
        }
      }
    }
  }

  // Schlussrechnung nur mit Abzügen: alles ist schon berechnet, die Abschläge müssen trotzdem verrechnet werden
  // (Ergebnis ist ein Guthaben des Kunden, das nach dem Buchen als Erstattung offen steht) – Logikprüfung 2, Punkt 2
  const onlyDeductions = lines.length > 0 && lines.every((l) => l.deductsInvoiceId);
  if (!lines.length || (onlyDeductions && draftIds.size)) {
    if (draftIds.size) {
      throw new UserError(
        `Die offenen Auftragsmengen stehen schon in einem Rechnungsentwurf (${draftIds.size === 1 ? 'Entwurf' : 'Entwürfe'} ${[...draftIds].map((id) => `#${id}`).join(', ')}) – bitte diesen buchen oder löschen`,
        409,
      );
    }
    if (inMeasurements.size) {
      throw new UserError(
        `Die offenen Auftragsmengen stehen in freigegebenen, noch nicht abgerechneten Aufmaßen (${[...inMeasurements].join(', ')}) – bitte nach Aufmaß abrechnen`,
        409,
      );
    }
    throw new UserError(
      opts.basis === 'ordered' || (!opts.basis && order.billingMethod === 'ordered')
        ? 'Es gibt nichts mehr abzurechnen – alle Auftragsmengen sind berechnet'
        : 'Es gibt keine freigegebenen, noch nicht abgerechneten Aufmaße',
    );
  }

  // Standardtexte (Textbausteine) der Rechnungsart, sonst die eingebauten; Platzhalter füllt erst der Druck
  const docs = snippetDocuments({ model: 'invoice', invoiceType: opts.invoiceType });
  const area = (order.businessAreaId as number | null) ?? null;
  const intro = (await defaultSnippet(tx, 'intro', docs, order.companyId as number, area)) ?? INTRO[opts.invoiceType];
  const footer = await defaultSnippet(tx, 'footer', docs, order.companyId as number, area);
  const [inv] = await tx
    .insert(invoices)
    .values({
      partnerId: order.partnerId as number,
      orderId: order.id as number,
      projectId: (order.projectId as number) ?? null,
      invoiceType: opts.invoiceType,
      invoiceDate: opts.invoiceDate || null,
      serviceStart: periodStart,
      serviceEnd: periodEnd,
      paymentTermDays: (order.paymentTermDays as number) ?? partner?.paymentTermDays ?? null,
      skontoDays: partner?.skontoDays ?? null,
      skontoPercent: partner?.skontoPercent ?? null,
      customerRef: (order.customerRef as string) ?? null,
      frameOrderRef: (order.frameOrderRef as string) ?? null,
      reverseCharge: !!partner?.reverseCharge,
      introText: intro,
      footerText: footer,
      priceListId: (order.priceListId as number | null) ?? null,
      companyId: order.companyId as number,
      createdBy: user.id,
      updatedBy: user.id,
    })
    .returning({ id: invoices.id });
  await tx.insert(invoiceLines).values(lines.map((l, i) => ({ ...l, invoiceId: inv.id, sequence: (i + 1) * 10, createdBy: user.id, updatedBy: user.id })));
  await tx.insert(auditLog).values({
    model: 'invoice',
    recordId: inv.id,
    action: 'create',
    userId: user.id,
    changes: { aus: orders.map((o) => o.number).join(', '), art: opts.invoiceType, grundlage: opts.basis ?? null, gliederung: opts.layout ?? null },
  });
  return inv.id;
}

/**
 * Menge je Auftragsposition in freigegebenen, noch nicht abgerechneten Aufmaßen (mit Aufmaßnummern).
 * Gegenstück zur Datenbankregel invoice_order_qty_guard: nach Auftragsmenge wird nur berechnet, was kein Aufmaß abdeckt.
 */
async function pendingMeasured(tx: Tx, orderLineIds: number[]) {
  const map = new Map<number, { qty: number; refs: string[] }>();
  if (!orderLineIds.length) return map;
  const rows = (
    await tx.execute(sql`
      SELECT ml.order_line_id AS id, sum(ml.quantity)::float8 AS qty, array_agg(DISTINCT m.number) AS refs
      FROM measurement_lines ml JOIN measurements m ON m.id = ml.measurement_id
      WHERE ml.order_line_id = ANY(${`{${orderLineIds.join(',')}}`}::int[]) AND ml.include AND ml.active AND m.state = 'approved'
      GROUP BY ml.order_line_id`)
  ).rows as { id: number; qty: number; refs: string[] }[];
  for (const r of rows) if (Number(r.qty) > 0) map.set(Number(r.id), { qty: Number(r.qty), refs: (r.refs ?? []).filter(Boolean) });
  return map;
}

/**
 * Auftragspositionen, die (auch) ohne Aufmaß – nach Auftragsmenge – berechnet sind, gebucht oder im Entwurf: Belege und die Menge
 * in Entwürfen (gebuchte Mengen stehen in „berechnet“ der Position). Ein Aufmaß bringt solche Positionen höchstens auf die Auftragsmenge.
 */
async function directlyBilled(tx: Tx, orderLineIds: number[]) {
  const map = new Map<number, { refs: string; drafted: number }>();
  if (!orderLineIds.length) return map;
  const rows = (
    await tx.execute(sql`
      SELECT il.order_line_id AS id, string_agg(DISTINCT coalesce(i.number, 'Entwurf #' || i.id), ', ') AS refs,
             coalesce(sum(il.quantity) FILTER (WHERE i.state = 'draft'), 0)::float8 AS drafted
      FROM invoice_lines il JOIN invoices i ON i.id = il.invoice_id
      WHERE il.order_line_id = ANY(${`{${orderLineIds.join(',')}}`}::int[]) AND il.active AND il.measurement_id IS NULL
        AND NOT il.is_down_payment AND il.deducts_invoice_id IS NULL AND il.quantity > 0
        AND i.kind = 'invoice' AND i.state IN ('draft', 'posted', 'paid') AND i.active
      GROUP BY il.order_line_id`)
  ).rows as { id: number; refs: string; drafted: number }[];
  for (const r of rows) map.set(Number(r.id), { refs: r.refs, drafted: Number(r.drafted) });
  return map;
}

/**
 * Gebuchte Abschlagsrechnungen der Aufträge, die noch in keiner gebuchten Rechnung abgezogen sind (älteste zuerst).
 * Eine stornierte Abschlagsrechnung zählt nicht; ein Abzug in einer stornierten Schlussrechnung gibt den Abschlag wieder frei.
 */
export async function openDownPayments(tx: Tx, orderIds: number[]) {
  if (!orderIds.length) return [];
  return tx
    .select({ id: invoices.id, number: invoices.number, invoiceDate: invoices.invoiceDate, amountUntaxed: invoices.amountUntaxed })
    .from(invoices)
    .where(
      and(
        inArray(invoices.orderId, orderIds),
        eq(invoices.invoiceType, 'down_payment'),
        eq(invoices.kind, 'invoice'),
        inArray(invoices.state, ['posted', 'paid']),
        sql`NOT EXISTS (SELECT 1 FROM invoice_lines d JOIN invoices di ON di.id = d.invoice_id
                        WHERE d.deducts_invoice_id = ${invoices.id} AND d.active AND di.state IN ('posted', 'paid'))`,
      ),
    )
    .orderBy(asc(invoices.invoiceDate), asc(invoices.id));
}

/**
 * Offene weiterzuberechnende Kosten eines Projekts als Rechnungspositionen.
 * Einzelpreis = Einkaufspreis + Zuschlag (Position, sonst Vorgabe des Unternehmens). „Offen“ pflegt die Datenbank:
 * steht die Position in einer nicht stornierten Rechnung, ist sie vergeben; ein Storno gibt sie wieder frei.
 */
export async function rebillLines(tx: Tx, projectId: number, companyId: number | null, prefix = ''): Promise<NewLine[]> {
  const rows = await tx
    .select({ l: vendorBillLines, b: vendorBills, markup: companies.rebillMarkup })
    .from(vendorBillLines)
    .innerJoin(vendorBills, eq(vendorBills.id, vendorBillLines.billId))
    .leftJoin(companies, eq(companies.id, vendorBills.companyId))
    .where(
      and(
        eq(vendorBillLines.projectId, projectId),
        eq(vendorBillLines.rebill, true),
        isNull(vendorBillLines.rebillInvoiceId),
        eq(vendorBillLines.active, true),
        eq(vendorBills.active, true),
        inArray(vendorBills.state, ['approved', 'paid']),
        companyId ? eq(vendorBills.companyId, companyId) : sql`true`,
      ),
    )
    .orderBy(asc(vendorBills.invoiceDate), asc(vendorBillLines.sequence), asc(vendorBillLines.id));
  return rows.map(({ l, b, markup }) => {
    const pct = num(l.rebillMarkup ?? markup ?? '0');
    return {
      invoiceId: 0,
      productId: l.productId,
      description: `${prefix}${l.description} (Fremdleistung/Material, Beleg vom ${formatDate(b.invoiceDate)})`,
      quantity: String(num(l.quantity)),
      unitPrice: r2(num(l.unitPrice) * (1 + pct / 100)).toFixed(2),
      taxRate: l.taxRate === '0' ? '19' : l.taxRate,
      vendorBillLineId: l.id,
    };
  });
}

const INTRO: Record<string, string> = {
  standard: 'für die erbrachten Leistungen berechnen wir Ihnen:',
  down_payment: 'vereinbarungsgemäß berechnen wir Ihnen folgenden Abschlag:',
  final: 'für die erbrachten Leistungen stellen wir Ihnen die Schlussrechnung:',
};

/* ───────────── Beleg: Daten, PDF, XRechnung ───────────── */

/** erste Adresse aus „a@x.de; b@y.de“ */
export const firstEmail = (list: string | null | undefined) => splitEmails(list)[0] ?? null;
export const splitEmails = (list: string | null | undefined) =>
  (list ?? '')
    .split(/[;,\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);

export async function loadInvoice(tx: Tx, id: number) {
  const [inv] = await tx.select().from(invoices).where(eq(invoices.id, id));
  if (!inv) throw new UserError('Rechnung nicht gefunden', 404);
  const lines = await tx
    .select({ l: invoiceLines, uom: uoms.symbol, code: products.defaultCode })
    .from(invoiceLines)
    .leftJoin(uoms, eq(uoms.id, invoiceLines.uomId))
    .leftJoin(products, eq(products.id, invoiceLines.productId))
    .where(and(eq(invoiceLines.invoiceId, id), eq(invoiceLines.active, true)))
    .orderBy(asc(invoiceLines.sequence), asc(invoiceLines.id));
  const [partner] = await tx.select().from(partners).where(eq(partners.id, inv.partnerId));
  const [company] = await tx.select().from(companies).where(eq(companies.id, inv.companyId ?? 0));
  const [order] = inv.orderId ? await tx.select({ number: saleOrders.number, name: saleOrders.name }).from(saleOrders).where(eq(saleOrders.id, inv.orderId)) : [];
  const [project] = inv.projectId ? await tx.select({ name: projects.name }).from(projects).where(eq(projects.id, inv.projectId)) : [];
  const [reversed] = inv.reversalOfId ? await tx.select({ number: invoices.number, invoiceDate: invoices.invoiceDate }).from(invoices).where(eq(invoices.id, inv.reversalOfId)) : [];
  // Pflichttexte der Steuerhinweise an den Positionen (z. B. Steuerbefreiung)
  const noteIds = [...new Set(lines.map(({ l }) => l.taxNoteId).filter((x): x is number => !!x))];
  const taxNoteTexts = noteIds.length
    ? (await tx.select({ text: taxNotes.invoiceNote }).from(taxNotes).where(inArray(taxNotes.id, noteIds)).orderBy(asc(taxNotes.id))).map((n) => n.text)
    : [];
  return { inv, lines, partner, company, order, project, reversed, taxNoteTexts };
}

export type Loaded = Awaited<ReturnType<typeof loadInvoice>>;

/** Werte der Platzhalter in Einleitung und Schlusstext einer Rechnung */
function invoiceSnippetValues(d: Loaded): SnippetValues {
  const { inv } = d;
  const period = inv.serviceStart ? (inv.serviceEnd && inv.serviceEnd !== inv.serviceStart ? `${formatDate(inv.serviceStart)} – ${formatDate(inv.serviceEnd)}` : formatDate(inv.serviceStart)) : '';
  return {
    kunde: d.partner.name,
    projekt: d.project?.name,
    // Rechnung ohne Auftrag (oder Auftrag ohne Bezeichnung): das Projekt – sonst stünde „für berechnen wir …“ im Text
    bezeichnung: d.order?.name || d.project?.name,
    nummer: inv.number ?? 'Entwurf',
    datum: formatDate(inv.invoiceDate ?? today()),
    zahlungsziel: inv.paymentTermDays,
    faellig_am: inv.dueDate ? formatDate(inv.dueDate) : '',
    bestellnummer: inv.customerRef,
    leistungszeitraum: period,
    firma: d.company?.name,
  };
}

export function invoiceTitle(inv: Loaded['inv']) {
  if (inv.kind === 'credit_note') return 'Gutschrift (Storno)';
  return { standard: 'Rechnung', down_payment: 'Abschlagsrechnung', final: 'Schlussrechnung' }[inv.invoiceType] ?? 'Rechnung';
}

export type PdfLine = {
  description: string;
  discount: string | null;
  quantity: string;
  unitPrice: string;
  subtotal: string | null;
  uom: string | null;
  code?: string | null;
  taxRate?: string | null;
  custom?: unknown;
};

const cell = (text: string, extra: Record<string, unknown> = {}) => ({ text, fontSize: 8.5, ...extra });
const percent = (v: string | null | undefined) => `${num(v ?? null).toLocaleString('de-DE')} %`;
const RIGHT = new Set(['quantity', 'unitPrice', 'discount', 'taxRate', 'subtotal']);
const TABLE_LAYOUT = {
  hLineWidth: (i: number, node: { table: { body: unknown[] } }) => (i === 1 || i === node.table.body.length ? 0.6 : 0.2),
  vLineWidth: () => 0,
  hLineColor: () => '#c9d3d4',
  paddingTop: () => 3,
  paddingBottom: () => 3,
};

const tableHead = (doc: ResolvedDoc) => doc.columns.map((c) => cell(c.label, { bold: true, color: GREY, alignment: RIGHT.has(c.key) ? 'right' : 'left' }));
const tableWidths = (doc: ResolvedDoc, pos = COLUMN_WIDTH.pos) => doc.columns.map((c) => (c.key === 'description' ? '*' : mm(c.key === 'pos' ? pos : (COLUMN_WIDTH[c.key] ?? CUSTOM_WIDTH))));

/** eine Position als Zeile in den Spalten der Druckvorlage; die Beschreibung baut der Aufrufer */
function lineCells(doc: ResolvedDoc, l: PdfLine, pos: string, description: Record<string, unknown>, option = false, noTax = false) {
  return doc.columns.map((c) => {
    if (c.custom) return cell(customText(doc.kind, 'lineModel', c, l.custom));
    switch (c.key) {
      case 'pos':
        return cell(pos);
      case 'description':
        return description;
      case 'code':
        return cell(l.code ?? '');
      case 'quantity':
        return cell(num(l.quantity).toLocaleString('de-DE', { maximumFractionDigits: 2 }), { alignment: 'right' });
      case 'uom':
        return cell(l.uom ?? '');
      case 'unitPrice':
        return cell(money.format(num(l.unitPrice)), { alignment: 'right' });
      case 'discount':
        return cell(num(l.discount) ? percent(l.discount) : '', { alignment: 'right' });
      case 'taxRate':
        // leer bei § 13b UStG: dort darf kein Steuersatz stehen
        return cell(l.taxRate != null && !noTax ? percent(l.taxRate) : '', { alignment: 'right' });
      case 'subtotal':
        return cell(option ? `(${money.format(num(l.subtotal))})` : money.format(num(l.subtotal)), { alignment: 'right' });
      default:
        return cell('');
    }
  });
}

/** Rabatt steht in der Beschreibung, solange er keine eigene Spalte hat */
const discountText = (doc: ResolvedDoc, l: PdfLine) => (num(l.discount) && !doc.columns.some((c) => c.key === 'discount') ? `abzüglich ${percent(l.discount)} Rabatt` : null);

/** einfache Positionstabelle (Rechnung, Bestellung) */
export function positionsTable(lines: PdfLine[], doc: ResolvedDoc): Content {
  return {
    table: {
      headerRows: 1,
      widths: tableWidths(doc),
      body: [tableHead(doc), ...lines.map((l, i) => lineCells(doc, l, String(i + 1), cell([l.description, discountText(doc, l)].filter(Boolean).join('\n'))))],
    },
    layout: TABLE_LAYOUT,
  } as Content;
}

type LvPdfLine = PdfLine & LvLine & { longText: string | null; displayType: string };

/**
 * Positionstabelle des Angebots mit Gliederung: Titel (fett, mit Zwischensumme), Positionen mit Ordnungszahl und Langtext,
 * Hinweistexte (kursiv, ohne Menge und Preis). Wahl-/Bedarfspositionen im gegliederten Angebot: Betrag in Klammern.
 */
export function lvTable(rows: LvRow<LvPdfLine>[], opts: { longText: boolean; prefix?: string; doc: ResolvedDoc; noTax?: boolean }): Content {
  const { doc, prefix = '' } = opts;
  const hasPos = doc.columns[0].key === 'pos';
  const hasSum = doc.columns.at(-1)!.key === 'subtotal';
  const n = doc.columns.length;
  // Ordnungszahlen wie 01.02.0010 brauchen eine breitere Spalte als 1, 2, 3
  const longest = Math.max(1, ...rows.map((r) => (prefix + r.oz).length));
  const posWidth = Math.min(24, Math.max(9, 1.75 * longest + 2));
  const long = (t: string | null) => (opts.longText && t?.trim() ? [{ text: t.trim(), fontSize: 7.5, color: '#3c4a4c', margin: [0, 1, 0, 0] }] : []);
  const span = (content: Record<string, unknown>, k: number) => [{ ...content, colSpan: k }, ...Array.from({ length: k - 1 }, () => ({}))];
  const first = (c: Record<string, unknown>) => (hasPos ? [c] : []);
  const rest = n - (hasPos ? 1 : 0);
  const body: unknown[][] = [tableHead(doc)];
  for (const r of rows) {
    const l = r.line;
    if (r.kind === 'section') {
      body.push([...first(cell(r.oz, { bold: true })), ...span({ stack: [{ text: l.description, bold: true, fontSize: r.depth ? 8.5 : 9.5 }, ...long(l.longText)], fontSize: 8.5 }, rest)]);
    } else if (r.kind === 'sum') {
      // ohne Betragsspalte steht die Zwischensumme mit in der Zeile
      const text = `Summe ${r.oz} ${l.description}`;
      const sum = money.format(r.sum ?? 0);
      body.push([
        ...first(cell('')),
        ...span(cell(hasSum ? text : `${text}: ${sum}`, { bold: true, alignment: 'right' }), hasSum ? rest - 1 : rest),
        ...(hasSum ? [cell(sum, { bold: true, alignment: 'right' })] : []),
      ]);
    } else if (r.kind === 'note') {
      body.push([...first(cell(r.oz)), ...span({ stack: [{ text: l.description, italics: true }, ...long(l.longText)], fontSize: 8.5 }, rest)]);
    } else {
      const option = !!l.optional && !prefix;
      const discount = discountText(doc, l);
      const description = {
        stack: [
          { text: l.description },
          ...(discount ? [{ text: discount }] : []),
          ...long(l.longText),
          ...(option ? [{ text: 'Wahlposition – nicht in der Summe enthalten', italics: true, color: GREY }] : []),
        ],
        fontSize: 8.5,
      };
      body.push(lineCells(doc, l, `${prefix}${r.oz}`, description, option, opts.noTax));
    }
  }
  return { table: { headerRows: 1, widths: tableWidths(doc, posWidth), body }, layout: TABLE_LAYOUT } as Content;
}

/** Zusammenstellung: oberste Titel mit ihren Summen vor dem Summenblock */
function summaryTable(top: { line: { description: string }; oz: string; sum: number }[], net: number): Content {
  return {
    unbreakable: true,
    margin: [0, mm(4), 0, 0],
    stack: [
      { text: 'Zusammenstellung', bold: true, fontSize: 9.5, margin: [0, 0, 0, mm(1)] },
      {
        table: {
          widths: [mm(18), '*', mm(28)],
          body: [
            ...top.map((t) => [cell(t.oz), cell(t.line.description), cell(money.format(t.sum), { alignment: 'right' })]),
            [cell(''), cell('Summe aller Titel (netto)', { bold: true }), cell(money.format(net), { bold: true, alignment: 'right' })],
          ],
        },
        layout: { hLineWidth: (i: number, node: { table: { body: unknown[] } }) => (i === node.table.body.length - 1 ? 0.6 : 0), vLineWidth: () => 0, hLineColor: () => '#c9d3d4' },
      },
    ],
  } as Content;
}

/** Summenblock; Steuer je Satz gerundet wie in der Datenbank */
export function totalsBlock(lines: { taxRate: string; subtotal: string | null }[], net: number, total: number | null, reverseCharge: boolean, label: string): Content {
  const rates = new Map<string, number>();
  for (const l of lines) rates.set(l.taxRate, (rates.get(l.taxRate) ?? 0) + num(l.subtotal));
  const totals: [string, string, boolean?][] = [['Nettobetrag', money.format(net)]];
  let tax = 0;
  if (!reverseCharge) {
    for (const [rate, base] of [...rates.entries()].sort()) {
      const t = r2((base * Number(rate)) / 100);
      tax += t;
      totals.push([`zzgl. ${rate} % USt auf ${money.format(base)}`, money.format(t)]);
    }
  }
  totals.push([label, money.format(total ?? r2(net + tax)), true]);
  return {
    unbreakable: true,
    margin: [0, mm(3), 0, mm(4)],
    columns: [
      { width: '*', text: '' },
      {
        width: mm(85),
        table: {
          widths: ['*', mm(26)],
          body: totals.map(([k, v, strong]) => [
            { text: k, fontSize: 9, bold: !!strong, color: strong ? BRAND : undefined },
            { text: v, fontSize: 9, bold: !!strong, alignment: 'right', color: strong ? BRAND : undefined },
          ]),
        },
        layout: { hLineWidth: (i: number, node: { table: { body: unknown[] } }) => (i === node.table.body.length - 1 ? 0.8 : 0), vLineWidth: () => 0, hLineColor: () => BRAND },
      },
    ],
  };
}

export const addressOf = (p: { name: string; street: string | null; street2: string | null; zip: string | null; city: string | null }) =>
  [p.name, p.street, p.street2, [p.zip, p.city].filter(Boolean).join(' ')].filter((x): x is string => !!x);

/**
 * Hinweis zum Sicherheitseinbehalt (PDF und XRechnung): der Rechnungsbetrag bleibt unverändert, zahlbar ist er zunächst ohne
 * den Einbehalt. Gebucht: Betrag und Frist stehen fest; Entwurf: aus dem Prozentsatz.
 */
export function retentionNote(inv: { kind: string; amountTotal: string | null; retentionPercent: string | null; retentionAmount: string | null; retentionUntil: string | null }) {
  const total = num(inv.amountTotal);
  if (inv.kind !== 'invoice' || total <= 0 || !inv.retentionPercent) return null;
  const amount = num(inv.retentionAmount) > 0 ? num(inv.retentionAmount) : r2((total * num(inv.retentionPercent)) / 100);
  if (amount <= 0) return null;
  const pct = num(inv.retentionPercent).toLocaleString('de-DE', { maximumFractionDigits: 2 });
  return (
    `Vereinbarter Sicherheitseinbehalt ${pct} % (${money.format(amount)})${inv.retentionUntil ? ` bis ${formatDate(inv.retentionUntil)}` : ''}: ` +
    `zahlbar sind jetzt ${money.format(r2(total - amount))}. Der Einbehalt ist nach Ablauf der Gewährleistung oder gegen eine Bürgschaft auszuzahlen.`
  );
}

export function invoiceDocument(d: Loaded, layout: ResolvedDoc = STANDARD_LAYOUT.doc('invoice')) {
  const { inv, lines, partner } = d;
  const draft = inv.state === 'draft';
  const title = invoiceTitle(inv);
  const recipient = addressOf(partner);
  const period = inv.serviceStart ? (inv.serviceEnd && inv.serviceEnd !== inv.serviceStart ? `${formatDate(inv.serviceStart)} – ${formatDate(inv.serviceEnd)}` : formatDate(inv.serviceStart)) : '';
  const info = infoRows(
    layout,
    {
      number: inv.number ?? 'Entwurf',
      date: formatDate(inv.invoiceDate ?? today()),
      customerNumber: partner.debitorNumber ? String(partner.debitorNumber) : null,
      customerRef: inv.customerRef,
      frameOrderRef: inv.frameOrderRef,
      order: d.order?.number,
      period,
      project: d.project?.name,
    },
    inv.custom,
    { number: inv.kind === 'credit_note' ? 'Gutschrift-Nr.' : 'Rechnungs-Nr.' },
  );
  const body: Content[] = [];
  if (draft) body.push({ text: 'ENTWURF – kein gültiger Beleg', color: '#b3261e', bold: true, margin: [0, 0, 0, mm(3)] });
  if (inv.kind === 'credit_note' && d.reversed) {
    body.push({ text: `Hiermit stornieren wir die Rechnung ${d.reversed.number} vom ${formatDate(d.reversed.invoiceDate)} vollständig.`, margin: [0, 0, 0, mm(3)] });
  }
  const values = invoiceSnippetValues(d);
  const totals = totalsBlock(
    lines.map(({ l }) => l),
    num(inv.amountUntaxed),
    num(inv.amountTotal),
    inv.reverseCharge,
    inv.kind === 'credit_note' ? 'Gutschriftsbetrag' : num(inv.amountTotal) < 0 ? 'Rechnungsbetrag (Guthaben)' : 'Rechnungsbetrag',
  );

  const notes: string[] = [];
  if (inv.reverseCharge) notes.push('Steuerschuldnerschaft des Leistungsempfängers gemäß § 13b UStG. Die Umsatzsteuer schuldet der Leistungsempfänger.');
  else notes.push(...d.taxNoteTexts);
  if (!period) notes.push('Das Leistungsdatum entspricht dem Rechnungsdatum.');
  if (inv.kind === 'invoice' && num(inv.amountTotal) < 0) {
    // z. B. Schlussrechnung, deren Abschläge die Leistung übersteigen: nichts zu zahlen, wir erstatten
    notes.push(`Der Betrag ist ein Guthaben zu Ihren Gunsten: Wir erstatten Ihnen ${money.format(-num(inv.amountTotal))} per Überweisung.`);
  } else if (inv.kind === 'invoice') {
    const iban = d.company?.iban ? ` auf das Konto IBAN ${formatIban(d.company.iban)}${d.company.bic ? ` (BIC ${d.company.bic})` : ''}` : '';
    if (inv.paymentMethod === 'debit' && d.partner.mandateRef) {
      // SEPA-Vorabankündigung (Pre-Notification) direkt auf der Rechnung
      notes.push(
        `Den Betrag ziehen wir ${inv.dueDate ? `zum ${formatDate(inv.dueDate)}` : 'zur Fälligkeit'} per SEPA-Basislastschrift ein ` +
          `(Mandatsreferenz ${d.partner.mandateRef}${d.company?.creditorId ? `, Gläubiger-ID ${d.company.creditorId}` : ''}). Bitte sorgen Sie für Deckung.`,
      );
    } else {
      notes.push(
        inv.dueDate
          ? `Bitte überweisen Sie den Betrag bis zum ${formatDate(inv.dueDate)} ohne Abzug${iban} unter Angabe der Rechnungsnummer.`
          : inv.paymentTermDays
            ? `Bitte überweisen Sie den Betrag innerhalb von ${inv.paymentTermDays} Tagen ohne Abzug${iban} unter Angabe der Rechnungsnummer.`
            : `Zahlbar sofort ohne Abzug${iban}.`,
      );
    }
    if (inv.skontoDays && inv.skontoPercent) {
      const pct = num(inv.skontoPercent).toLocaleString('de-DE', { maximumFractionDigits: 2 });
      // gebucht: Datum und Betrag stehen fest; Entwurf: Frist in Tagen
      notes.push(
        inv.skontoUntil
          ? `Bei Zahlung bis zum ${formatDate(inv.skontoUntil)} gewähren wir ${pct} % Skonto (${money.format(num(inv.skontoAmount))}); zu zahlen sind dann ${money.format(num(inv.amountTotal) - num(inv.skontoAmount))}.`
          : `Bei Zahlung innerhalb von ${inv.skontoDays} Tagen gewähren wir ${pct} % Skonto.`,
      );
    }
    const retention = retentionNote(inv);
    if (retention) notes.push(retention);
  } else {
    notes.push('Der Betrag wird mit offenen Forderungen verrechnet bzw. erstattet.');
  }
  const small = (texts: string[]): Content[] => (texts.length ? [{ stack: texts.map((t) => ({ text: t, margin: [0, 0, 0, mm(1.5)] })), fontSize: 9 } as Content] : []);
  body.push(
    ...arrange<Content>(layout, {
      salutation: [{ text: 'Sehr geehrte Damen und Herren,', margin: [0, 0, 0, mm(2)] }],
      intro: inv.introText ? [{ text: fillPlaceholders(inv.introText, values), margin: [0, 0, 0, mm(4)] }] : [],
      positions: [positionsTable(lines.map(({ l, uom, code }) => ({ ...l, uom, code, taxRate: inv.reverseCharge ? null : l.taxRate })), layout)],
      totals: [totals],
      notes: small(notes),
      closing: small(inv.footerText ? [fillPlaceholders(inv.footerText, values)] : []),
      companyNote: small(d.company?.invoiceNote ? [d.company.invoiceNote] : []),
      greeting: [
        { text: 'Mit freundlichen Grüßen', margin: [0, mm(3), 0, 0] },
        { text: d.company?.name ?? '', margin: [0, mm(1), 0, 0] },
      ],
    }),
  );

  const subject = draft ? `${title} – Entwurf` : `${title} ${inv.number}`;
  return { subject, recipient, info, body, fileName: `${title.split(' ')[0]}_${inv.number ?? `Entwurf-${inv.id}`}.pdf` };
}

/**
 * Vor dem Buchen: Pflichtangaben nach § 14 Abs. 4 UStG und für eine gültige E-Rechnung (XRechnung/ZUGFeRD,
 * geprüft gegen die offiziellen Regeln EN 16931 und XRechnung 3.0). Fehler verhindern das Buchen,
 * Hinweise erscheinen nur im Verlauf.
 */
export function postingProblems(d: Loaded): { errors: string[]; hints: string[] } {
  const errors: string[] = [];
  const hints: string[] = [];
  const c = d.company;
  if (!c) return { errors: ['Die Rechnung ist keinem Unternehmen zugeordnet'], hints };
  const missing: string[] = [];
  if (!c.street || !c.zip || !c.city) missing.push('Anschrift');
  if (!c.vatId && !c.taxNumber) missing.push('USt-IdNr. oder Steuernummer');
  // E-Rechnung: ohne USt-IdNr. muss der Verkäufer anders eindeutig sein (BR-CO-26)
  else if (!c.vatId && !c.registerNumber) missing.push('USt-IdNr. oder Handelsregisternummer (für die E-Rechnung)');
  if (!c.phone || (c.phone.match(/\d/g) ?? []).length < 3) missing.push('Telefon');
  if (!c.email || !/^[^@\s]+@([^@.\s]+\.)+[^@.\s]+$/.test(c.email)) missing.push('E-Mail');
  if (!c.iban) missing.push('IBAN');
  if (missing.length) errors.push(`Im Unternehmen ${c.name} fehlt: ${missing.join(', ')}`);
  const p = d.partner;
  if (!p.street || !p.zip || !p.city) errors.push(`Die Anschrift von ${p.name} ist unvollständig (Straße, PLZ, Ort)`);
  if (d.inv.reverseCharge && !p.vatId) errors.push(`§ 13b: Die USt-IdNr. von ${p.name} fehlt`);
  if (!p.email && !p.invoiceEmail) hints.push(`E-Mail des Kunden fehlt (BT-49, für den E-Mail-Versand)`);
  if (!p.buyerReference && !d.inv.customerRef) hints.push('Käuferreferenz fehlt – öffentliche Auftraggeber brauchen die Leitweg-ID');
  // Rechnungsdatum höchstens morgen, wie bei Eingangsrechnungen (Logikprüfung 2, Punkt 9; die Datenbank prüft dasselbe)
  const date = d.inv.invoiceDate ?? today();
  if (Date.parse(date) - Date.parse(today()) > 86_400_000) {
    errors.push(`Das Rechnungsdatum ${formatDate(date)} liegt in der Zukunft – gebucht wird höchstens mit dem Datum von morgen`);
  }
  return { errors, hints };
}

/**
 * Nach dem Buchen: Hinweis auf ein weit zurückliegendes Rechnungsdatum (Fälligkeit und Skontofrist laufen ab diesem Datum,
 * die Rechnung ist womöglich sofort überfällig) und auf Nummern außerhalb der Datumsfolge (Logikprüfung 2, Punkt 9).
 */
export async function postedDateHint(tx: Tx, id: number): Promise<string | null> {
  const row = (
    await tx.execute(sql`
      SELECT i.invoice_date::text AS date, i.due_date::text AS due, i.skonto_until::text AS skonto,
             (SELECT o.number || ' vom ' || to_char(o.invoice_date, 'DD.MM.YYYY') FROM invoices o
               WHERE o.company_id IS NOT DISTINCT FROM i.company_id AND o.id <> i.id AND o.number IS NOT NULL AND o.state <> 'draft'
                 AND (o.kind = 'credit_note') = (i.kind = 'credit_note')
                 AND extract(year FROM o.invoice_date) = extract(year FROM i.invoice_date) AND o.invoice_date > i.invoice_date
               ORDER BY o.invoice_date DESC, o.id DESC LIMIT 1) AS later
      FROM invoices i WHERE i.id = ${id}`)
  ).rows[0] as { date: string; due: string | null; skonto: string | null; later: string | null } | undefined;
  if (!row) return null;
  const parts: string[] = [];
  const back = Math.round((Date.parse(today()) - Date.parse(row.date)) / 86_400_000);
  if (back > 30) {
    const late = row.due && row.due < today();
    parts.push(
      `das Rechnungsdatum ${formatDate(row.date)} liegt ${back} Tage zurück${row.due ? ` – ${late ? 'fällig seit' : 'fällig am'} ${formatDate(row.due)}` : ''}${row.skonto && row.skonto < today() ? ', die Skontofrist ist schon abgelaufen' : ''}`,
    );
  }
  if (row.later) parts.push(`die Rechnung ${row.later} hat ein späteres Datum – die Nummern stehen nicht in Datumsfolge`);
  return parts.length ? `Achtung: ${parts.join('; ')}.` : null;
}

/** Beim Buchen: unveränderliche Kopie als PDF und XRechnung am Beleg ablegen (GoBD). */
export async function archiveInvoice(tx: Tx, id: number, user: UserContext): Promise<string[]> {
  const d = await loadInvoice(tx, id);
  if (!d.company) throw new UserError('Die Rechnung ist keinem Unternehmen zugeordnet');
  const layout = await loadLayout(tx, d.inv.companyId);
  const doc = invoiceDocument(d, layout.doc('invoice'));
  // Lastschrift: Konto des Mandats (wie im Einzugslauf: das gewählte, sonst das erste aktive)
  let debit: { mandateRef: string; creditorId: string; iban: string } | null = null;
  // nur, was der Kunde zahlt: eine Rechnung mit negativem Betrag (Guthaben) wird erstattet, nicht eingezogen
  if (d.inv.kind === 'invoice' && num(d.inv.amountTotal) > 0 && d.inv.paymentMethod === 'debit' && d.partner.mandateRef && d.company.creditorId) {
    const [bank] = await tx
      .select({ iban: partnerBanks.iban })
      .from(partnerBanks)
      .where(and(eq(partnerBanks.partnerId, d.partner.id), d.partner.mandateBankId ? eq(partnerBanks.id, d.partner.mandateBankId) : eq(partnerBanks.active, true)))
      .orderBy(asc(partnerBanks.id))
      .limit(1);
    if (bank) debit = { mandateRef: d.partner.mandateRef, creditorId: d.company.creditorId, iban: bank.iban };
  }
  const debitFallback = d.inv.kind === 'invoice' && num(d.inv.amountTotal) > 0 && d.inv.paymentMethod === 'debit' && !debit;
  const { xml, warnings } = buildXRechnung({
    debit,
    number: d.inv.number!,
    kind: d.inv.kind as 'invoice' | 'credit_note',
    invoiceType: d.inv.invoiceType,
    invoiceDate: d.inv.invoiceDate!,
    dueDate: d.inv.dueDate,
    serviceStart: d.inv.serviceStart,
    serviceEnd: d.inv.serviceEnd,
    buyerReference: d.partner.buyerReference,
    customerRef: d.inv.customerRef,
    frameOrderRef: d.inv.frameOrderRef,
    projectName: d.project?.name ?? null,
    reverseCharge: d.inv.reverseCharge,
    note: [fillPlaceholders(d.inv.introText, invoiceSnippetValues(d)), retentionNote(d.inv)].filter(Boolean).join('\n\n') || null,
    precedingInvoice: d.reversed?.number ? { number: d.reversed.number, date: d.reversed.invoiceDate! } : null,
    skonto: d.inv.skontoDays && d.inv.skontoPercent ? { days: d.inv.skontoDays, percent: Number(d.inv.skontoPercent) } : null,
    amountUntaxed: num(d.inv.amountUntaxed),
    amountTax: num(d.inv.amountTax),
    amountTotal: num(d.inv.amountTotal),
    seller: { ...d.company, contactName: d.company.name, countryCode: d.company.countryCode },
    buyer: { ...d.partner, email: firstEmail(d.partner.invoiceEmail) ?? d.partner.email, countryCode: d.partner.countryCode ?? 'DE' },
    lines: d.lines.map(({ l, uom }) => ({
      description: l.description,
      quantity: num(l.quantity),
      unitSymbol: uom,
      unitPrice: num(l.unitPrice),
      discount: num(l.discount),
      taxRate: Number(l.taxRate),
      subtotal: num(l.subtotal),
    })),
  });
  if (debitFallback) warnings.push('Lastschrift: Gläubiger-ID oder Bankkonto des Kunden fehlt – die XRechnung nennt Überweisung, das PDF Lastschrift');
  const xmlBuf = Buffer.from(xml, 'utf8');
  // Hybride E-Rechnung (ZUGFeRD 2.3, Profil XRECHNUNG): lesbares PDF mit eingebetteten Rechnungsdaten
  const pdf = await renderLetter({
    design: layout.design,
    company: d.company,
    recipient: doc.recipient,
    info: doc.info,
    subject: doc.subject,
    body: doc.body,
    einvoice: { xml: xmlBuf, fileName: 'xrechnung.xml', conformance: 'XRECHNUNG' },
  });
  await tx.insert(attachments).values([
    { model: 'invoice', recordId: id, name: doc.fileName, mimeType: 'application/pdf', size: pdf.length, data: pdf, purpose: 'invoice_pdf', createdBy: user.id },
    { model: 'invoice', recordId: id, name: `XRechnung_${d.inv.number}.xml`, mimeType: 'application/xml', size: xmlBuf.length, data: xmlBuf, purpose: 'xrechnung', createdBy: user.id },
  ]);
  return warnings;
}

/** Gebuchter Beleg: die archivierte Fassung ausliefern, nie neu erzeugen. */
export async function archivedPdf(tx: Tx, id: number) {
  const [a] = await tx
    .select({ data: attachments.data })
    .from(attachments)
    .where(and(eq(attachments.model, 'invoice'), eq(attachments.recordId, id), eq(attachments.purpose, 'invoice_pdf')))
    .limit(1);
  return a?.data;
}

/** Storno: Gutschrift mit denselben Positionen buchen, Original auf „storniert“. */
export async function reverseInvoice(tx: Tx, user: UserContext, id: number): Promise<{ id: number; number: string; warnings: string[] }> {
  const d = await loadInvoice(tx, id);
  // Abschläge, die schon in einer Schlussrechnung verrechnet sind, erst über die Schlussrechnung stornieren
  const [used] = await tx
    .select({ number: invoices.number })
    .from(invoiceLines)
    .innerJoin(invoices, eq(invoices.id, invoiceLines.invoiceId))
    .where(and(eq(invoiceLines.deductsInvoiceId, id), eq(invoiceLines.active, true), inArray(invoices.state, ['posted', 'paid']), ne(invoices.id, id)))
    .limit(1);
  if (used) throw new UserError(`Der Abschlag ist in ${used.number} verrechnet – bitte zuerst diese Rechnung stornieren`, 409);

  const [cn] = await tx
    .insert(invoices)
    .values({
      kind: 'credit_note',
      invoiceType: d.inv.invoiceType,
      partnerId: d.inv.partnerId,
      orderId: d.inv.orderId,
      projectId: d.inv.projectId,
      invoiceDate: today(),
      serviceStart: d.inv.serviceStart,
      serviceEnd: d.inv.serviceEnd,
      customerRef: d.inv.customerRef,
      frameOrderRef: d.inv.frameOrderRef,
      reverseCharge: d.inv.reverseCharge,
      introText: `Storno der Rechnung ${d.inv.number}:`,
      reversalOfId: id,
      companyId: d.inv.companyId,
      createdBy: user.id,
      updatedBy: user.id,
    })
    .returning({ id: invoices.id });
  await tx.insert(invoiceLines).values(
    d.lines.map(({ l }) => ({
      invoiceId: cn.id,
      sequence: l.sequence,
      productId: l.productId,
      description: l.description,
      quantity: l.quantity,
      uomId: l.uomId,
      unitPrice: l.unitPrice,
      discount: l.discount,
      taxRate: l.taxRate,
      orderLineId: l.orderLineId,
      taskId: l.taskId,
      voucherNumber: l.voucherNumber,
      createdBy: user.id,
      updatedBy: user.id,
    })),
  );
  await tx.update(invoices).set({ state: 'cancelled', updatedBy: user.id, updatedAt: new Date() }).where(eq(invoices.id, id));
  await tx.update(invoices).set({ state: 'posted', updatedBy: user.id, updatedAt: new Date() }).where(eq(invoices.id, cn.id));
  const [posted] = await tx.select({ number: invoices.number }).from(invoices).where(eq(invoices.id, cn.id));
  const warnings = await archiveInvoice(tx, cn.id, user);
  await tx.insert(auditLog).values({ model: 'invoice', recordId: cn.id, action: 'create', userId: user.id, changes: { storno: d.inv.number } });
  return { id: cn.id, number: posted.number!, warnings };
}

/* ───────────── Angebot / Auftragsbestätigung ───────────── */

async function loadOrder(tx: Tx, id: number) {
  const [o] = await tx.select().from(saleOrders).where(eq(saleOrders.id, id));
  const [partner] = await tx.select().from(partners).where(eq(partners.id, o.partnerId));
  const lines = await tx
    .select({ l: saleOrderLines, uom: uoms.symbol, code: products.defaultCode })
    .from(saleOrderLines)
    .leftJoin(uoms, eq(uoms.id, saleOrderLines.uomId))
    .leftJoin(products, eq(products.id, saleOrderLines.productId))
    .where(and(eq(saleOrderLines.orderId, id), eq(saleOrderLines.active, true)))
    .orderBy(asc(saleOrderLines.sequence), asc(saleOrderLines.id));
  const docs = snippetDocuments({ model: 'sale_order', state: o.state });
  const [project] = o.projectId ? await tx.select({ name: projects.name }).from(projects).where(eq(projects.id, o.projectId)) : [];
  const [company] = o.companyId ? await tx.select({ name: companies.name }).from(companies).where(eq(companies.id, o.companyId)) : [];
  // Einleitung und Schlusstext: eigener Text, sonst Standardtext (Textbausteine)
  const intro = o.introText || (await defaultSnippet(tx, 'intro', docs, o.companyId, o.businessAreaId));
  const footer = o.footerText || (await defaultSnippet(tx, 'footer', docs, o.companyId, o.businessAreaId));
  return { o, partner, lines, project, company, intro, footer };
}
export type LoadedOrder = Awaited<ReturnType<typeof loadOrder>>;

export async function orderDocument(tx: Tx, id: number) {
  const d = await loadOrder(tx, id);
  const layout = await loadLayout(tx, d.o.companyId);
  return buildOrder(d, layout.doc(isQuote(d.o) ? 'quote' : 'order'));
}

const isQuote = (o: { state: string }) => ['draft', 'sent'].includes(o.state);

export function buildOrder({ o, partner, lines, project, company, intro, footer }: LoadedOrder, layout: ResolvedDoc) {
  const quote = isQuote(o);
  const title = quote ? 'Angebot' : 'Auftragsbestätigung';
  const info = infoRows(
    layout,
    {
      number: o.number ?? '',
      date: formatDate(o.date),
      customerNumber: partner.debitorNumber ? String(partner.debitorNumber) : null,
      customerRef: o.customerRef,
      frameOrderRef: o.frameOrderRef,
      project: project?.name,
      validUntil: o.validUntil ? formatDate(o.validUntil) : null,
    },
    o.custom,
    { number: quote ? 'Angebots-Nr.' : 'Auftrags-Nr.' },
  );
  // Privatkunden mit Namen ansprechen, Firmen allgemein
  const salutation = partner.isCompany || partner.parentId ? 'Sehr geehrte Damen und Herren,' : `Guten Tag ${partner.name},`;
  const values: SnippetValues = {
    kunde: partner.name,
    projekt: project?.name,
    bezeichnung: o.name || project?.name,
    nummer: o.number,
    datum: formatDate(o.date),
    gueltig_bis: o.validUntil ? formatDate(o.validUntil) : '',
    zahlungsziel: o.paymentTermDays,
    bestellnummer: o.customerRef,
    firma: company?.name,
  };
  const introText = intro || (quote ? 'vielen Dank für Ihre Anfrage. Gerne bieten wir Ihnen an:' : 'vielen Dank für Ihren Auftrag, den wir hiermit wie folgt bestätigen:');
  // Einheit: aus Kraken, sonst wie im eingelesenen Leistungsverzeichnis
  const all = lines.map(({ l, uom, code }) => ({ ...l, code, uom: uom ?? (l.gaeb as GaebLineInfo | null)?.qu ?? null }));
  const items = all.filter((l) => l.displayType === 'item');
  const fixed = items.filter((l) => !l.optional);
  const lv = lvStructure(all);
  const longText = o.printLongText;
  const sumLabel = quote ? 'Angebotssumme' : 'Auftragssumme';
  const parts: Record<string, Content[]> = { totals: [totalsBlock(fixed, num(o.amountUntaxed), null, !!partner.reverseCharge, sumLabel)] };
  if (lv.structured) {
    // gegliedert (Titel, OZ wie im Leistungsverzeichnis): Wahl-/Bedarfspositionen stehen an ihrem Platz, Summe je Titel
    parts.positions = [lvTable(lv.rows, { longText, doc: layout, noTax: !!partner.reverseCharge })];
    if (lv.top.length > 1) parts.summary = [summaryTable(lv.top, num(o.amountUntaxed))];
    if (items.some((l) => l.optional)) parts.options = [{ text: 'Mit „Wahlposition“ gekennzeichnete Positionen sind nicht in der Angebotssumme enthalten – auf Wunsch zusätzlich zu den genannten Nettopreisen.', fontSize: 9, margin: [0, 0, 0, mm(2)] }];
  } else {
    const plain = all.filter((l) => l.displayType !== 'section');
    parts.positions = [lvTable(lvStructure(plain.filter((l) => !l.optional)).rows, { longText, doc: layout, noTax: !!partner.reverseCharge })];
    const options = items.filter((l) => l.optional);
    if (options.length) {
      parts.options = [
        { text: 'Wahlpositionen', bold: true, margin: [0, mm(2), 0, mm(1)] },
        { text: 'Nicht in der Angebotssumme enthalten – auf Wunsch zusätzlich zu den genannten Nettopreisen.', fontSize: 9, margin: [0, 0, 0, mm(2)] },
        { stack: [lvTable(lvStructure(options).rows, { longText, prefix: 'W', doc: layout, noTax: !!partner.reverseCharge })], margin: [0, 0, 0, mm(4)] },
      ];
    }
  }
  const notes: string[] = [];
  if (o.billingMethod === 'measured') notes.push('Abgerechnet wird nach tatsächlichem Aufmaß zu den genannten Einheitspreisen.');
  if (partner.reverseCharge) notes.push('Die Leistungen unterliegen der Steuerschuldnerschaft des Leistungsempfängers (§ 13b UStG).');
  if (o.paymentTermDays) notes.push(`Zahlungsziel: ${o.paymentTermDays} Tage nach Rechnungsdatum ohne Abzug.`);
  if (quote && o.validUntil) notes.push(`Dieses Angebot gilt bis zum ${formatDate(o.validUntil)}.`);
  Object.assign(parts, {
    salutation: [{ text: salutation, margin: [0, 0, 0, mm(2)] }],
    intro: [{ text: fillPlaceholders(introText, values), margin: [0, 0, 0, mm(4)] }],
    notes: [{ stack: notes.map((t) => ({ text: t, margin: [0, 0, 0, mm(1.5)] })), fontSize: 9 }],
    closing: footer ? [{ text: fillPlaceholders(footer, values), margin: [0, mm(2), 0, 0] }] : [],
    greeting: [{ text: 'Mit freundlichen Grüßen', margin: [0, mm(3), 0, 0] }],
    signature: [signatureBlock()],
  });
  const body = arrange<Content>(layout, parts);
  return { subject: `${title} ${o.number}${o.name ? ` – ${o.name}` : ''}`, recipient: addressOf(partner), info, body, fileName: `${title}_${o.number}.pdf` };
}

/** Feld zum Unterschreiben: das Angebot kommt unterschrieben als Auftrag zurück */
function signatureBlock(): Content {
  const line = (label: string) => ({ width: '*', stack: [{ canvas: [{ type: 'line', x1: 0, y1: 0, x2: mm(75), y2: 0, lineWidth: 0.5, lineColor: GREY }] }, { text: label, fontSize: 8, color: GREY, margin: [0, 2, 0, 0] }] });
  return {
    unbreakable: true,
    margin: [0, mm(8), 0, 0],
    stack: [
      { text: 'Auftrag erteilt gemäß diesem Angebot:', bold: true, fontSize: 9, margin: [0, 0, 0, mm(14)] },
      { columns: [line('Ort, Datum'), line('Name, Unterschrift des Auftraggebers')], columnGap: mm(10) },
    ],
  } as Content;
}

/* ───────────── Mahnwesen ───────────── */

export const DUNNING = [
  null,
  { title: 'Zahlungserinnerung', fee: 0, text: 'sicher haben Sie es nur übersehen: Die folgende Rechnung ist noch offen. Bitte überweisen Sie den Betrag innerhalb von 7 Tagen.' },
  { title: '1. Mahnung', fee: 5, text: 'trotz unserer Zahlungserinnerung konnten wir zu der folgenden Rechnung noch keinen Zahlungseingang feststellen. Bitte überweisen Sie den offenen Betrag innerhalb von 7 Tagen.' },
  { title: 'Letzte Mahnung', fee: 10, text: 'die folgende Rechnung ist weiterhin offen. Wir bitten letztmalig um Zahlung innerhalb von 7 Tagen. Danach behalten wir uns weitere Schritte vor.' },
] as const;

/**
 * Hinweis auf Verzugszinsen in der letzten Mahnung: 9 Prozentpunkte über dem Basiszinssatz nur, wenn kein Verbraucher
 * beteiligt ist (§ 288 Abs. 2 BGB), sonst 5 Prozentpunkte (§ 288 Abs. 1 BGB). Als Unternehmen gilt ein Kontakt, der als
 * Firma geführt ist oder zu einer Firma gehört (wie bei der Anrede im Angebot).
 */
export function interestNote(partner: { isCompany: boolean | null; parentId: number | null }) {
  return partner.isCompany || partner.parentId
    ? 'Ab Verzugseintritt fallen Verzugszinsen von 9 Prozentpunkten über dem Basiszinssatz an (§ 288 Abs. 2 BGB).'
    : 'Ab Verzugseintritt fallen Verzugszinsen von 5 Prozentpunkten über dem Basiszinssatz an (§ 288 Abs. 1 BGB).';
}

/** Mahngebühren, die aus früheren Schreiben noch offen sind */
export const openDunningFees = (inv: { dunningFees: string | null; dunningFeesPaid: string | null }) => r2(Math.max(0, num(inv.dunningFees) - num(inv.dunningFeesPaid)));

/** Mahnschreiben; prüft selbst, dass die Rechnung gebucht, offen und mit Fälligkeit ist (nicht nur die Aktion davor). */
export async function dunningLetter(tx: Tx, id: number, level: 1 | 2 | 3) {
  const d = await loadInvoice(tx, id);
  const step = DUNNING[level];
  if (!step) throw new UserError('Unbekannte Mahnstufe', 400);
  if (d.inv.kind !== 'invoice' || d.inv.state !== 'posted' || !(num(d.inv.amountResidual) > 0)) throw new UserError('Gemahnt werden nur gebuchte, offene Rechnungen', 409);
  // laufender Sicherheitseinbehalt ist nicht fällig: gemahnt wird nur der Rest
  const held = num(d.inv.retentionHeld);
  if (!(num(d.inv.amountDue) > 0)) {
    throw new UserError(
      `Offen ist nur noch der Sicherheitseinbehalt (${money.format(held)}${d.inv.retentionUntil ? ` bis ${formatDate(d.inv.retentionUntil)}` : ''}) – er ist noch nicht fällig. Nach Ablauf „Einbehalt freigeben“, dann mahnen`,
      409,
    );
  }
  if (num(d.inv.amountTotal) < 0) throw new UserError('Die Rechnung ist ein Guthaben des Kunden – offen ist die Erstattung, gemahnt wird nicht', 409);
  const due = d.inv.dueDate;
  if (!due || Number.isNaN(Date.parse(due))) throw new UserError(`${d.inv.number ?? 'Die Rechnung'} hat kein Fälligkeitsdatum – ohne Fälligkeit keine Mahnung`, 409);
  const daysOver = Math.max(0, Math.round((Date.parse(today()) - Date.parse(due)) / 86_400_000));
  // Gebühren früherer Schreiben, die noch nicht bezahlt sind, stehen weiter im offenen Betrag
  const earlierFees = openDunningFees(d.inv);
  const open = r2(num(d.inv.amountDue) + earlierFees + step.fee);
  const text = level === 3 ? `${step.text} ${interestNote(d.partner)}` : step.text;
  const body: Content[] = [
    { text: 'Sehr geehrte Damen und Herren,', margin: [0, 0, 0, mm(2)] },
    { text, margin: [0, 0, 0, mm(4)] },
    {
      table: {
        headerRows: 1,
        widths: [mm(32), mm(26), mm(26), '*', mm(28)],
        body: [
          ['Rechnung', 'vom', 'fällig seit', 'Tage überfällig', 'Betrag'].map((h, i) => cell(h, { bold: true, color: GREY, alignment: i === 4 ? 'right' : 'left' })),
          [cell(d.inv.number!), cell(formatDate(d.inv.invoiceDate)), cell(formatDate(d.inv.dueDate)), cell(String(daysOver)), cell(money.format(num(d.inv.amountTotal)), { alignment: 'right' })],
          ...(num(d.inv.amountPaid) > 0 || num(d.inv.amountResidual) < num(d.inv.amountTotal)
            ? [[cell('bereits gezahlt'), cell(''), cell(''), cell(''), cell(`− ${money.format(num(d.inv.amountTotal) - num(d.inv.amountResidual))}`, { alignment: 'right' })]]
            : []),
          ...(held > 0
            ? [[cell(`Sicherheitseinbehalt${d.inv.retentionUntil ? ` bis ${formatDate(d.inv.retentionUntil)}` : ''} (noch nicht fällig)`, { colSpan: 4 }), cell(''), cell(''), cell(''), cell(`− ${money.format(held)}`, { alignment: 'right' })]]
            : []),
          ...(earlierFees ? [[cell('Mahngebühren bisher'), cell(''), cell(''), cell(''), cell(money.format(earlierFees), { alignment: 'right' })]] : []),
          ...(step.fee ? [[cell('Mahngebühr'), cell(''), cell(''), cell(''), cell(money.format(step.fee), { alignment: 'right' })]] : []),
          [cell('Offener Betrag', { bold: true }), cell(''), cell(''), cell(''), cell(money.format(open), { alignment: 'right', bold: true, color: BRAND })],
        ],
      },
      layout: 'lightHorizontalLines',
    },
    {
      text: `Bitte überweisen Sie auf das Konto IBAN ${d.company?.iban ? formatIban(d.company.iban) : '—'} unter Angabe der Rechnungsnummer. Sollten Sie inzwischen gezahlt haben, betrachten Sie dieses Schreiben bitte als gegenstandslos.`,
      margin: [0, mm(4), 0, 0],
      fontSize: 9,
    },
    { text: 'Mit freundlichen Grüßen', margin: [0, mm(4), 0, 0] },
    { text: d.company?.name ?? '', margin: [0, mm(1), 0, 0] },
  ];
  const pdf = await renderLetter({
    design: (await loadLayout(tx, d.inv.companyId)).design,
    company: d.company!,
    recipient: addressOf(d.partner),
    info: [
      ['Datum', formatDate(today())],
      ...(d.partner.debitorNumber ? [['Kunden-Nr.', String(d.partner.debitorNumber)] as [string, string]] : []),
      ['Rechnung', d.inv.number!],
    ],
    subject: `${step.title} zur Rechnung ${d.inv.number}`,
    body,
  });
  return { pdf, fileName: `${step.title.replace(/\W+/g, '_')}_${d.inv.number}.pdf`, title: step.title, open, fee: step.fee };
}

/* ───────────── DATEV: Buchungsstapel der Ausgangsrechnungen ───────────── */

const ACCOUNTS: Record<string, Record<string, string>> = {
  // Erlöskonten mit Automatikfunktion (Standardkontenrahmen); § 13b = Erlöse aus Bauleistungen ohne USt-Ausweis
  '03': { '19': '8400', '7': '8300', '0': '8120', rc: '8337' },
  '04': { '19': '4400', '7': '4300', '0': '4120', rc: '4337' },
};

export async function datevExport(tx: Tx, companyId: number, from: string, to: string, opts: DatevDocOptions = {}) {
  const [company] = await tx.select().from(companies).where(eq(companies.id, companyId));
  checkFiscalYear(company, from, to);
  const all = await tx
    .select({
      inv: invoices,
      partner: partners,
      // Kostenstelle: eigene des Projekts, sonst die des Geschäftsbereichs
      kost1: sql<string | null>`coalesce(nullif(btrim((SELECT cost_center FROM projects WHERE id = ${invoices.projectId})), ''), (SELECT cost_center FROM business_areas WHERE id = coalesce(${invoices.businessAreaId}, (SELECT business_area_id FROM sale_orders WHERE id = ${invoices.orderId}), (SELECT business_area_id FROM projects WHERE id = ${invoices.projectId}))))`,
    })
    .from(invoices)
    .innerJoin(partners, eq(partners.id, invoices.partnerId))
    .where(and(eq(invoices.companyId, companyId), inArray(invoices.state, ['posted', 'paid', 'cancelled']), gte(invoices.invoiceDate, from), lte(invoices.invoiceDate, to)))
    .orderBy(asc(invoices.invoiceDate), asc(invoices.number));
  const done = await exportedIds(tx, 'invoice', all.map((r) => r.inv.id));
  const rows = opts.includeExported ? all : all.filter((r) => !done.has(r.inv.id));
  const missing = [...new Set(rows.filter((r) => !r.partner.debitorNumber).map((r) => r.partner.name))];
  if (missing.length) throw new UserError(`Ohne Debitorennummer: ${missing.join(', ')} – bitte beim Kontakt „Ist Kunde“ setzen`);
  const acc = ACCOUNTS[company.datevChart] ?? ACCOUNTS['03'];
  const dec = (n: number) => n.toFixed(2).replace('.', ',');
  const ddmm = (iso: string) => iso.slice(8, 10) + iso.slice(5, 7);
  const lines: string[] = [];
  let count = 0;
  for (const { inv, partner, kost1 } of rows) {
    const groups = await tx
      .select({ taxRate: invoiceLines.taxRate, net: sql<string>`sum(${invoiceLines.subtotal})` })
      .from(invoiceLines)
      .where(and(eq(invoiceLines.invoiceId, inv.id), eq(invoiceLines.active, true)))
      .groupBy(invoiceLines.taxRate);
    for (const g of groups) {
      const net = num(g.net);
      const gross = inv.reverseCharge ? net : r2(net + r2((net * Number(g.taxRate)) / 100));
      if (!gross) continue;
      // Rechnung: Debitor im Soll; Gutschrift: im Haben; negative Summen drehen das Kennzeichen
      const credit = (inv.kind === 'credit_note') !== gross < 0;
      lines.push(
        [
          dec(Math.abs(gross)),
          q(credit ? 'H' : 'S'),
          q('EUR'),
          '',
          '',
          '',
          String(partner.debitorNumber),
          inv.reverseCharge ? acc.rc : (acc[g.taxRate] ?? acc['19']),
          '',
          ddmm(inv.invoiceDate!),
          q(inv.number!),
          q(inv.dueDate ? inv.dueDate.slice(8, 10) + inv.dueDate.slice(5, 7) + inv.dueDate.slice(2, 4) : ''),
          '',
          q(`${inv.kind === 'credit_note' ? 'Gutschrift' : 'Rechnung'} ${partner.name}`.slice(0, 60)),
          // Felder 15–36 (Postensperre … Beleginfo) leer, Feld 37 = KOST1
          ...(kost1 ? [...Array(22).fill(''), q(kost1.slice(0, 36))] : []),
        ].join(';'),
      );
      count++;
    }
  }
  const file = extfFile(company, from, to, 'Ausgangsrechnungen', 'EXTF_Buchungsstapel', lines, count);
  await markExported(tx, 'invoice', rows.map((r) => r.inv.id), companyId, file.fileName, opts.userId);
  // bis hier ist übergeben: Wer danach eine Rechnung in diesen Zeitraum bucht, bekommt sofort einen Hinweis
  await tx.update(companies).set({ datevInvoicesUntil: sql`greatest(${companies.datevInvoicesUntil}, ${to}::date)` }).where(eq(companies.id, companyId));
  return { ...file, documents: rows.length, skipped: all.length - rows.length, earlier: await notExportedBefore(tx, 'invoice', companyId, from) };
}

/** Textfeld für DATEV (EXTF): Anführungszeichen verdoppelt; Zeilenumbrüche und andere Steuerzeichen werden zu einem Leerzeichen,
 *  denn DATEV erlaubt sie in keinem Feld (ein Umbruch würde die Buchungszeile teilen) */
export const q = (v: string) => `"${v.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').replace(/"/g, '""')}"`;

/** DATEV-Buchungsstapel (EXTF, Version 700, Formatversion 13) aus fertigen Buchungszeilen. */
/** Beginn des Wirtschaftsjahres, in dem der Tag liegt (Monat am Unternehmen, Standard Januar) */
export function fiscalYearStart(company: Pick<typeof companies.$inferSelect, 'fiscalYearStart'>, day: string) {
  const m = company.fiscalYearStart ?? 1;
  const y = Number(day.slice(0, 4));
  return `${Number(day.slice(5, 7)) >= m ? y : y - 1}-${String(m).padStart(2, '0')}-01`;
}

/** DATEV nimmt keinen Buchungsstapel über zwei Wirtschaftsjahre an */
export function checkFiscalYear(company: Pick<typeof companies.$inferSelect, 'fiscalYearStart'>, from: string, to: string) {
  const fy = fiscalYearStart(company, from);
  if (fiscalYearStart(company, to) !== fy) {
    const next = `${Number(fy.slice(0, 4)) + 1}${fy.slice(4)}`;
    const end = new Date(Date.parse(`${next}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    throw new UserError(`Der Zeitraum geht über zwei Wirtschaftsjahre – DATEV nimmt das nicht an. Bitte getrennt exportieren: bis ${formatDate(end)} und ab ${formatDate(next)}.`, 400, { to: 'Anderes Wirtschaftsjahr' });
  }
  return fy;
}

export function extfFile(company: typeof companies.$inferSelect, from: string, to: string, title: string, filePrefix: string, lines: string[], count: number) {
  const fy = checkFiscalYear(company, from, to);
  const now = new Date();
  const stamp = now.toISOString().replace(/[-:TZ.]/g, '').slice(0, 17);
  const header = [
    q('EXTF'), '700', '21', q('Buchungsstapel'), '13', stamp, '', q('RE'), q('Kraken'), q(''),
    company.datevConsultantNumber ?? '', company.datevClientNumber ?? '',
    fy.replace(/-/g, ''), '4', from.replace(/-/g, ''), to.replace(/-/g, ''),
    q(`${title} ${formatDate(from)}–${formatDate(to)}`), q(''), '1', '0', '0', q('EUR'), '', q(''), '', '', q(company.datevChart), '', '', q(''), q(''),
  ].join(';');
  const columns = ['Umsatz (ohne Soll/Haben-Kz)', 'Soll/Haben-Kennzeichen', 'WKZ Umsatz', 'Kurs', 'Basis-Umsatz', 'WKZ Basis-Umsatz', 'Konto', 'Gegenkonto (ohne BU-Schlüssel)', 'BU-Schlüssel', 'Belegdatum', 'Belegfeld 1', 'Belegfeld 2', 'Skonto', 'Buchungstext', 'Postensperre', 'Diverse Adressnummer', 'Geschäftspartnerbank', 'Sachverhalt', 'Zinssperre', 'Beleglink', 'Beleginfo - Art 1', 'Beleginfo - Inhalt 1', 'Beleginfo - Art 2', 'Beleginfo - Inhalt 2', 'Beleginfo - Art 3', 'Beleginfo - Inhalt 3', 'Beleginfo - Art 4', 'Beleginfo - Inhalt 4', 'Beleginfo - Art 5', 'Beleginfo - Inhalt 5', 'Beleginfo - Art 6', 'Beleginfo - Inhalt 6', 'Beleginfo - Art 7', 'Beleginfo - Inhalt 7', 'Beleginfo - Art 8', 'Beleginfo - Inhalt 8', 'KOST1 - Kostenstelle']
    .map(q)
    .join(';');
  // DATEV erwartet Windows-1252
  const text = [header, columns, ...lines].join('\r\n') + '\r\n';
  return {
    data: cp1252(text),
    fileName: `${filePrefix}_${from}_${to}.csv`,
    count,
    missingConsultant: !company.datevConsultantNumber || !company.datevClientNumber,
  };
}

/** Windows-1252: wie Latin-1, dazu die Zeichen 0x80–0x9F (€, „“, –, … ); Unbekanntes wird „?“. */
const CP1252: Record<string, number> = {
  '€': 0x80, '‚': 0x82, 'ƒ': 0x83, '„': 0x84, '…': 0x85, '†': 0x86, '‡': 0x87, 'ˆ': 0x88, '‰': 0x89, 'Š': 0x8a, '‹': 0x8b, 'Œ': 0x8c,
  'Ž': 0x8e, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97, '˜': 0x98, '™': 0x99, 'š': 0x9a, '›': 0x9b,
  'œ': 0x9c, 'ž': 0x9e, 'Ÿ': 0x9f,
};
export function cp1252(text: string) {
  const out = Buffer.alloc(text.length);
  let i = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    out[i++] = CP1252[ch] ?? (c <= 0xff && (c < 0x80 || c > 0x9f) ? c : 0x3f);
  }
  return out.subarray(0, i);
}

/** Aufwandskonten mit Vorsteuer-Automatik (Standardkontenrahmen); § 13b = Bauleistungen eines inländischen Unternehmers */
const EXPENSE: Record<string, Record<string, string>> = {
  '03': { '19': '3400', '7': '3300', '0': '3200', rc: '3120' },
  '04': { '19': '5400', '7': '5300', '0': '5200', rc: '5920' },
};

/**
 * Eingangsrechnungen als DATEV-Buchungsstapel: Kreditor im Haben gegen das Aufwandskonto der Position
 * (aus der Produktkategorie, sonst Wareneingang nach Steuersatz). Belegfeld 1 = Rechnungsnummer des Lieferanten.
 */
export async function datevExportBills(tx: Tx, companyId: number, from: string, to: string, opts: DatevDocOptions = {}) {
  const [company] = await tx.select().from(companies).where(eq(companies.id, companyId));
  checkFiscalYear(company, from, to);
  const all = await tx
    .select({ bill: vendorBills, partner: partners })
    .from(vendorBills)
    .innerJoin(partners, eq(partners.id, vendorBills.partnerId))
    .where(and(eq(vendorBills.companyId, companyId), inArray(vendorBills.state, ['approved', 'paid']), eq(vendorBills.active, true), gte(vendorBills.invoiceDate, from), lte(vendorBills.invoiceDate, to)))
    .orderBy(asc(vendorBills.invoiceDate), asc(vendorBills.number));
  const done = await exportedIds(tx, 'vendor_bill', all.map((r) => r.bill.id));
  const rows = opts.includeExported ? all : all.filter((r) => !done.has(r.bill.id));
  const missing = [...new Set(rows.filter((r) => !r.partner.creditorNumber).map((r) => r.partner.name))];
  if (missing.length) throw new UserError(`Ohne Kreditorennummer: ${missing.join(', ')} – bitte beim Kontakt „Ist Lieferant“ setzen`);
  const acc = EXPENSE[company.datevChart] ?? EXPENSE['03'];
  const dec = (n: number) => n.toFixed(2).replace('.', ',');
  const ddmm = (iso: string) => iso.slice(8, 10) + iso.slice(5, 7);
  const lines: string[] = [];
  let count = 0;
  for (const { bill, partner } of rows) {
    const groups = await tx
      .select({ taxRate: vendorBillLines.taxRate, account: vendorBillLines.account, net: sql<string>`sum(${vendorBillLines.subtotal})` })
      .from(vendorBillLines)
      .where(and(eq(vendorBillLines.billId, bill.id), eq(vendorBillLines.active, true)))
      .groupBy(vendorBillLines.taxRate, vendorBillLines.account);
    // Steuer je Steuersatz wie in der Rechnung rechnen und anteilig auf die Konten verteilen (Summe = Rechnungsbetrag)
    const split = splitTax(groups.map((g) => ({ rate: g.taxRate, account: g.account, net: num(g.net) })), bill.reverseCharge);
    for (const s of split) {
      const g = { taxRate: s.rate, account: s.account };
      const gross = s.gross;
      if (!gross) continue;
      lines.push(
        [
          dec(Math.abs(gross)),
          q(gross < 0 ? 'S' : 'H'), // Rechnung: Kreditor im Haben; Gutschrift des Lieferanten (negativ): im Soll
          q('EUR'),
          '',
          '',
          '',
          String(partner.creditorNumber),
          g.account ?? (bill.reverseCharge ? acc.rc : (acc[g.taxRate] ?? acc['19'])),
          '',
          ddmm(bill.invoiceDate!),
          q((bill.vendorRef ?? "").slice(0, 36)),
          q(bill.dueDate ? bill.dueDate.slice(8, 10) + bill.dueDate.slice(5, 7) + bill.dueDate.slice(2, 4) : ''),
          '',
          q(`${bill.number} ${partner.name}`.slice(0, 60)),
        ].join(';'),
      );
      count++;
    }
  }
  const file = extfFile(company, from, to, 'Eingangsrechnungen', 'EXTF_Eingangsrechnungen', lines, count);
  await markExported(tx, 'vendor_bill', rows.map((r) => r.bill.id), companyId, file.fileName, opts.userId);
  return { ...file, documents: rows.length, skipped: all.length - rows.length, earlier: await notExportedBefore(tx, 'vendor_bill', companyId, from) };
}

/* ───────────── DATEV-Übergabe je Beleg (Issue #21) ───────────── */

export interface DatevDocOptions {
  /** auch schon übergebene Belege noch einmal exportieren (z. B. Datei verloren) */
  includeExported?: boolean;
  userId?: number;
}

async function exportedIds(tx: Tx, model: 'invoice' | 'vendor_bill', ids: number[]) {
  if (!ids.length) return new Set<number>();
  const rows = await tx.select({ id: datevDocExports.recordId }).from(datevDocExports).where(and(eq(datevDocExports.model, model), inArray(datevDocExports.recordId, ids)));
  return new Set(rows.map((r) => r.id));
}

async function markExported(tx: Tx, model: 'invoice' | 'vendor_bill', ids: number[], companyId: number, fileName: string, userId?: number) {
  if (!ids.length) return;
  await tx
    .insert(datevDocExports)
    .values(ids.map((recordId) => ({ model, recordId, companyId, fileName, createdBy: userId ?? null })))
    .onConflictDoUpdate({ target: [datevDocExports.model, datevDocExports.recordId], set: { exportedAt: new Date(), fileName, createdBy: userId ?? null } });
}

/** Belege vor dem Zeitraum, die noch nie übergeben wurden (nachträglich gebucht bzw. freigegeben) */
async function notExportedBefore(tx: Tx, model: 'invoice' | 'vendor_bill', companyId: number, from: string): Promise<string[]> {
  const res =
    model === 'invoice'
      ? await tx.execute(sql`SELECT i.number FROM invoices i WHERE i.company_id = ${companyId} AND i.state IN ('posted', 'paid', 'cancelled')
          AND i.invoice_date < ${from}::date AND NOT EXISTS (SELECT 1 FROM datev_doc_exports x WHERE x.model = 'invoice' AND x.record_id = i.id)
          ORDER BY i.invoice_date, i.number LIMIT 21`)
      : await tx.execute(sql`SELECT coalesce(b.vendor_ref, b.number) AS number FROM vendor_bills b WHERE b.company_id = ${companyId} AND b.state IN ('approved', 'paid') AND b.active
          AND b.invoice_date < ${from}::date AND NOT EXISTS (SELECT 1 FROM datev_doc_exports x WHERE x.model = 'vendor_bill' AND x.record_id = b.id)
          ORDER BY b.invoice_date, b.id LIMIT 21`);
  return (res.rows as { number: string }[]).map((r) => r.number);
}

/** Hinweise für die Meldung nach dem Export */
export function datevExportNotes(r: { skipped: number; earlier: string[] }) {
  const out: string[] = [];
  if (r.skipped) out.push(`${r.skipped} schon übergebene Belege im Zeitraum weggelassen („auch schon übergebene“ wählen, um sie erneut zu exportieren)`);
  if (r.earlier.length) {
    out.push(`Achtung: ${r.earlier.length > 20 ? 'mehr als 20' : r.earlier.length} ältere Belege wurden noch nie übergeben (z. B. nachträglich gebucht): ${r.earlier.slice(0, 20).join(', ')} – Zeitraum entsprechend wählen`);
  }
  return out;
}

/** Wann ein Beleg an DATEV übergeben wurde (null = noch nicht) */
export async function datevExportedAt(tx: Tx, model: 'invoice' | 'vendor_bill', id: number) {
  const [r] = await tx.select({ at: datevDocExports.exportedAt, file: datevDocExports.fileName }).from(datevDocExports).where(and(eq(datevDocExports.model, model), eq(datevDocExports.recordId, id)));
  return r ?? null;
}
