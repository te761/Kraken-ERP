/**
 * Serviceverträge (Wartung, Service, Miete, Lizenz …): Laufzeit mit Verlängerung und Kündigungsfrist,
 * wiederkehrende Rechnungen und Termine vor Ort. Neutral – was gewartet wird, sagen Positionen, Geräte und Formular.
 */
import { and, eq, sql } from 'drizzle-orm';
import { serviceContractDevices, serviceContractLines, serviceContracts } from '../db/schema';
import { defineModel, HookContext, Options } from '../core/model';
import { UserError } from '../core/errors';
import { ensureProject, invoiceContract, runContractJobs, scheduleContract, today } from '../contracts/contracts';
import { fromProduct, needDescription, TAX } from './billing';
import { listPrice, partnerPriceList } from './pricing';

const STATES: Options = [
  ['draft', 'Entwurf'],
  ['active', 'Läuft'],
  ['notice', 'Gekündigt'],
  ['ended', 'Beendet'],
  ['cancelled', 'Storniert'],
];
const BILLING: Options = [
  ['0', 'keine wiederkehrende Rechnung'],
  ['1', 'monatlich'],
  ['2', 'alle 2 Monate'],
  ['3', 'vierteljährlich'],
  ['4', 'alle 4 Monate'],
  ['6', 'halbjährlich'],
  ['12', 'jährlich'],
  ['24', 'alle 2 Jahre'],
];
const SERVICE: Options = [
  ['0', 'keine Termine'],
  ['1', 'monatlich'],
  ['2', 'alle 2 Monate'],
  ['3', 'vierteljährlich'],
  ['4', 'alle 4 Monate'],
  ['6', 'halbjährlich'],
  ['12', 'jährlich'],
  ['18', 'alle 18 Monate'],
  ['24', 'alle 2 Jahre'],
  ['36', 'alle 3 Jahre'],
  ['48', 'alle 4 Jahre'],
  ['60', 'alle 5 Jahre'],
];
const de = (d: unknown) => (d ? new Date(`${String(d)}T12:00:00Z`).toLocaleDateString('de-DE', { timeZone: 'UTC', day: '2-digit', month: '2-digit', year: 'numeric' }) : '—');
// Auswahl liefert Text, die Spalte ist eine Zahl
const months = (data: Record<string, unknown>) => {
  for (const k of ['billingMonths', 'serviceMonths']) if (typeof data[k] === 'string') data[k] = Number(data[k]);
};

