/**
 * Abwesenheiten: Urlaub, Krankheit, Sonderurlaub, Überstundenabbau …
 * Tage, Überschneidung, Genehmiger, AU-Pflicht, Urlaubskonto und die Wirkung auf die Tagesübersicht rechnet die Datenbank
 * (drizzle/0032_leave_logic.sql). Hier: Formulare, Freigabe-Knöpfe und wer was darf.
 */
import { sql } from 'drizzle-orm';
import { UserError } from '../core/errors';
import { defineModel, Options, UserContext } from '../core/model';
import { leaveAdjustments, leaves, leaveTypes, vacationNotices } from '../db/schema';
import type { Tx } from '../db/client';

const APP = 'Zeiterfassung';

export const LEAVE_STATES: Options = [
  ['requested', 'Beantragt'],
  ['approved', 'Genehmigt'],
  ['rejected', 'Abgelehnt'],
  ['cancelled', 'Storniert'],
];

export const DAY_PARTS: Options = [
  ['full', 'Ganzer Tag'],
  ['am', 'Vormittags (halber Tag)'],
  ['pm', 'Nachmittags (halber Tag)'],
];

const KINDS: Options = [
  ['vacation', 'Urlaub'],
  ['sick', 'Krankheit'],
  ['child_sick', 'Kind krank'],
  ['special', 'Sonderurlaub'],
  ['overtime', 'Überstundenabbau'],
  ['school', 'Berufsschule / Schulung'],
  ['unpaid', 'Unbezahlt'],
  ['other', 'Sonstiges'],
];

const EFFECTS: Options = [
  ['credit', 'Sollzeit gilt als gearbeitet'],
  ['none', 'Kein Soll an diesen Tagen (unbezahlt)'],
  ['overtime', 'Soll bleibt – geht vom Zeitkonto ab'],
];

/** Darf diese Person über den Antrag entscheiden? Eingetragene/r Genehmiger/in, Rolle Personal (leave.approve) oder Admin. */
/** Entscheiden darf: Personal/Admin, die eingetragene Person – und während ihrer Abwesenheit ihre Vertretung */
export async function mayDecide(tx: Tx, user: UserContext, record: Record<string, unknown>) {
  if (user.permissions.has('*') || user.permissions.has('leave.approve')) return true;
  if (record.approverId == null) return false;
  if (record.approverId === user.id) return true;
  const r = await tx.execute(sql`SELECT kraken_stand_in(${record.approverId as number}) AS who`);
  return (r.rows[0] as { who: number | null }).who === user.id;
}

export const leaveTypeModel = defineModel({
  name: 'leave_type',
  label: 'Abwesenheitsart',
  labelPlural: 'Abwesenheitsarten',
  app: APP,
  icon: 'settings',
  table: leaveTypes,
  displayField: 'name',
  order: 'sequence',
  fields: {
    name: { label: 'Name', type: 'char', required: true, maxLength: 60, list: true, search: true },
    kind: { label: 'Art', type: 'selection', required: true, options: KINDS, list: true },
    effect: { label: 'Wirkung auf die Arbeitszeit', type: 'selection', required: true, options: EFFECTS, list: true },
    deductsVacation: { label: 'Zählt als Urlaubstag', type: 'bool', list: true },
    needsApproval: { label: 'Braucht Genehmigung', type: 'bool', list: true, help: 'Ohne Genehmigung gilt der Eintrag sofort (z. B. Krankmeldung)' },
    selfService: { label: 'Mitarbeiter dürfen selbst eintragen', type: 'bool', list: true, help: 'In der App unter „Mein Urlaub“' },
    certificateAfterDays: {
      label: 'Nachweis nötig ab Tag',
      type: 'int',
      help: 'Kalendertage, ab denen ein Nachweis (z. B. AU) fehlt; 0 = immer, leer = nie. Krankheit: 3 (EntgFG § 5)',
    },
    lodasAbsenceKey: {
      label: 'LODAS: Ausfallschlüssel',
      type: 'char',
      maxLength: 4,
      list: true,
      help: 'Wie im LODAS-Mandanten angelegt (beim Steuerbüro erfragen). Ohne Schlüssel wird die Art nicht übergeben.',
    },
    lodasWageType: {
      label: 'LODAS: Lohnart (Stundenlöhner)',
      type: 'char',
      maxLength: 4,
      help: 'Lohnart für die bezahlten Ausfallstunden, z. B. Urlaubslohn oder Lohnfortzahlung; leer = nur Ausfallschlüssel',
    },
    sequence: { label: 'Reihenfolge', type: 'int' },
  },
});

