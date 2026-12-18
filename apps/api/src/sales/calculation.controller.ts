/**
 * Preisblätter der Angebotskalkulation (Modul „quote_costing“), angelehnt an die Formblätter Preis des VHB:
 *  - GET /api/sales/orders/:id/calculation   PDF: Preisermittlung bei Zuschlagskalkulation (221) und
 *                                            Aufgliederung der Einheitspreise (223)
 * Braucht Leserecht an Aufträgen und das Recht „sale_order.costing“; nur Aufträge der eigenen Unternehmen.
 */
import { Controller, ForbiddenException, Get, NotFoundException, Param, ParseIntPipe, Res } from '@nestjs/common';
import type { Response } from 'express';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { Content, TableCell } from 'pdfmake/interfaces';
import { CurrentUser } from '../auth/auth';
import type { UserContext } from '../core/model';
import { isModuleOn } from '../core/modules';
import { hasPermission } from '../core/registry';
import { formatDate, GREY, mm, money, renderPdfDoc } from '../core/pdf';
import { db } from '../db/client';
import { companies, partners, projects, saleOrderLines, saleOrders, uoms, type CalcRates } from '../db/schema';

const RED = '#b3261e';
const KINDS = [
  ['labor', 'Lohn'],
  ['material', 'Stoffe'],
  ['equipment', 'Geräte'],
  ['other', 'Sonstiges / Nachunternehmer'],
] as const;

const num = (v: unknown) => Number(v ?? 0);
const pct = (v: unknown) => `${num(v).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} %`;
const eur = (v: unknown) => money.format(num(v));
const qty = (v: unknown, digits = 2) => num(v).toLocaleString('de-DE', { maximumFractionDigits: digits });
const right = (text: string, extra: Record<string, unknown> = {}): TableCell => ({ text, alignment: 'right', ...extra });
const head = (t: string, alignRight = false): TableCell => ({ text: t, bold: true, color: GREY, fontSize: 7.5, alignment: alignRight ? 'right' : 'left' });