export const serviceContractModel = defineModel({
  name: 'service_contract',
  label: 'Servicevertrag',
  labelPlural: 'Serviceverträge',
  app: 'Verträge',
  icon: 'file-text',
  table: serviceContracts,
  displayField: 'number',
  order: '-id',
  companyField: 'companyId',
  readonlyIf: { state: ['ended', 'cancelled'] },
  calendar: { start: 'nextServiceOn', title: ['name', 'siteCity'], color: 'userId', filter: 'userId', initial: 'month' },
  groups: [
    { key: 'main', label: 'Vertrag' },
    { key: 'term', label: 'Laufzeit und Kündigung' },
    { key: 'billing', label: 'Abrechnung' },
    { key: 'lines', label: 'Positionen (Preis je Abrechnungszeitraum)' },
    { key: 'service', label: 'Termine vor Ort' },
    { key: 'site', label: 'Einsatzort' },
    { key: 'docs', label: 'Aufgaben und Rechnungen' },
    { key: 'notes', label: 'Notizen' },
  ],
  fields: {
    number: { label: 'Nummer', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    name: { label: 'Bezeichnung', type: 'char', required: true, maxLength: 200, list: true, search: true, group: 'main', help: 'z. B. „Wartung Heizungsanlage“ oder „Service Druckerflotte“' },
    partnerId: { label: 'Kunde', type: 'many2one', relation: 'partner', required: true, list: true, group: 'main' },
    state: { label: 'Status', type: 'selection', options: STATES, readonly: true, list: true, group: 'main' },
    businessAreaId: { label: 'Geschäftsbereich', type: 'many2one', relation: 'business_area', group: 'main' },
    userId: { label: 'Verantwortlich', type: 'many2one', relation: 'user', group: 'main', help: 'Bekommt die Erinnerungen vor Vertragsende, vor Ablauf der Kündigungsfrist und vor einer Preisanpassung' },
    startDate: { label: 'Beginn', type: 'date', required: true, list: true, group: 'term' },
    minTermMonths: { label: 'Mindestlaufzeit (Monate)', type: 'int', group: 'term', help: '0 = unbefristet (Kündigung zum Monatsende)' },
    renewMonths: { label: 'Verlängert sich um (Monate)', type: 'int', group: 'term', help: '0 = endet nach der Laufzeit' },
    noticeDays: { label: 'Kündigungsfrist (Tage)', type: 'int', group: 'term' },
    endDate: { label: 'Läuft bis', type: 'date', readonly: true, list: true, group: 'term', help: 'Ende der laufenden Periode – verlängert sich von selbst, solange nicht gekündigt' },
    noticeReceivedOn: { label: 'Kündigung eingegangen am', type: 'date', readonly: true, group: 'term', showIf: { state: ['notice', 'ended'] } },
    billingMonths: { label: 'Rechnung', type: 'selection', options: BILLING, required: true, group: 'billing' },
    billingMode: {
      label: 'Abrechnung',
      type: 'selection',
      required: true,
      group: 'billing',
      options: [
        ['advance', 'im Voraus'],
        ['arrears', 'nachträglich'],
      ],
    },
    nextInvoiceOn: { label: 'Nächste Rechnung am', type: 'date', list: true, group: 'billing', help: 'Leer = beim Aktivieren aus Beginn und Abrechnung' },
    amountPerPeriod: { label: 'Betrag je Zeitraum (netto)', type: 'money', readonly: true, list: true, group: 'billing' },
    amountPerYear: { label: 'Betrag im Jahr (netto)', type: 'money', readonly: true, group: 'billing' },
    priceAdjustPercent: { label: 'Preisanpassung % pro Jahr', type: 'decimal', group: 'billing', help: 'Positiv = Erhöhung; wird am Stichtag auf alle Positionen angewandt' },
    priceAdjustOn: { label: 'Nächste Preisanpassung am', type: 'date', group: 'billing', help: 'Leer = keine automatische Anpassung; danach automatisch +12 Monate. Hinweis an die Verantwortlichen 60 Tage vorher; verpasste Stichtage werden nachgeholt. Der neue Preis gilt ab dem Stichtag: Zeiträume, die vorher beginnen, kosten noch den alten Preis, ein Zeitraum über den Stichtag hinweg wird anteilig berechnet.' },
    paymentTermDays: { label: 'Zahlungsziel (Tage)', type: 'int', group: 'billing', help: 'Leer = vom Kunden' },
    lineIds: { label: 'Positionen', type: 'one2many', relation: 'service_contract_line', inverse: 'contractId', group: 'lines' },
    serviceMonths: { label: 'Termin vor Ort', type: 'selection', options: SERVICE, required: true, group: 'service' },
    nextServiceOn: { label: 'Nächster Termin', type: 'date', list: true, group: 'service', help: 'Leer = beim Aktivieren ein Intervall nach Beginn' },
    serviceLeadDays: { label: 'Aufgabe anlegen (Tage vorher)', type: 'int', group: 'service' },
    serviceTitle: { label: 'Bezeichnung des Termins', type: 'char', maxLength: 100, group: 'service', help: 'z. B. Wartung, Inspektion, Prüfung' },
    serviceHours: { label: 'Geplante Stunden', type: 'decimal', group: 'service' },
    formTemplateId: { label: 'Formular', type: 'many2one', relation: 'form_template', group: 'service', help: 'Protokoll, das „Mein Tag“ beim Termin anbietet' },
    deviceIds: {
      label: 'Geräte',
      type: 'many2many',
      relation: 'device',
      through: { table: serviceContractDevices, from: 'contractId', to: 'deviceId' },
      domain: { partnerId: 'partnerId' },
      group: 'service',
    },
    siteStreet: { label: 'Straße', type: 'char', maxLength: 200, group: 'site', help: 'Leer = Adresse des Kunden' },
    siteZip: { label: 'PLZ', type: 'char', maxLength: 20, group: 'site' },
    siteCity: { label: 'Ort', type: 'char', maxLength: 100, list: true, search: true, group: 'site' },
    projectId: { label: 'Projekt der Termine', type: 'many2one', relation: 'project', readonly: true, group: 'docs' },
    taskIds: { label: 'Termine (Aufgaben)', type: 'one2many', relation: 'task', inverse: 'serviceContractId', group: 'docs' },
    invoiceIds: { label: 'Rechnungen', type: 'one2many', relation: 'invoice', inverse: 'serviceContractId', group: 'docs' },
    notes: { label: 'Notizen (stehen auch in der Aufgabe)', type: 'text', group: 'notes' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
  },
  hooks: {
    async beforeCreate(data, ctx) {
      data.number = await ctx.nextSequence('service_contract');
      data.userId ??= ctx.user.id;
      months(data);
    },
    beforeWrite(data) {
      months(data);
    },
  },
  actions: [
    {
      key: 'activate',
      label: 'Aktivieren',
      primary: true,
      visibleIf: { state: 'draft' },
      async run(record, _input, ctx) {
        const [{ n }] = await ctx.tx
          .select({ n: sql<number>`count(*)::int` })
          .from(serviceContractLines)
          .where(and(eq(serviceContractLines.contractId, record.id as number), eq(serviceContractLines.active, true)));
        if (!n && Number(record.billingMonths) > 0) throw new UserError('Der Vertrag hat noch keine Positionen – sonst gäbe es leere Rechnungen', 400, { lineIds: 'Positionen fehlen' });
        await ctx.set({ state: 'active' });
        const [c] = await ctx.tx.select().from(serviceContracts).where(eq(serviceContracts.id, record.id as number));
        if (c.serviceMonths) await ensureProject(ctx.tx, c, ctx.user.id);
        await ctx.note('Vertrag aktiviert.');
        return `Läuft${c.endDate ? ` bis ${de(c.endDate)}` : ' unbefristet'}${c.nextInvoiceOn ? `, erste Rechnung am ${de(c.nextInvoiceOn)}` : ''}${c.nextServiceOn ? `, erster Termin am ${de(c.nextServiceOn)}` : ''}`;
      },
    },
    {
      key: 'invoice_now',
      label: 'Fällige Rechnungen erstellen',
      visibleIf: { state: ['active', 'notice'] },
      input: { upTo: { label: 'Fällig bis', type: 'date', required: true, help: 'Später = Rechnung schon jetzt erstellen (z. B. Jahresrechnung im Dezember)' } },
      defaults: () => ({ upTo: today() }),
      async run(record, input, ctx) {
        const ids = await invoiceContract(ctx.tx, record.id as number, input.upTo as string, ctx.user.id);
        if (!ids.length) {
          const [c] = await ctx.tx.select({ next: serviceContracts.nextInvoiceOn }).from(serviceContracts).where(eq(serviceContracts.id, record.id as number));
          return c.next ? `Nichts fällig – nächste Rechnung am ${de(c.next)}` : 'Keine weitere Rechnung (Vertrag endet)';
        }
        await ctx.note(`${ids.length} Rechnung${ids.length === 1 ? '' : 'en'} als Entwurf erstellt.`);
        return { message: `${ids.length} Rechnung${ids.length === 1 ? '' : 'en'} als Entwurf erstellt – bitte prüfen und buchen`, open: { model: 'invoice', id: ids[ids.length - 1] } };
      },
    },
    {
      key: 'schedule_now',
      label: 'Nächsten Termin jetzt anlegen',
      visibleIf: { state: ['active', 'notice'] },
      async run(record, _input, ctx) {
        const id = await scheduleContract(ctx.tx, record.id as number, today(), ctx.user.id, true);
        if (!id) return 'Kein Termin mehr fällig (keine Termine vereinbart oder Vertrag endet vorher)';
        await ctx.note('Termin als Aufgabe angelegt.');
        return { message: 'Termin als Aufgabe angelegt', open: { model: 'task', id } };
      },
    },
    {
      key: 'notice',
      label: 'Kündigung erfassen',
      visibleIf: { state: 'active' },
      input: { noticeReceivedOn: { label: 'Kündigung eingegangen am', type: 'date', required: true } },
      defaults: () => ({ noticeReceivedOn: today() }),
      async run(_record, input, ctx) {
        await ctx.set({ state: 'notice', noticeReceivedOn: input.noticeReceivedOn });
        const [c] = await ctx.tx.select({ end: serviceContracts.endDate }).from(serviceContracts).where(eq(serviceContracts.id, _record.id as number));
        await ctx.note(`Kündigung vom ${de(input.noticeReceivedOn)} – Vertrag endet am ${de(c.end)}.`);
        return `Gekündigt – frühestes Ende ${de(c.end)}`;
      },
    },
    {
      key: 'withdraw_notice',
      label: 'Kündigung zurücknehmen',
      visibleIf: { state: 'notice' },
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'active' });
        await ctx.note('Kündigung zurückgenommen.');
        return 'Vertrag läuft weiter';
      },
    },
    {
      key: 'cancel',
      label: 'Stornieren',
      visibleIf: { state: 'draft' },
      confirm: 'Den Vertragsentwurf stornieren?',
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'cancelled' });
        return 'Storniert';
      },
    },
  ],
  listActions: [
    {
      key: 'run_due',
      label: 'Fällige abrechnen und Termine anlegen',
      permission: 'write',
      async run(_input, ctx) {
        const r = await runContractJobs(ctx.tx);
        return {
          message: `${r.invoiced} Rechnung${r.invoiced === 1 ? '' : 'en'} als Entwurf, ${r.scheduled} Termin${r.scheduled === 1 ? '' : 'e'} angelegt${r.renewed ? `, ${r.renewed} verlängert` : ''}${r.ended ? `, ${r.ended} beendet` : ''}${r.adjusted ? `, ${r.adjusted} Preis(e) angepasst` : ''}`,
        };
      },
    },
  ],
});

