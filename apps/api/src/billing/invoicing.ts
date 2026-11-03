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
  partners,
  projects,
  saleOrderLines,
  saleOrders,
  tasks,
  uoms,
  workReportLines,
  workReports,
} from '../db/schema';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import { BRAND, formatDate, formatIban, GREY, mm, money, renderLetter } from '../core/pdf';
import { buildXRechnung } from './xrechnung';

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
      description: ol?.description ?? f.description ?? 'Leistung',
      quantity: f.quantity,
      uomId: f.uomId ?? ol?.uomId ?? null,
      unitPrice: ol?.unitPrice ?? '0',
      taskId: f.taskId,
      voucherNumber: f.voucherNumber,
      workReportLineId: f.lineId,
      include: !!ol,
    });
  }
  const dates = found.map((f) => f.date).sort();
  await tx
    .update(measurements)
    .set({ periodStart: (m.periodStart as string) ?? dates[0], periodEnd: (m.periodEnd as string) ?? dates[dates.length - 1] })
    .where(eq(measurements.id, m.id as number));
  return { added: found.length, unmatched };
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
}

type NewLine = typeof invoiceLines.$inferInsert;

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
      .where(and(eq(saleOrderLines.orderId, o.id), eq(saleOrderLines.active, true)))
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
      const olines = await tx.select().from(saleOrderLines).where(and(eq(saleOrderLines.orderId, o.id), eq(saleOrderLines.active, true))).orderBy(asc(saleOrderLines.sequence), asc(saleOrderLines.id));
      const prefix = multi ? `${o.number}: ` : '';
      if (basis === 'measured') {
        const ms = await tx.select().from(measurements).where(and(eq(measurements.orderId, o.id), eq(measurements.state, 'approved'))).orderBy(asc(measurements.periodStart), asc(measurements.id));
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
              description: `${prefix}${g.ol.description}${suffix ? ` (${suffix})` : ''}`,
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
      } else {
        for (const ol of olines) {
          const open = r2(num(ol.quantity) - num(ol.qtyInvoiced));
          if (open <= 0) continue;
          lines.push({
            invoiceId: 0,
            productId: ol.productId,
            description: `${prefix}${ol.description}`,
            quantity: open.toFixed(2),
            uomId: ol.uomId,
            unitPrice: ol.unitPrice,
            discount: ol.discount,
            taxRate: ol.taxRate,
            orderLineId: ol.id,
          });
        }
      }
      // Handlingsfee (Odoo-Feld x_studio_handling_fee) auf die Positionen dieses Auftrags
      const fee = num(o.handlingFeePercent);
      if (fee > 0 && lines.length > before) {
        const net = lines.slice(before).reduce((s, l) => s + r2(num(l.quantity) * num(l.unitPrice) * (1 - num(l.discount) / 100)), 0);
        lines.push({ invoiceId: 0, description: `${prefix}Handlingsfee ${fee.toLocaleString('de-DE')} %`, quantity: '1', unitPrice: r2((net * fee) / 100).toFixed(2), taxRate: '19' });
      }
    }
    if (opts.invoiceType === 'final') {
      // Gebuchte, noch nicht verrechnete Abschläge abziehen
      const dps = await tx
        .select({ id: invoices.id, number: invoices.number, invoiceDate: invoices.invoiceDate })
        .from(invoices)
        .where(and(inArray(invoices.orderId, ids), eq(invoices.invoiceType, 'down_payment'), eq(invoices.kind, 'invoice'), inArray(invoices.state, ['posted', 'paid'])))
        .orderBy(asc(invoices.invoiceDate), asc(invoices.id));
      for (const dp of dps) {
        const [done] = await tx
          .select({ id: invoiceLines.id })
          .from(invoiceLines)
          .innerJoin(invoices, eq(invoices.id, invoiceLines.invoiceId))
          .where(and(eq(invoiceLines.deductsInvoiceId, dp.id), eq(invoiceLines.active, true), inArray(invoices.state, ['posted', 'paid'])))
          .limit(1);
        if (done) continue;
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

  if (!lines.length || lines.every((l) => l.deductsInvoiceId)) {
    throw new UserError(
      opts.basis === 'ordered' || (!opts.basis && order.billingMethod === 'ordered')
        ? 'Es gibt nichts mehr abzurechnen – alle Auftragsmengen sind berechnet'
        : 'Es gibt keine freigegebenen, noch nicht abgerechneten Aufmaße',
    );
  }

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
      customerRef: (order.customerRef as string) ?? null,
      frameOrderRef: (order.frameOrderRef as string) ?? null,
      reverseCharge: !!partner?.reverseCharge,
      introText: INTRO[opts.invoiceType],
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

const INTRO: Record<string, string> = {
  standard: 'für die erbrachten Leistungen berechnen wir Ihnen:',
  down_payment: 'vereinbarungsgemäß berechnen wir Ihnen folgenden Abschlag:',
  final: 'für die erbrachten Leistungen stellen wir Ihnen die Schlussrechnung:',
};

/* ───────────── Beleg: Daten, PDF, XRechnung ───────────── */

export async function loadInvoice(tx: Tx, id: number) {
  const [inv] = await tx.select().from(invoices).where(eq(invoices.id, id));
  if (!inv) throw new UserError('Rechnung nicht gefunden', 404);
  const lines = await tx
    .select({ l: invoiceLines, uom: uoms.symbol })
    .from(invoiceLines)
    .leftJoin(uoms, eq(uoms.id, invoiceLines.uomId))
    .where(and(eq(invoiceLines.invoiceId, id), eq(invoiceLines.active, true)))
    .orderBy(asc(invoiceLines.sequence), asc(invoiceLines.id));
  const [partner] = await tx.select().from(partners).where(eq(partners.id, inv.partnerId));
  const [company] = await tx.select().from(companies).where(eq(companies.id, inv.companyId ?? 0));
  const [order] = inv.orderId ? await tx.select({ number: saleOrders.number }).from(saleOrders).where(eq(saleOrders.id, inv.orderId)) : [];
  const [project] = inv.projectId ? await tx.select({ name: projects.name }).from(projects).where(eq(projects.id, inv.projectId)) : [];
  const [reversed] = inv.reversalOfId ? await tx.select({ number: invoices.number, invoiceDate: invoices.invoiceDate }).from(invoices).where(eq(invoices.id, inv.reversalOfId)) : [];
  return { inv, lines, partner, company, order, project, reversed };
}

type Loaded = Awaited<ReturnType<typeof loadInvoice>>;

export function invoiceTitle(inv: Loaded['inv']) {
  if (inv.kind === 'credit_note') return 'Gutschrift (Storno)';
  return { standard: 'Rechnung', down_payment: 'Abschlagsrechnung', final: 'Schlussrechnung' }[inv.invoiceType] ?? 'Rechnung';
}

export function invoiceDocument(d: Loaded) {
  const { inv, lines, partner } = d;
  const draft = inv.state === 'draft';
  const title = invoiceTitle(inv);
  const recipient = [partner.name, partner.street, partner.street2, [partner.zip, partner.city].filter(Boolean).join(' ')].filter((x): x is string => !!x);
  const period = inv.serviceStart ? (inv.serviceEnd && inv.serviceEnd !== inv.serviceStart ? `${formatDate(inv.serviceStart)} – ${formatDate(inv.serviceEnd)}` : formatDate(inv.serviceStart)) : '';
  const info: [string, string][] = [
    [inv.kind === 'credit_note' ? 'Gutschrift-Nr.' : 'Rechnungs-Nr.', inv.number ?? 'Entwurf'],
    ['Datum', formatDate(inv.invoiceDate ?? today())],
    ...(partner.debitorNumber ? [['Kunden-Nr.', String(partner.debitorNumber)] as [string, string]] : []),
    ...(inv.customerRef ? [['Ihre Bestellung', inv.customerRef] as [string, string]] : []),
    ...(inv.frameOrderRef ? [['Rahmenvertrag', inv.frameOrderRef] as [string, string]] : []),
    ...(d.order?.number ? [['Unser Auftrag', d.order.number] as [string, string]] : []),
    ...(period ? [['Leistungszeitraum', period] as [string, string]] : []),
  ];
  const cell = (text: string, extra: Record<string, unknown> = {}) => ({ text, fontSize: 8.5, ...extra });
  const head = ['Pos.', 'Beschreibung', 'Menge', 'Einheit', 'Einzelpreis', 'Betrag'].map((h, i) => cell(h, { bold: true, color: GREY, alignment: i >= 2 && i !== 3 ? 'right' : 'left' }));
  const body: Content[] = [];
  if (draft) body.push({ text: 'ENTWURF – kein gültiger Beleg', color: '#b3261e', bold: true, margin: [0, 0, 0, mm(3)] });
  if (inv.kind === 'credit_note' && d.reversed) {
    body.push({ text: `Hiermit stornieren wir die Rechnung ${d.reversed.number} vom ${formatDate(d.reversed.invoiceDate)} vollständig.`, margin: [0, 0, 0, mm(3)] });
  }
  body.push({ text: 'Sehr geehrte Damen und Herren,', margin: [0, 0, 0, mm(2)] });
  if (inv.introText) body.push({ text: inv.introText, margin: [0, 0, 0, mm(4)] });
  body.push({
    table: {
      headerRows: 1,
      widths: [mm(9), '*', mm(16), mm(13), mm(22), mm(24)],
      body: [
        head,
        ...lines.map(({ l, uom }, i) => [
          cell(String(i + 1)),
          cell(l.description + (num(l.discount) ? `\nabzüglich ${num(l.discount).toLocaleString('de-DE')} % Rabatt` : '')),
          cell(num(l.quantity).toLocaleString('de-DE', { maximumFractionDigits: 2 }), { alignment: 'right' }),
          cell(uom ?? ''),
          cell(money.format(num(l.unitPrice)), { alignment: 'right' }),
          cell(money.format(num(l.subtotal)), { alignment: 'right' }),
        ]),
      ],
    },
    layout: {
      hLineWidth: (i: number, node: { table: { body: unknown[] } }) => (i === 1 || i === node.table.body.length ? 0.6 : 0.2),
      vLineWidth: () => 0,
      hLineColor: () => '#c9d3d4',
      paddingTop: () => 3,
      paddingBottom: () => 3,
    },
  });

  // Steuer je Satz wie in der Datenbank berechnet (gerundet je Satz)
  const rates = new Map<string, number>();
  for (const { l } of lines) rates.set(l.taxRate, (rates.get(l.taxRate) ?? 0) + num(l.subtotal));
  const totals: [string, string, boolean?][] = [['Nettobetrag', money.format(num(inv.amountUntaxed))]];
  if (!inv.reverseCharge) {
    for (const [rate, net] of [...rates.entries()].sort()) totals.push([`zzgl. ${rate} % USt auf ${money.format(net)}`, money.format(r2((net * Number(rate)) / 100))]);
  }
  totals.push([inv.kind === 'credit_note' ? 'Gutschriftsbetrag' : 'Rechnungsbetrag', money.format(num(inv.amountTotal)), true]);
  body.push({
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
  });

  const notes: string[] = [];
  if (inv.reverseCharge) notes.push('Steuerschuldnerschaft des Leistungsempfängers gemäß § 13b UStG. Die Umsatzsteuer schuldet der Leistungsempfänger.');
  if (!period) notes.push('Das Leistungsdatum entspricht dem Rechnungsdatum.');
  if (inv.kind === 'invoice') {
    const iban = d.company?.iban ? ` auf das Konto IBAN ${formatIban(d.company.iban)}${d.company.bic ? ` (BIC ${d.company.bic})` : ''}` : '';
    notes.push(
      inv.dueDate
        ? `Bitte überweisen Sie den Betrag bis zum ${formatDate(inv.dueDate)} ohne Abzug${iban} unter Angabe der Rechnungsnummer.`
        : inv.paymentTermDays
          ? `Bitte überweisen Sie den Betrag innerhalb von ${inv.paymentTermDays} Tagen ohne Abzug${iban} unter Angabe der Rechnungsnummer.`
          : `Zahlbar sofort ohne Abzug${iban}.`,
    );
  } else {
    notes.push('Der Betrag wird mit offenen Forderungen verrechnet bzw. erstattet.');
  }
  if (inv.footerText) notes.push(inv.footerText);
  if (d.company?.invoiceNote) notes.push(d.company.invoiceNote);
  body.push({ stack: notes.map((t) => ({ text: t, margin: [0, 0, 0, mm(1.5)] })), fontSize: 9 });
  body.push({ text: 'Mit freundlichen Grüßen', margin: [0, mm(3), 0, 0] });
  body.push({ text: d.company?.name ?? '', margin: [0, mm(1), 0, 0] });

  const subject = draft ? `${title} – Entwurf` : `${title} ${inv.number}`;
  return { subject, recipient, info, body, fileName: `${title.split(' ')[0]}_${inv.number ?? `Entwurf-${inv.id}`}.pdf` };
}

/** Beim Buchen: unveränderliche Kopie als PDF und XRechnung am Beleg ablegen (GoBD). */
export async function archiveInvoice(tx: Tx, id: number, user: UserContext): Promise<string[]> {
  const d = await loadInvoice(tx, id);
  if (!d.company) throw new UserError('Die Rechnung ist keinem Unternehmen zugeordnet');
  const doc = invoiceDocument(d);
  const pdf = await renderLetter({ company: d.company, recipient: doc.recipient, info: doc.info, subject: doc.subject, body: doc.body });
  const { xml, warnings } = buildXRechnung({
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
    note: d.inv.introText,
    precedingInvoice: d.reversed?.number ? { number: d.reversed.number, date: d.reversed.invoiceDate! } : null,
    amountUntaxed: num(d.inv.amountUntaxed),
    amountTax: num(d.inv.amountTax),
    amountTotal: num(d.inv.amountTotal),
    seller: { ...d.company, contactName: d.company.name, countryCode: d.company.countryCode },
    buyer: { ...d.partner, countryCode: d.partner.countryCode ?? 'DE' },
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
  const xmlBuf = Buffer.from(xml, 'utf8');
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