@Controller('sales')
export class CalculationController {
  @Get('orders/:id/calculation')
  async sheets(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Res() res: Response) {
    if (!isModuleOn('quote_costing')) throw new NotFoundException({ message: 'Das Modul Angebotskalkulation ist ausgeschaltet' });
    if (!hasPermission(user.permissions, 'sale_order', 'read') || !hasPermission(user.permissions, 'sale_order', 'costing')) {
      throw new ForbiddenException('Keine Berechtigung für die Kalkulation (Recht „sale_order.costing“)');
    }
    const [o] = await db
      .select({ o: saleOrders, partner: partners.name, project: projects.name, company: companies.name })
      .from(saleOrders)
      .leftJoin(partners, eq(partners.id, saleOrders.partnerId))
      .leftJoin(projects, eq(projects.id, saleOrders.projectId))
      .leftJoin(companies, eq(companies.id, saleOrders.companyId))
      .where(eq(saleOrders.id, id));
    if (!o || (o.o.companyId !== null && !user.companyIds.includes(o.o.companyId))) throw new NotFoundException({ message: 'Auftrag nicht gefunden' });
    const order = o.o;
    const rates = order.calcRates as CalcRates | null;

    const lines = await db
      .select({ l: saleOrderLines, uom: uoms.symbol })
      .from(saleOrderLines)
      .leftJoin(uoms, eq(uoms.id, saleOrderLines.uomId))
      .where(and(eq(saleOrderLines.orderId, id), eq(saleOrderLines.active, true)))
      .orderBy(asc(saleOrderLines.sequence), asc(saleOrderLines.id));
    // Einzelkosten und Anteile mit Zuschlägen je Kostenart über die gezählten Positionen (ohne Wahlpositionen)
    const sums = (
      await db.execute(sql`
        SELECT i.kind, sum(sl.quantity * i.cost) AS cost FROM calc_items i JOIN sale_order_lines sl ON sl.id = i.line_id
        WHERE sl.order_id = ${id} AND sl.active AND NOT sl.optional AND sl.display_type = 'item' AND i.active
        GROUP BY i.kind`)
    ).rows as { kind: string; cost: string }[];
    const counted = lines.filter(({ l }) => l.displayType === 'item' && !l.optional);
    const withSurcharge = (k: string) =>
      counted.reduce((s, { l }) => s + num(l.quantity) * num({ labor: l.calcLabor, material: l.calcMaterial, equipment: l.calcEquipment, other: l.calcOther }[k]), 0);
    const frozen = !['draft', 'sent'].includes(order.state);

    const facts: [string, string][] = [
      ['Bieter', o.company ?? ''],
      ['Angebot / Auftrag', `${order.number}${order.name ? ` – ${order.name}` : ''}`],
      ['Auftraggeber', o.partner ?? ''],
      ['Baumaßnahme / Projekt', o.project ?? ''],
      ['Kalkulationsschema', rates?.scheme ?? 'ohne – Kostensatz des Unternehmens, keine Zuschläge'],
      ['Stand', frozen ? 'Urkalkulation – mit der Beauftragung festgeschrieben' : `Angebotskalkulation vom ${formatDate(new Date().toISOString().slice(0, 10))}`],
    ];
    const title = (text: string, sub: string): Content[] => [
      { text, fontSize: 15, bold: true },
      { text: sub, color: GREY, fontSize: 8, margin: [0, 0, 0, mm(3)] },
    ];

    // ── 221: Verrechnungslohn, Zuschläge, Angebotssumme
    const labor = rates?.labor ?? { site: 0, overhead: 0, profit: 0, total: 0 };
    const wage = rates?.wage ?? null;
    const content: Content[] = [
      ...title('Preisermittlung bei Zuschlagskalkulation', 'angelehnt an das Formblatt 221 (Vergabehandbuch des Bundes)'),
      {
        columns: [facts.slice(0, 3), facts.slice(3)].map((part) => ({
          table: { widths: [mm(40), '*'], body: part.filter(([, v]) => v).map(([k, v]) => [{ text: k, color: GREY }, v]) },
          layout: 'noBorders',
        })),
        columnGap: mm(8),
        margin: [0, 0, 0, mm(4)],
      } as Content,
      { text: '1. Verrechnungslohn', bold: true, margin: [0, 0, 0, mm(1.5)] },
      {
        table: {
          widths: ['*', mm(35)],
          body: [
            ['Mittellohn je Stunde einschließlich Lohnnebenkosten', right(wage === null ? '–' : eur(wage))],
            ['Zuschlag Baustellengemeinkosten', right(pct(labor.site))],
            ['Zuschlag Allgemeine Geschäftskosten', right(pct(labor.overhead))],
            ['Zuschlag Wagnis und Gewinn', right(pct(labor.profit))],
            [{ text: 'Kalkulationslohn (Verrechnungslohn) je Stunde', bold: true }, right(wage === null ? '–' : eur(Math.round(wage * (1 + labor.total / 100) * 100) / 100), { bold: true })],
          ],
        },
        layout: 'lightHorizontalLines',
        margin: [0, 0, 0, mm(3)],
      },
      { text: '2. Zuschläge auf die Einzelkosten der Teilleistungen und Ermittlung der Angebotssumme', bold: true, margin: [0, 0, 0, mm(1.5)] },
    ];
    const kindRows: TableCell[][] = KINDS.map(([k, label]) => {
      const r = rates?.[k] ?? { site: 0, overhead: 0, profit: 0, total: 0 };
      return [label, right(pct(r.site)), right(pct(r.overhead)), right(pct(r.profit)), right(pct(r.total)), right(eur(sums.find((s) => s.kind === k)?.cost)), right(eur(withSurcharge(k)))];
    });
    const totalCost = sums.reduce((s, x) => s + num(x.cost), 0);
    const totalPrice = KINDS.reduce((s, [k]) => s + withSurcharge(k), 0);
    content.push({
      table: {
        headerRows: 1,
        widths: ['*', mm(28), mm(28), mm(28), mm(24), mm(32), mm(36)],
        body: [
          [head('Kostenart'), head('Baustellen-GK', true), head('Allg. Geschäftskosten', true), head('Wagnis und Gewinn', true), head('Zuschlag', true), head('Einzelkosten', true), head('mit Zuschlägen', true)],
          ...kindRows,
          [{ text: 'Summe', bold: true }, '', '', '', '', right(eur(totalCost), { bold: true }), right(eur(totalPrice), { bold: true })],
        ],
      },
      layout: 'lightHorizontalLines',
      margin: [0, 0, 0, mm(3)],
    });
    const deviating = counted.filter(({ l }) => l.calcPrice !== null && num(l.calcPrice) !== num(l.unitPrice));
    content.push({
      table: {
        widths: ['*', mm(36)],
        body: [
          ['Kalkulierte Stunden', right(`${qty(order.calcHours)} Std`)],
          ['Kalkulierte Summe (Menge × kalkulierter Einheitspreis)', right(eur(order.calcAmount))],
          [{ text: 'Angebotssumme netto (Menge × angebotener Einheitspreis)', bold: true }, right(eur(order.amountUntaxed), { bold: true })],
        ],
      },
      layout: 'lightHorizontalLines',
    });
    if (order.calcMissing > 0) {
      content.push({
        text: `${order.calcMissing} ${order.calcMissing === 1 ? 'Position ist nicht kalkuliert und fehlt' : 'Positionen sind nicht kalkuliert und fehlen'} in den Einzelkosten.`,
        color: RED,
        fontSize: 8.5,
        margin: [0, mm(2), 0, 0],
      });
    }

    // ── 223: Aufgliederung der Einheitspreise
    const [t223, sub223] = title('Aufgliederung der Einheitspreise', 'angelehnt an das Formblatt 223 (Vergabehandbuch des Bundes) – Teilkosten je Einheit einschließlich Zuschlägen');
    content.push({ ...(t223 as object), pageBreak: 'before' } as Content, sub223);
    const body: TableCell[][] = [
      [head('OZ'), head('Kurztext'), head('Menge', true), head('Einheit'), head('Zeitansatz Std', true), head('Lohn', true), head('Stoffe', true), head('Geräte', true), head('Sonstiges', true), head('EP kalkuliert', true), head('EP angeboten', true)],
    ];
    let n = 0;
    for (const { l, uom } of lines) {
      if (l.displayType === 'section') {
        body.push([{ text: l.positionNo ?? '', bold: true }, { text: l.description, bold: true, colSpan: 10 }, '', '', '', '', '', '', '', '', '']);
        continue;
      }
      if (l.displayType !== 'item') continue;
      n++;
      const has = l.calcPrice !== null;
      const dash = (v: unknown, f: (x: unknown) => string = eur) => (has ? f(v) : '–');
      const off = has && num(l.calcPrice) !== num(l.unitPrice);
      body.push([
        l.positionNo ?? String(n),
        { text: [l.description, ...(l.optional ? [{ text: ' (Wahlposition)', color: GREY }] : [])] },
        right(qty(l.quantity, 3)),
        uom ?? '',
        right(dash(l.calcHours, (v) => qty(v, 4))),
        right(dash(l.calcLabor)),
        right(dash(l.calcMaterial)),
        right(dash(l.calcEquipment)),
        right(dash(l.calcOther)),
        right(dash(l.calcPrice)),
        right(eur(l.unitPrice), off ? { color: RED, bold: true } : {}),
      ]);
    }
    content.push({
      table: { headerRows: 1, widths: [mm(18), '*', mm(15), mm(11), mm(15), mm(19), mm(19), mm(19), mm(19), mm(21), mm(21)], body },
      layout: 'lightHorizontalLines',
      fontSize: 8,
    });
    if (deviating.length) {
      content.push({
        text: `Bei ${deviating.length} ${deviating.length === 1 ? 'Position weicht' : 'Positionen weichen'} der angebotene vom kalkulierten Einheitspreis ab (rot). Vor der Abgabe am Angebot „Kalkulierte Preise übernehmen“ – im Formblatt 223 ergeben die Teilkosten den angebotenen Preis.`,
        color: RED,
        fontSize: 8.5,
        margin: [0, mm(3), 0, 0],
      });
    }

    const pdf = await renderPdfDoc({
      pageSize: 'A4',
      pageOrientation: 'landscape',
      pageMargins: [mm(15), mm(12), mm(15), mm(14)],
      defaultStyle: { fontSize: 9, lineHeight: 1.15 },
      info: { title: `Preisblätter ${order.number}` },
      footer: (page, pages) => ({ text: `${order.number} · Seite ${page} von ${pages}`, alignment: 'right', fontSize: 7.5, color: GREY, margin: [0, 0, mm(15), 0] }),
      content,
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="Preisblaetter_${order.number}.pdf"`);
    res.end(pdf);
  }
}