export const serviceContractLineModel = defineModel({
  name: 'service_contract_line',
  label: 'Vertragsposition',
  labelPlural: 'Vertragspositionen',
  app: 'Verträge',
  table: serviceContractLines,
  companyVia: 'contractId',
  displayField: 'description',
  order: 'sequence',
  hideInMenu: true,
  fields: {
    contractId: { label: 'Vertrag', type: 'many2one', relation: 'service_contract', required: true, list: true },
    productId: { label: 'Produkt / Leistung', type: 'many2one', relation: 'product' },
    description: { label: 'Beschreibung', type: 'char', maxLength: 500, list: true, search: true, help: 'Leer = Produktname' },
    quantity: { label: 'Menge', type: 'decimal', required: true, list: true },
    uomId: { label: 'Einheit', type: 'many2one', relation: 'uom', list: true },
    unitPrice: { label: 'Preis je Zeitraum (netto)', type: 'money', list: true, help: 'Leer = Preis aus der Preisliste des Kunden, sonst Verkaufspreis des Produkts' },
    taxRate: { label: 'Umsatzsteuer', type: 'selection', options: TAX, help: 'Leer = Steuer des Produkts' },
    subtotal: { label: 'Betrag (netto)', type: 'money', readonly: true, list: true },
    sequence: { label: 'Reihenfolge', type: 'int' },
  },
  hooks: {
    async beforeCreate(data, ctx) {
      if (data.productId && (data.unitPrice === undefined || data.unitPrice === null)) await contractPrice(data, ctx, data.contractId as number);
      await fromProduct(data, ctx);
      needDescription(data);
    },
    async beforeWrite(data, old, ctx) {
      if (data.productId && data.productId !== old.productId) {
        if (data.unitPrice === undefined) await contractPrice(data, ctx, old.contractId as number);
        await fromProduct(data, ctx);
      }
    },
  },
});

/** Preis aus der Preisliste des Kunden (Verträge haben keinen Rabatt: er steckt im Preis) */
async function contractPrice(data: Record<string, unknown>, ctx: HookContext, contractId: number) {
  const [c] = await ctx.tx.select({ partnerId: serviceContracts.partnerId, companyId: serviceContracts.companyId }).from(serviceContracts).where(eq(serviceContracts.id, contractId));
  if (!c) return;
  const p = await listPrice(ctx.tx, await partnerPriceList(ctx.tx, c.partnerId, c.companyId), data.productId as number, data.quantity, null);
  if (p) data.unitPrice = (Math.round(Number(p.unitPrice) * (1 - Number(p.discount) / 100) * 100) / 100).toFixed(2);
}

