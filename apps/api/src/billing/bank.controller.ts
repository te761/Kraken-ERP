/**
 * Bankabgleich:
 *  - POST /api/bank/statements              Kontoauszug einlesen { name, data (Base64) } – camt.052/053/054
 *  - GET  /api/bank/lines?state=open|done|all&statementId=
 *  - POST /api/bank/lines/:id/assign        { items: [{ model: 'invoice'|'vendor_bill'|'debit'|'debit_run'|'transfer'|'transfer_run', id, amount?, writeoff?, writeoffReason? }] }
 *                                           debit/debit_run: schon gebuchte Einzüge eines Lastschrift-Laufs mit dem Umsatz verknüpfen,
 *                                           transfer/transfer_run: ebenso die Überweisungen eines Zahlungslaufs;
 *                                           Belege beider Richtungen zusammen = Verrechnung (Rechnung minus Gutschrift), netto wie der Umsatz
 *  - POST /api/bank/lines/:id/unassign      Zuordnung lösen (Zahlungen zurücknehmen)
 *  - POST /api/bank/lines/:id/return        { paymentId } – Rücklastschrift: die Zahlung zurücknehmen, Rechnung wieder offen
 *  - POST /api/bank/lines/:id/ignore        { note } – Umsatz ohne Beleg (Gebühren, Löhne, Steuern …)
 *  - POST /api/bank/lines/:id/reopen
 *  - POST /api/bank/rematch                 offene Umsätze erneut zuordnen (z. B. nach neuen Rechnungen)
 *  - GET  /api/bank/open-items?q=&kind=in|out   offene Belege zum Suchen (mit Suchbegriff auch die Gegenrichtung, net: true)
 */