export const leaveModel = defineModel({
  name: 'leave',
  label: 'Abwesenheit',
  labelPlural: 'Abwesenheiten',
  app: APP,
  icon: 'calendar',
  table: leaves,
  displayField: 'name',
  order: '-dateFrom',
  companyField: 'companyId',
  readonlyIf: { state: ['approved', 'rejected', 'cancelled'] },
  calendar: {
    start: 'dateFrom',
    end: 'dateTo',
    title: ['employeeId', 'typeId'],
    color: 'typeId',
    filter: 'employeeId',
    warn: { field: 'state', values: ['requested'], label: 'noch nicht genehmigt' },
    muted: { field: 'state', values: ['rejected', 'cancelled'] },
    holidays: true,
  },
  groups: [
    { key: 'main', label: 'Abwesenheit' },
    { key: 'decision', label: 'Genehmigung' },
  ],
  fields: {
    name: { label: 'Bezeichnung', type: 'char', readonly: true, list: false, search: true, group: 'main' },
    employeeId: { label: 'Mitarbeiter', type: 'many2one', relation: 'employee', required: true, list: true, search: true, group: 'main' },
    typeId: { label: 'Art', type: 'many2one', relation: 'leave_type', required: true, list: true, group: 'main' },
    dateFrom: { label: 'Von', type: 'date', required: true, list: true, group: 'main' },
    dateTo: { label: 'Bis', type: 'date', required: true, list: true, group: 'main' },
    dayPart: { label: 'Umfang', type: 'selection', options: DAY_PARTS, group: 'main', help: 'Halbe Tage nur, wenn Von = Bis' },
    days: { label: 'Arbeitstage', type: 'decimal', readonly: true, list: true, group: 'main', help: 'ohne Wochenenden und Feiertage' },
    state: { label: 'Status', type: 'selection', options: LEAVE_STATES, readonly: true, list: true, group: 'main' },
    certificateRequired: { label: 'Nachweis (AU) nötig', type: 'bool', readonly: true, group: 'main' },
    certificateReceived: { label: 'Nachweis liegt vor', type: 'bool', readonly: true, list: true, group: 'main' },
    note: { label: 'Bemerkung', type: 'char', maxLength: 500, group: 'main', help: 'Keine Diagnosen eintragen' },
    approverId: { label: 'Genehmigt durch', type: 'many2one', relation: 'user', group: 'decision', help: 'Leer = Rolle Personal' },
    decidedBy: { label: 'Entschieden von', type: 'many2one', relation: 'user', readonly: true, group: 'decision' },
    decidedAt: { label: 'Entschieden am', type: 'datetime', readonly: true, group: 'decision' },
    rejectReason: { label: 'Ablehnungsgrund', type: 'char', readonly: true, group: 'decision' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  hooks: {
    beforeCreate(data) {
      data.dayPart ??= 'full';
      if (data.dayPart !== 'full' && data.dateFrom !== data.dateTo) {
        throw new UserError('Halbe Tage gehen nur bei einem einzelnen Tag', 400, { dayPart: 'Nur wenn Von = Bis' });
      }
    },
  },
  actions: [
    {
      key: 'approve',
      label: 'Genehmigen',
      primary: true,
      permission: 'read',
      visibleIf: { state: 'requested' },
      async run(record, _input, ctx) {
        if (!(await mayDecide(ctx.tx, ctx.user, record))) throw new UserError('Diesen Antrag genehmigt jemand anderes', 403);
        await ctx.set({ state: 'approved', decidedBy: ctx.user.id });
        await ctx.note(`Genehmigt von ${ctx.user.name}.`);
        return 'Genehmigt';
      },
    },
    {
      key: 'reject',
      label: 'Ablehnen',
      permission: 'read',
      visibleIf: { state: 'requested' },
      input: { reason: { label: 'Grund', type: 'char', required: true, maxLength: 500 } },
      async run(record, input, ctx) {
        if (!(await mayDecide(ctx.tx, ctx.user, record))) throw new UserError('Über diesen Antrag entscheidet jemand anderes', 403);
        await ctx.set({ state: 'rejected', decidedBy: ctx.user.id, rejectReason: input.reason });
        await ctx.note(`Abgelehnt von ${ctx.user.name}: ${input.reason}`);
        return 'Abgelehnt';
      },
    },
    {
      key: 'certificate',
      label: 'Nachweis eingegangen',
      visibleIf: { certificateRequired: true, certificateReceived: false, state: 'approved' },
      async run(_record, _input, ctx) {
        await ctx.set({ certificateReceived: true });
        await ctx.note(`Nachweis (AU) eingegangen – vermerkt von ${ctx.user.name}.`);
        return 'Vermerkt';
      },
    },
    {
      key: 'cancel',
      label: 'Stornieren',
      visibleIf: { state: ['requested', 'approved'] },
      input: { reason: { label: 'Grund', type: 'char', maxLength: 300 } },
      async run(record, input, ctx) {
        await ctx.set({ state: 'cancelled' });
        await ctx.note(`Storniert von ${ctx.user.name}${input.reason ? `: ${input.reason}` : ''}.`);
        // Krankmeldung, die Urlaub gekürzt hatte: Die Datenbank stellt ihn wieder her (leave_sick_restore)
        const back = await ctx.tx.execute(sql`SELECT count(restored_leave_id)::int AS n, count(*)::int AS total FROM leave_sick_cuts WHERE sick_leave_id = ${record.id as number}`);
        const { n, total } = back.rows[0] as { n: number; total: number };
        if (total) return n === total ? 'Storniert – der gekürzte Urlaub steht wieder' : `Storniert – Urlaub ${n} von ${total} Abschnitten wiederhergestellt (siehe Hinweise am Urlaub)`;
        return 'Storniert';
      },
    },
  ],
});

export const leaveAdjustmentModel = defineModel({
  name: 'leave_adjustment',
  label: 'Urlaubskorrektur',
  labelPlural: 'Urlaubskorrekturen',
  app: APP,
  icon: 'edit',
  table: leaveAdjustments,
  displayField: 'reason',
  order: '-year',
  companyField: 'companyId',
  fields: {
    employeeId: { label: 'Mitarbeiter', type: 'many2one', relation: 'employee', required: true, list: true, search: true },
    year: { label: 'Jahr', type: 'int', required: true, list: true },
    days: { label: 'Tage (+/-)', type: 'decimal', required: true, list: true, help: 'z. B. Resturlaub bei Einführung oder Zusatzurlaub (Schwerbehinderung: 5 Tage)' },
    reason: { label: 'Grund', type: 'char', required: true, maxLength: 200, list: true, search: true },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  hooks: {
    beforeCreate(data) {
      data.year ??= new Date().getFullYear();
    },
  },
});

/** Vorschlag für das Urlaubsjahr eines Hinweises: bis Ende März das Vorjahr (Übertrag läuft noch), danach das laufende */
function noticeYear() {
  const n = new Date();
  return n.getMonth() < 3 ? n.getFullYear() - 1 : n.getFullYear();
}

export const vacationNoticeModel = defineModel({
  name: 'vacation_notice',
  label: 'Hinweis auf Resturlaub',
  labelPlural: 'Hinweise auf Resturlaub',
  app: APP,
  icon: 'bell',
  table: vacationNotices,
  displayField: 'notifiedOn',
  order: '-notifiedOn',
  companyField: 'companyId',
  fields: {
    employeeId: { label: 'Mitarbeiter', type: 'many2one', relation: 'employee', required: true, list: true, search: true },
    year: { label: 'Urlaubsjahr', type: 'int', required: true, list: true, help: 'Der Rest dieses Jahres verfällt zum Stichtag im Folgejahr – aber nur nach diesem Hinweis' },
    notifiedOn: { label: 'Hingewiesen am', type: 'date', required: true, list: true, help: 'Muss vor dem Stichtag liegen und so früh, dass der Urlaub noch genommen werden kann' },
    days: { label: 'Resturlaub laut Konto', type: 'decimal', readonly: true, list: true },
    note: { label: 'Bemerkung', type: 'char', maxLength: 300, help: 'z. B. „Schreiben ausgehändigt“, „E-Mail vom …“' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  hooks: {
    beforeCreate(data) {
      data.year ??= noticeYear();
      data.notifiedOn ??= new Date().toLocaleDateString('sv-SE');
    },
  },
  listActions: [
    {
      key: 'remind',
      label: 'Auf Resturlaub hinweisen',
      permission: 'create',
      input: {
        year: { label: 'Urlaubsjahr', type: 'int', required: true },
        employeeId: { label: 'Mitarbeiter', type: 'many2one', relation: 'employee', help: 'Leer = alle aktiven mit Resturlaub' },
        note: { label: 'Bemerkung', type: 'char', maxLength: 300 },
      },
      defaults: () => ({ year: noticeYear() }),
      async run(input, ctx) {
        const year = Number(input.year);
        if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new UserError('Bitte ein Urlaubsjahr angeben', 400, { year: 'Jahr fehlt' });
        const one = input.employeeId ? Number(input.employeeId) : null;
        const day = new Date().toLocaleDateString('sv-SE');
        const companies = `{${ctx.user.companyIds.filter(Number.isInteger).join(',')}}`;
        const res = await ctx.tx.execute(sql`
          SELECT e.id, e.user_id, b.remaining::float AS days, to_char(to_date((${year}::int + 1) || '-' || c.vacation_carry_until, 'YYYY-MM-DD'), 'DD.MM.YYYY') AS deadline
          FROM employees e
          JOIN companies c ON c.id = coalesce(e.company_id, (SELECT min(id) FROM companies))
          CROSS JOIN LATERAL leave_vacation_balance(e.id, ${year}::int) b
          WHERE e.active AND (e.exit_date IS NULL OR e.exit_date >= ${day}::date)
            AND (${one}::int IS NULL OR e.id = ${one}::int)
            AND coalesce(e.company_id, (SELECT min(id) FROM companies)) = ANY(${companies}::int[])
            AND b.remaining > 0
          ORDER BY e.id`);
        const rows = res.rows as { id: number; user_id: number | null; days: number; deadline: string }[];
        if (!rows.length) throw new UserError(one ? 'Für diesen Mitarbeiter ist kein Resturlaub offen' : `Niemand hat Resturlaub aus ${year}`, 400);
        let paper = 0;
        for (const r of rows) {
          const ins = await ctx.tx.execute(sql`
            INSERT INTO vacation_notices (employee_id, year, notified_on, note, created_by, updated_by)
            VALUES (${r.id}, ${year}, ${day}::date, ${(input.note as string) || null}, ${ctx.user.id}, ${ctx.user.id}) RETURNING id`);
          const id = (ins.rows[0] as { id: number }).id;
          const days = r.days.toLocaleString('de-DE', { maximumFractionDigits: 1 });
          if (r.user_id) {
            await ctx.tx.execute(sql`SELECT kraken_notify(ARRAY[${r.user_id}::int], ${`Resturlaub ${year}: ${days} ${r.days === 1 ? 'Tag' : 'Tage'}`},
              ${`Sie haben aus ${year} noch ${days} ${r.days === 1 ? 'Tag' : 'Tage'} Urlaub. Bitte beantragen und nehmen Sie ihn bis zum ${r.deadline}. `
                + 'Was bis dahin nicht genommen ist, verfällt (§ 7 Abs. 3 BUrlG) – es sei denn, Sie können ihn wegen Krankheit nicht nehmen.'},
              '/urlaub', 'leave.notice', 'vacation_notice', ${id}::int)`);
          } else paper++;
        }
        return {
          message: `${rows.length} ${rows.length === 1 ? 'Hinweis' : 'Hinweise'} auf den Resturlaub ${year} erfasst`
            + (paper ? ` – ${paper} ohne Benutzerkonto: bitte schriftlich aushändigen` : ''),
        };
      },
    },
  ],
});

/** Urlaubskonto eines Jahres (Datenbankfunktion) */
export async function vacationBalance(tx: { execute: (q: ReturnType<typeof sql>) => Promise<{ rows: unknown[] }> }, employeeId: number, year: number) {
  const res = await tx.execute(sql`SELECT * FROM leave_vacation_balance(${employeeId}::int, ${year}::int)`);
  const r = res.rows[0] as Record<string, string | number> | undefined;
  if (!r) return null;
  const n = (v: unknown) => Number(v ?? 0);
  return {
    year: n(r.year),
    entitlement: n(r.entitlement),
    adjusted: n(r.adjusted),
    carried: n(r.carried),
    expired: n(r.expired),
    taken: n(r.taken),
    planned: n(r.planned),
    remaining: n(r.remaining),
    carryUntil: String(r.carry_until).slice(0, 10),
  };
}