import { Body, Controller, ForbiddenException, Get, HttpCode, Param, ParseIntPipe, Post, Query } from '@nestjs/common';
import { and, asc, desc, eq, gt, ilike, inArray, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import { hasPermission } from '../core/registry';
import { db } from '../db/client';
import { bankStatementLines, bankStatements, invoicePayments, invoices, partners, vendorBillPayments, vendorBills } from '../db/schema';
import { assignLine, autoMatch, bookReturn, importStatement, skontoTakenSql, suggestionsFor, unassignLine } from './payments';
import { ModuleOn } from '../core/modules';

const UPLOAD = z.object({ name: z.string().max(200), data: z.string().max(30_000_000) });
const ASSIGN = z.object({
  items: z
    .array(
      z.object({
        model: z.enum(['invoice', 'vendor_bill', 'debit', 'debit_run', 'transfer', 'transfer_run']),
        id: z.number().int(),
        amount: z.number().nonnegative().optional(),
        writeoff: z.number().nonnegative().optional(),
        writeoffReason: z.enum(['skonto', 'difference', 'bad_debt', 'construction_tax']).nullable().optional(),
      }),
    )
    .min(1)
    .max(50),
});
const RETURN = z.object({ paymentId: z.number().int().positive() });
const NOTE = z.object({ note: z.string().trim().max(300).optional() });

function need(user: UserContext, model: string, action: string) {
  if (!hasPermission(user.permissions, model, action)) throw new ForbiddenException('Keine Berechtigung für den Bankabgleich');
}

@ModuleOn('bank')
@Controller('bank')
export class BankController {
  @Post('statements')
  async upload(@CurrentUser() user: UserContext, @Body() body: unknown) {
    need(user, 'bank_statement', 'create');
    const f = UPLOAD.parse(body);
    const data = Buffer.from(f.data, 'base64');
    if (!data.length) throw new UserError('Die Datei ist leer', 400);
    const statements = await db.transaction((tx) => importStatement(tx, user, { name: f.name, data }));
    return { statements };
  }

  @Get('lines')
  async lines(@CurrentUser() user: UserContext, @Query('state') state = 'open', @Query('statementId') statementId?: string) {
    need(user, 'bank_statement_line', 'read');
    const states = state === 'done' ? ['matched', 'ignored'] : state === 'all' ? ['open', 'partial', 'matched', 'ignored'] : ['open', 'partial'];
    const rows = await db
      .select({ l: bankStatementLines, partnerName: partners.name, statementName: bankStatements.name })
      .from(bankStatementLines)
      .innerJoin(bankStatements, eq(bankStatements.id, bankStatementLines.statementId))
      .leftJoin(partners, eq(partners.id, bankStatementLines.partnerId))
      .where(
        and(
          inArray(bankStatementLines.state, states),
          inArray(bankStatementLines.companyId, user.companyIds),
          statementId ? eq(bankStatementLines.statementId, Number(statementId)) : sql`true`,
        ),
      )
      .orderBy(state === 'open' ? asc(bankStatementLines.bookingDate) : desc(bankStatementLines.bookingDate), asc(bankStatementLines.id))
      .limit(300);
    const ids = rows.map((r) => r.l.id);
    // was schon zugeordnet ist (für „Zuordnung lösen“ und die Anzeige)
    const pays = ids.length
      ? await db
          .select({ lineId: invoicePayments.bankLineId, invoiceId: invoices.id, number: invoices.number, amount: invoicePayments.amount, fee: invoicePayments.fee, writeoff: invoicePayments.writeoff, reason: invoicePayments.writeoffReason })
          .from(invoicePayments)
          .innerJoin(invoices, eq(invoices.id, invoicePayments.invoiceId))
          .where(inArray(invoicePayments.bankLineId, ids))
      : [];
    const bills = ids.length
      ? await db
          .select({ lineId: vendorBillPayments.bankLineId, id: vendorBills.id, number: vendorBills.number, amount: vendorBillPayments.amount, discount: vendorBillPayments.discount })
          .from(vendorBillPayments)
          .innerJoin(vendorBills, eq(vendorBills.id, vendorBillPayments.billId))
          .where(inArray(vendorBillPayments.bankLineId, ids))
      : [];
    const counts = await db
      .select({ state: bankStatementLines.state, n: sql<number>`count(*)::int`, sum: sql<string>`coalesce(sum(abs(${bankStatementLines.amount}) - ${bankStatementLines.matchedAmount}), 0)` })
      .from(bankStatementLines)
      .where(inArray(bankStatementLines.companyId, user.companyIds))
      .groupBy(bankStatementLines.state);
    return {
      counts: Object.fromEntries(counts.map((c) => [c.state, { n: c.n, sum: Number(c.sum) }])),
      items: rows.map(({ l, partnerName, statementName }) => ({
        ...l,
        partnerName,
        statementName,
        assigned: [
          ...pays.filter((p) => p.lineId === l.id).map((p) => ({ model: 'invoice', id: p.invoiceId, number: p.number, amount: Number(p.amount) + Number(p.fee), writeoff: Number(p.writeoff), reason: p.reason })),
          ...bills.filter((b) => b.lineId === l.id).map((b) => ({ model: 'vendor_bill', id: b.id, number: b.number, amount: Math.abs(Number(b.amount)), writeoff: Number(b.discount), reason: Number(b.discount) ? 'skonto' : null })),
        ],
      })),
    };
  }

  @Post('lines/:id/assign')
  @HttpCode(200)
  async assign(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    need(user, 'bank_statement_line', 'write');
    const { items } = ASSIGN.parse(body);
    if (items.some((i) => i.model === 'invoice' || i.model === 'debit' || i.model === 'debit_run')) need(user, 'invoice_payment', 'create');
    if (items.some((i) => i.model === 'vendor_bill' || i.model === 'transfer' || i.model === 'transfer_run')) need(user, 'vendor_bill', 'write');
    return db.transaction(async (tx) => {
      const n = await assignLine(tx, user, id, items);
      const [l] = await tx.select().from(bankStatementLines).where(eq(bankStatementLines.id, id));
      await tx.update(bankStatementLines).set({ suggestions: [], updatedBy: user.id, updatedAt: new Date() }).where(eq(bankStatementLines.id, id));
      return { assigned: n, state: l.state, matchedAmount: l.matchedAmount };
    });
  }

  @Post('lines/:id/unassign')
  @HttpCode(200)
  async unassign(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    need(user, 'bank_statement_line', 'write');
    need(user, 'invoice_payment', 'delete');
    return db.transaction(async (tx) => {
      await this.line(tx, user, id);
      const n = await unassignLine(tx, user, id);
      const [l] = await tx.select().from(bankStatementLines).where(eq(bankStatementLines.id, id));
      const s = await suggestionsFor(tx, l);
      await tx.update(bankStatementLines).set({ suggestions: s.items, note: null }).where(eq(bankStatementLines.id, id));
      return { removed: n };
    });
  }

  @Post('lines/:id/return')
  @HttpCode(200)
  async bookReturn(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    need(user, 'bank_statement_line', 'write');
    need(user, 'invoice_payment', 'delete');
    const { paymentId } = RETURN.parse(body);
    return db.transaction(async (tx) => {
      await this.line(tx, user, id);
      return bookReturn(tx, user, id, paymentId);
    });
  }

  @Post('lines/:id/ignore')
  @HttpCode(200)
  async ignore(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    need(user, 'bank_statement_line', 'write');
    const { note } = NOTE.parse(body ?? {});
    await db.transaction(async (tx) => {
      await this.line(tx, user, id);
      await tx.update(bankStatementLines).set({ state: 'ignored', note: note || 'ohne Beleg', updatedBy: user.id, updatedAt: new Date() }).where(eq(bankStatementLines.id, id));
    });
    return { ok: true };
  }

  @Post('lines/:id/reopen')
  @HttpCode(200)
  async reopen(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    need(user, 'bank_statement_line', 'write');
    await db.transaction(async (tx) => {
      const l = await this.line(tx, user, id);
      if (l.state !== 'ignored') throw new UserError('Nur Umsätze ohne Beleg lassen sich wieder öffnen', 409);
      await tx.update(bankStatementLines).set({ state: 'open', note: null, updatedBy: user.id, updatedAt: new Date() }).where(eq(bankStatementLines.id, id));
      const [fresh] = await tx.select().from(bankStatementLines).where(eq(bankStatementLines.id, id));
      const s = await suggestionsFor(tx, fresh);
      await tx.update(bankStatementLines).set({ suggestions: s.items, partnerId: s.partnerId }).where(eq(bankStatementLines.id, id));
    });
    return { ok: true };
  }

  @Post('rematch')
  @HttpCode(200)
  async rematch(@CurrentUser() user: UserContext) {
    need(user, 'bank_statement_line', 'write');
    need(user, 'invoice_payment', 'create');
    const matched = await db.transaction((tx) => autoMatch(tx, user));
    return { matched };
  }

  /**
   * Offene Belege für die Suche im Bankabgleich. kind=in (Zahlungseingang): Kundenrechnungen und Gutschriften von Lieferanten
   * (Erstattung, Logikprüfung 2, Punkt 5); kind=out (Abbuchung): Eingangsrechnungen und Erstattungen an Kunden. Mit Suchbegriff auch
   * Belege der Gegenrichtung mit `net: true` – sie werden mit den übrigen verrechnet („Rechnung minus Gutschrift“, Punkt 6).
   */
  @Get('open-items')
  async openItems(@CurrentUser() user: UserContext, @Query('q') q = '', @Query('kind') kind = 'in') {
    need(user, 'bank_statement_line', 'read');
    const term = `%${q.trim()}%`;
    const filtered = !!q.trim();
    const incoming = kind !== 'out';
    const same = incoming
      ? [...(await this.openInvoices(user, 'receivable', term, filtered)), ...(await this.vendorItems(user, 'credits', term, filtered))]
      : [...(await this.vendorItems(user, 'bills', term, filtered)), ...(await this.openInvoices(user, 'refund', term, filtered))];
    const opposite = !filtered
      ? []
      : incoming
        ? [...(await this.openInvoices(user, 'refund', term, true)), ...(await this.vendorItems(user, 'bills', term, true))]
        : [...(await this.openInvoices(user, 'receivable', term, true)), ...(await this.vendorItems(user, 'credits', term, true))];
    return { items: [...same, ...opposite.slice(0, 10).map((i) => ({ ...i, label: `Verrechnen: ${i.label}`, net: true }))] };
  }

  /** freigegebene Eingangsrechnungen (offen > 0) bzw. Gutschriften von Lieferanten (offen < 0, Betrag ohne Vorzeichen) */
  private async vendorItems(user: UserContext, which: 'bills' | 'credits', term: string, filtered: boolean) {
    const rows = await db
      .select({ id: vendorBills.id, number: vendorBills.number, vendorRef: vendorBills.vendorRef, amount: vendorBills.amountResidual, due: vendorBills.dueDate, partnerName: partners.name })
      .from(vendorBills)
      .leftJoin(partners, eq(partners.id, vendorBills.partnerId))
      .where(
        and(
          eq(vendorBills.state, 'approved'),
          which === 'bills' ? gt(vendorBills.amountResidual, '0') : sql`${vendorBills.amountResidual} < 0`,
          inArray(vendorBills.companyId, user.companyIds),
          filtered ? or(ilike(vendorBills.number, term), ilike(vendorBills.vendorRef, term), ilike(partners.name, term)) : sql`true`,
        ),
      )
      .orderBy(asc(vendorBills.dueDate))
      .limit(20);
    return rows.map((b) => ({
      model: 'vendor_bill',
      id: b.id,
      label: `${which === 'credits' ? 'Erstattung ' : ''}${b.number} · ${b.partnerName ?? '—'}${b.vendorRef ? ` · ${which === 'credits' ? 'Gutschrift' : 'Rg.'} ${b.vendorRef}` : ''}`,
      amount: Math.abs(Number(b.amount)),
      due: b.due,
    }));
  }

  /** offene Forderungen bzw. Erstattungen (Gutschriften und Rechnungen mit negativem Betrag, etwa eine Schlussrechnung mit Guthaben) */
  private async openInvoices(user: UserContext, direction: 'receivable' | 'refund', term: string, filtered: boolean) {
    const refund = sql`((${invoices.kind} = 'credit_note') <> (${invoices.amountTotal} < 0))`;
    const rows = await db
      .select({ id: invoices.id, number: invoices.number, residual: invoices.amountResidual, fees: sql<string>`greatest(${invoices.dunningFees} - ${invoices.dunningFeesPaid}, 0)`, due: invoices.dueDate, skontoUntil: invoices.skontoUntil, skontoAmount: sql<string>`greatest(${invoices.skontoAmount} - ${skontoTakenSql()}, 0)`, partnerName: partners.name })
      .from(invoices)
      .innerJoin(partners, eq(partners.id, invoices.partnerId))
      .where(
        and(
          direction === 'refund' ? refund : sql`NOT ${refund}`,
          eq(invoices.state, 'posted'),
          gt(invoices.amountResidual, '0'),
          inArray(invoices.companyId, user.companyIds),
          filtered ? or(ilike(invoices.number, term), ilike(partners.name, term), sql`${invoices.amountResidual}::text = replace(replace(${term.replace(/%/g, '')}, '.', ''), ',', '.')`) : sql`true`,
        ),
      )
      .orderBy(asc(invoices.dueDate))
      .limit(20);
    return rows.map((r) => ({
      model: 'invoice',
      id: r.id,
      label: `${direction === 'refund' ? 'Erstattung ' : ''}${r.number} · ${r.partnerName}${Number(r.fees) > 0 ? ` (zzgl. Mahngebühren ${Number(r.fees).toLocaleString('de-DE', { style: 'currency', currency: 'EUR' })})` : ''}`,
      // offener Betrag samt offener Mahngebühren; die Zuordnung teilt den Überschuss als Mahngebühr ab
      amount: Number(r.residual) + Number(r.fees),
      due: r.due,
      skontoUntil: r.skontoUntil,
      // was vom vereinbarten Skonto noch übrig ist (Logikprüfung 2, Punkt 10)
      skontoAmount: Number(r.skontoAmount),
    }));
  }

  private async line(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], user: UserContext, id: number) {
    const [l] = await tx.select().from(bankStatementLines).where(eq(bankStatementLines.id, id));
    if (!l || (l.companyId != null && !user.companyIds.includes(l.companyId))) throw new UserError('Kontoumsatz nicht gefunden', 404);
    return l;
  }
}
