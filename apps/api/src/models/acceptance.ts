/**
 * Abnahme und Mängel (App Projekte): Mit der Abnahme wird die Vergütung fällig (§ 641 BGB), die Gefahr geht über und die
 * Gewährleistung beginnt (§ 634a BGB: 5 Jahre bei Bauwerken, § 13 Abs. 4 VOB/B: 4 Jahre).
 *  - Abnahme: verlangen (Schreiben mit Frist), erfassen (förmlich mit Protokoll und Unterschrift, Teilabnahme, fiktiv nach
 *    Fristablauf, schlüssig) oder verweigert; Vorbehalte (bekannte Mängel, Vertragsstrafe); Gewährleistung bis
 *  - Mangel: Frist, Verantwortliche, Nachunternehmer (Rückgriff), behoben → Beseitigung abgenommen; Verjährung je Mangel
 * Regeln, Phase, Verjährung, Wirkung auf Sicherheitseinbehalt und Bürgschaften sowie Erinnerungen stehen in der
 * Datenbank (Migration 0173). Wer Mängel nicht erfasst (Monteure), sieht nur die ihm zugewiesenen.
 */
import { and, asc, eq, sql } from 'drizzle-orm';
import type { Content } from 'pdfmake/interfaces';
import { acceptances, attachments, defects, partners, saleOrders } from '../db/schema';
import { defineModel, Options, UserContext } from '../core/model';
import { UserError } from '../core/errors';
import { formatDate, GREY, mm, money } from '../core/pdf';
import { addressOf } from '../billing/invoicing';
import { isRenderableImage } from './fieldservice';

const APP = 'Projekte';
const RED = '#b3261e';

export const ACCEPTANCE_KINDS: Options = [
  ['formal', 'Förmliche Abnahme (gemeinsam, mit Protokoll)'],
  ['partial', 'Teilabnahme (in sich abgeschlossener Teil)'],
  ['fictitious', 'Fiktive Abnahme (Frist abgelaufen, § 640 Abs. 2 BGB)'],
  ['implied', 'Durch schlüssiges Verhalten (z. B. Nutzung, vorbehaltlose Zahlung)'],
];

export const ACCEPTANCE_BASES: Options = [
  ['vob', 'VOB/B (Gewährleistung 4 Jahre)'],
  ['bgb', 'BGB-Werkvertrag (Gewährleistung 5 Jahre bei Bauwerken)'],
];

export const ACCEPTANCE_STATES: Options = [
  ['draft', 'Vorbereitet'],
  ['requested', 'Abnahme verlangt'],
  ['accepted', 'Abgenommen'],
  ['refused', 'Verweigert'],
];

export const DEFECT_STATES: Options = [
  ['open', 'Offen'],
  ['in_progress', 'In Arbeit'],
  ['fixed', 'Behoben – Abnahme der Beseitigung offen'],
  ['closed', 'Erledigt (Beseitigung abgenommen)'],
  ['rejected', 'Zurückgewiesen (kein Mangel)'],
];

export const DEFECT_PHASES: Options = [
  ['execution', 'Während der Ausführung'],
  ['acceptance', 'Bei der Abnahme'],
  ['warranty', 'In der Gewährleistung'],
  ['late', 'Nach Ablauf der Gewährleistung (Kulanz)'],
];

const OPEN_DEFECT = ['open', 'in_progress', 'fixed'];
const label = (opts: Options, v: unknown) => opts.find(([k]) => k === v)?.[1] ?? '';
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** Frist zur Abnahme: 12 Werktage (Montag bis Samstag) ab heute – § 12 Abs. 1 VOB/B */
export function workdaysFrom(start: string, days: number) {
  const d = new Date(`${start}T12:00:00Z`);
  let n = 0;
  while (n < days) {
    d.setUTCDate(d.getUTCDate() + 1);
    if (d.getUTCDay() !== 0) n++;
  }
  return d.toISOString().slice(0, 10);
}

/** Wer Mängel nicht erfasst, sieht nur die ihm zugewiesenen */
export function ownDefects(user: UserContext) {
  const p = user.permissions;
  if (p.has('*') || p.has('defect.create') || p.has('defect.*')) return undefined;
  return sql`(${defects.responsibleUserId} = ${user.id})`;
}

const signatureLine = (caption: string): Content => ({
  stack: [{ canvas: [{ type: 'line', x1: 0, y1: 0, x2: 200, y2: 0, lineWidth: 0.6, lineColor: GREY }] }, { text: caption, fontSize: 8, color: GREY }],
});

const factsTable = (facts: [string, string][]): Content => ({
  table: { widths: [mm(42), '*'], body: facts.filter(([, v]) => v).map(([k, v]) => [{ text: k, color: GREY }, v]) },
  layout: 'noBorders',
});

/* ───────────── Abnahme ───────────── */

export const acceptanceModel = defineModel({
  name: 'acceptance',
  label: 'Abnahme',
  labelPlural: 'Abnahmen',
  app: APP,
  icon: 'file-signature',
  table: acceptances,
  displayField: 'number',
  order: '-number',
  companyField: 'companyId',
  readonlyIf: { state: 'accepted' },
  calendar: {
    start: 'appointmentAt',
    title: ['number', 'partnerId'],
    color: 'partnerId',
    filter: 'projectId',
    warn: { field: 'state', values: ['requested'], label: 'Abnahme verlangt' },
    muted: { field: 'state', values: ['accepted', 'refused'] },
    holidays: true,
  },
  groups: [
    { key: 'main', label: 'Abnahme' },
    { key: 'appointment', label: 'Termin und Teilnehmer' },
    { key: 'result', label: 'Ergebnis und Vorbehalte' },
    { key: 'defects', label: 'Mängel' },
    { key: 'notes', label: 'Notizen' },
  ],
  fields: {
    number: { label: 'Nummer', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    name: { label: 'Gegenstand', type: 'char', maxLength: 200, list: true, search: true, group: 'main', help: 'z. B. „Schlussabnahme“ oder „Teilabnahme Bauabschnitt 2“' },
    saleOrderId: { label: 'Auftrag', type: 'many2one', relation: 'sale_order', list: true, group: 'main', help: 'Nur beauftragte Aufträge. Kunde und Projekt kommen vom Auftrag' },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project', list: true, group: 'main' },
    partnerId: { label: 'Kunde', type: 'many2one', relation: 'partner', list: true, group: 'main', help: 'leer = vom Auftrag bzw. Projekt' },
    state: { label: 'Status', type: 'selection', options: ACCEPTANCE_STATES, readonly: true, list: true, group: 'main' },
    kind: { label: 'Art', type: 'selection', options: ACCEPTANCE_KINDS, required: true, group: 'main' },
    basis: {
      label: 'Vertragsgrundlage',
      type: 'selection',
      options: ACCEPTANCE_BASES,
      required: true,
      group: 'main',
      help: 'Bei Verbrauchern ist die VOB/B nur wirksam, wenn sie ausdrücklich vereinbart und ausgehändigt wurde – sonst BGB',
    },
    warrantyYears: { label: 'Gewährleistung (Jahre)', type: 'int', group: 'main', help: 'leer = VOB/B 4 Jahre, BGB 5 Jahre; eine vertraglich andere Frist hier eintragen' },
    scope: { label: 'Leistungsumfang', type: 'text', group: 'main', help: 'Was abgenommen wird – bei einer Teilabnahme der abgeschlossene Teil' },
    requestedOn: { label: 'Abnahme verlangt am', type: 'date', readonly: true, group: 'appointment', showIf: { requestedOn: { not: null } } },
    deadline: { label: 'Frist zur Abnahme', type: 'date', list: true, group: 'appointment', showIf: { state: ['requested', 'refused'] }, help: 'Nach Ablauf ohne Verweigerung mit Mängeln: fiktive Abnahme' },
    appointmentAt: { label: 'Abnahmetermin', type: 'datetime', list: true, group: 'appointment' },
    location: { label: 'Ort', type: 'char', maxLength: 200, group: 'appointment', help: 'leer = Baustelle des Projekts' },
    customerRepresentative: { label: 'Für den Auftraggeber', type: 'char', maxLength: 150, group: 'appointment', help: 'Name und Funktion, z. B. Bauleitung' },
    ourRepresentative: { label: 'Für uns', type: 'char', maxLength: 150, group: 'appointment' },
    participants: { label: 'Weitere Teilnehmer', type: 'text', group: 'appointment', help: 'z. B. Architekt, Sachverständiger, Nachunternehmer' },
    acceptedOn: { label: 'Abgenommen am', type: 'date', readonly: true, list: true, group: 'result', showIf: { state: 'accepted' } },
    warrantyEnd: { label: 'Gewährleistung bis', type: 'date', readonly: true, list: true, group: 'result', showIf: { state: 'accepted' } },
    reservations: { label: 'Vorbehalte', type: 'text', group: 'result', help: 'Bekannte Mängel und andere Vorbehalte – ohne Vorbehalt gehen Rechte verloren (§ 640 Abs. 3 BGB)' },
    penaltyReserved: { label: 'Vertragsstrafe vorbehalten', type: 'bool', group: 'result', help: 'Muss bei der Abnahme erklärt werden (§ 341 Abs. 3 BGB, § 11 Abs. 4 VOB/B)' },
    refusedOn: { label: 'Verweigert am', type: 'date', readonly: true, group: 'result', showIf: { state: 'refused' } },
    refusalReason: { label: 'Grund der Verweigerung', type: 'text', readonly: true, group: 'result', showIf: { state: 'refused' } },
    signedBy: { label: 'Unterschrieben von', type: 'char', readonly: true, group: 'result', showIf: { signedBy: { not: null } } },
    signedAt: { label: 'Unterschrieben am', type: 'datetime', readonly: true, group: 'result', showIf: { signedBy: { not: null } } },
    openDefects: { label: 'Offene Mängel', type: 'int', readonly: true, list: true, group: 'defects' },
    defectIds: { label: 'Mängel', type: 'one2many', relation: 'defect', inverse: 'acceptanceId', group: 'defects' },
    notes: { label: 'Interne Notizen', type: 'text', group: 'notes' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, group: 'main', help: 'vom Auftrag bzw. Projekt' },
  },
  hooks: {
    async beforeCreate(data, ctx) {
      data.number = await ctx.nextSequence('acceptance');
      if (!data.kind) data.kind = 'formal';
      if (!data.basis) data.basis = 'vob';
    },
  },
  actions: [
    {
      key: 'request',
      label: 'Abnahme verlangen',
      visibleIf: { state: ['draft', 'refused'] },
      input: {
        requestedOn: { label: 'Datum des Schreibens', type: 'date', required: true },
        deadline: { label: 'Frist zur Abnahme', type: 'date', required: true, help: 'Angemessen; bei VOB/B 12 Werktage (§ 12 Abs. 1)' },
        appointmentAt: { label: 'Vorgeschlagener Termin', type: 'datetime' },
      },
      defaults: () => ({ requestedOn: today(), deadline: workdaysFrom(today(), 12) }),
      async run(record, input, ctx) {
        await ctx.set({ state: 'requested', requestedOn: input.requestedOn, deadline: input.deadline, ...(input.appointmentAt ? { appointmentAt: input.appointmentAt } : {}) });
        await ctx.note(`Abnahme verlangt am ${formatDate(input.requestedOn)}, Frist bis ${formatDate(input.deadline)}.`);
        return `Abnahme verlangt – Frist bis ${formatDate(input.deadline)}. Das Schreiben an den Kunden: Drucken`;
      },
    },
    {
      key: 'accept',
      label: 'Abnahme erfassen',
      primary: true,
      visibleIf: { state: ['draft', 'requested', 'refused'] },
      input: {
        kind: { label: 'Art', type: 'selection', options: ACCEPTANCE_KINDS, required: true },
        acceptedOn: { label: 'Abgenommen am', type: 'date', help: 'Fiktive Abnahme: gilt mit Ablauf der Frist' },
        customerRepresentative: { label: 'Für den Auftraggeber', type: 'char', maxLength: 150 },
        reservations: { label: 'Vorbehalte', type: 'text', help: 'Offene Mängel des Auftrags kommen automatisch ins Protokoll' },
        penaltyReserved: { label: 'Vertragsstrafe vorbehalten', type: 'bool' },
        signedBy: { label: 'Name des Unterzeichners', type: 'char', maxLength: 150, help: 'Nur mit Unterschrift' },
        signature: { label: 'Unterschrift des Auftraggebers', type: 'signature' },
      },
      defaults: (record) => {
        const overdue = record.state === 'requested' && typeof record.deadline === 'string' && record.deadline < today();
        return {
          kind: overdue ? 'fictitious' : record.kind === 'fictitious' ? 'formal' : record.kind,
          acceptedOn: overdue ? record.deadline : today(),
          customerRepresentative: record.customerRepresentative,
          reservations: record.reservations,
          penaltyReserved: record.penaltyReserved,
          signedBy: record.customerRepresentative,
        };
      },
      async run(record, input, ctx) {
        const signedBy = text(input.signedBy);
        if (input.signature) {
          if (!signedBy) throw new UserError('Bitte den Namen des Unterzeichners angeben', 400, { signedBy: 'Pflicht mit Unterschrift' });
          const png = Buffer.from(String(input.signature).split(',')[1] ?? '', 'base64');
          if (!isRenderableImage(png, 'image/png')) throw new UserError('Die Unterschrift ist kein gültiges Bild', 400, { signature: 'Bitte erneut unterschreiben' });
          await ctx.attach({ name: `Unterschrift ${record.number}.png`, mimeType: 'image/png', data: png, purpose: 'signature' });
        }
        await ctx.set({
          state: 'accepted',
          kind: input.kind,
          acceptedOn: input.acceptedOn || null,
          customerRepresentative: text(input.customerRepresentative),
          reservations: text(input.reservations),
          penaltyReserved: input.penaltyReserved === true,
          signedBy: input.signature ? signedBy : null,
          signedAt: input.signature ? new Date() : null,
        });
        const [a] = await ctx.tx
          .select({ acceptedOn: acceptances.acceptedOn, warrantyEnd: acceptances.warrantyEnd, openDefects: acceptances.openDefects })
          .from(acceptances)
          .where(eq(acceptances.id, record.id as number));
        const parts = [`Abgenommen am ${formatDate(a.acceptedOn)} – Gewährleistung bis ${formatDate(a.warrantyEnd)}`];
        if (a.openDefects) parts.push(`${a.openDefects} ${a.openDefects === 1 ? 'Mangel ist' : 'Mängel sind'} vorbehalten`);
        if (record.saleOrderId) {
          const res = await ctx.tx.execute(sql`
            SELECT count(*)::int AS n, to_char(max(retention_until), 'DD.MM.YYYY') AS until FROM invoices
            WHERE order_id = ${record.saleOrderId as number} AND state IN ('posted', 'paid') AND retention_amount > 0 AND retention_released_on IS NULL`);
          const r = res.rows[0] as { n: number; until: string | null };
          if (r.n) parts.push(`Sicherheitseinbehalt (${r.n} Rechnung${r.n === 1 ? '' : 'en'}) bis ${r.until}`);
        }
        await ctx.note(`${parts.join('. ')}.${input.signature ? ` Unterschrieben von ${signedBy}.` : ''}`);
        return parts.join('. ');
      },
    },
    {
      key: 'refuse',
      label: 'Abnahme verweigert',
      visibleIf: { state: ['draft', 'requested'] },
      input: {
        refusedOn: { label: 'Verweigert am', type: 'date', required: true },
        refusalReason: {
          label: 'Vom Kunden genannte Mängel',
          type: 'text',
          required: true,
          help: 'Eine Verweigerung ohne Angabe eines Mangels verhindert die fiktive Abnahme nicht (§ 640 Abs. 2 BGB). Die Mängel bitte zusätzlich als Mängel erfassen',
        },
      },
      defaults: () => ({ refusedOn: today() }),
      async run(record, input, ctx) {
        await ctx.set({ state: 'refused', refusedOn: input.refusedOn, refusalReason: text(input.refusalReason) });
        await ctx.note(`Abnahme verweigert am ${formatDate(input.refusedOn)}: ${text(input.refusalReason) ?? ''}`);
        return 'Verweigerung erfasst – nach der Beseitigung erneut „Abnahme verlangen“';
      },
    },
    {
      key: 'addDefect',
      label: 'Mangel erfassen',
      permission: 'read',
      requires: 'defect.create',
      input: {
        title: { label: 'Mangel', type: 'char', required: true, maxLength: 200, help: 'kurz, z. B. „Fuge an der Fensterbank offen“' },
        location: { label: 'Ort / Bauteil', type: 'char', maxLength: 200 },
        essential: { label: 'Wesentlicher Mangel', type: 'bool', help: 'Nur wegen wesentlicher Mängel darf die Abnahme verweigert werden' },
        dueDate: { label: 'Frist zur Beseitigung', type: 'date' },
        subcontractorId: { label: 'Nachunternehmer', type: 'many2one', relation: 'partner', help: 'Wer den Mangel verursacht hat (Rückgriff)' },
      },
      async run(record, input, ctx) {
        const number = await ctx.nextSequence('defect');
        const [d] = await ctx.tx
          .insert(defects)
          .values({
            number,
            title: String(input.title).trim().slice(0, 200),
            location: text(input.location),
            essential: input.essential === true,
            dueDate: (input.dueDate as string) || null,
            subcontractorId: (input.subcontractorId as number) || null,
            acceptanceId: record.id as number,
            reportedOn: today(),
            reportedBy: (record.customerRepresentative as string) ?? null,
            createdBy: ctx.user.id,
            updatedBy: ctx.user.id,
          })
          .returning({ id: defects.id });
        return { message: `Mangel ${number} erfasst`, open: { model: 'defect', id: d.id } };
      },
    },
  ],
  /** Aufforderung zur Abnahme (verlangt) bzw. Abnahmeprotokoll mit Mängeln, Vorbehalten und Unterschriften */
  async pdfDocument(record, { tx }) {
    const disp = (record._display ?? {}) as Record<string, string>;
    const [partner] = await tx.select().from(partners).where(eq(partners.id, record.partnerId as number));
    const [order] = record.saleOrderId
      ? await tx.select({ number: saleOrders.number, name: saleOrders.name, customerRef: saleOrders.customerRef }).from(saleOrders).where(eq(saleOrders.id, record.saleOrderId as number))
      : [];
    const subjectOf = [order ? `Auftrag ${order.number}${order.name ? ` – ${order.name}` : ''}` : '', disp.projectId ? `Projekt ${disp.projectId}` : ''].filter(Boolean).join(', ');
    const info: [string, string][] = [
      ['Abnahme', String(record.number)],
      ...(order?.customerRef ? [['Ihre Bestellung', order.customerRef] as [string, string]] : []),
      ['Datum', formatDate(record.state === 'requested' ? record.requestedOn : (record.acceptedOn ?? record.refusedOn ?? today()))],
    ];
    const recipient = partner ? addressOf(partner) : [];
    const vob = record.basis === 'vob';

    if (record.state === 'requested') {
      const body: Content[] = [
        { text: 'Sehr geehrte Damen und Herren,', margin: [0, 0, 0, mm(3)] },
        {
          text:
            `die Leistungen${subjectOf ? ` aus ${subjectOf}` : ''}${record.name ? ` („${record.name}“)` : ''} sind fertiggestellt. ` +
            `Wir bitten Sie, die Leistungen bis zum ${formatDate(record.deadline)} abzunehmen` +
            (vob ? ' (§ 12 Abs. 1 VOB/B).' : ' (§ 640 Abs. 1 BGB).'),
          margin: [0, 0, 0, mm(3)],
        },
      ];
      if (record.scope) body.push({ text: [{ text: 'Leistungsumfang: ', bold: true }, String(record.scope)], margin: [0, 0, 0, mm(3)] });
      if (record.appointmentAt) {
        const at = new Date(record.appointmentAt as string).toLocaleString('de-DE', { timeZone: 'Europe/Berlin', dateStyle: 'full', timeStyle: 'short' });
        body.push({ text: `Für eine gemeinsame Abnahme schlagen wir ${at} Uhr${record.location ? ` (${record.location})` : ''} vor. Bitte bestätigen Sie den Termin oder nennen Sie uns einen anderen innerhalb der Frist.`, margin: [0, 0, 0, mm(3)] });
      }
      body.push({
        text:
          'Hinweis: Erklären Sie innerhalb der Frist weder die Abnahme, noch verweigern Sie sie unter Angabe mindestens eines Mangels, ' +
          'gilt das Werk als abgenommen (§ 640 Abs. 2 BGB). Mit der Abnahme beginnt die Verjährungsfrist für Mängelansprüche' +
          (vob ? ` (${record.warrantyYears ?? 4} Jahre, § 13 Abs. 4 VOB/B).` : ` (${record.warrantyYears ?? 5} Jahre, § 634a BGB).`),
        margin: [0, 0, 0, mm(3)],
        fontSize: 9,
      });
      body.push({ text: 'Mit freundlichen Grüßen', margin: [0, mm(4), 0, 0] });
      if (record.ourRepresentative) body.push({ text: String(record.ourRepresentative), margin: [0, mm(10), 0, 0] });
      return { subject: `Aufforderung zur Abnahme${subjectOf ? ` – ${subjectOf}` : ''}`, recipient, info, body, fileName: `Aufforderung_Abnahme_${record.number}.pdf` };
    }

    // Abnahmeprotokoll
    const list = await tx
      .select()
      .from(defects)
      .where(and(eq(defects.acceptanceId, record.id as number), eq(defects.active, true), sql`${defects.phase} IN ('acceptance', 'execution')`))
      .orderBy(asc(defects.number));
    const facts: [string, string][] = [
      ['Auftraggeber', partner?.name ?? ''],
      ['Auftrag', order ? `${order.number}${order.name ? ` – ${order.name}` : ''}` : ''],
      ['Projekt', disp.projectId ?? ''],
      ['Gegenstand', String(record.name ?? '')],
      ['Leistungsumfang', String(record.scope ?? '')],
      ['Art der Abnahme', label(ACCEPTANCE_KINDS, record.kind)],
      ['Vertragsgrundlage', label(ACCEPTANCE_BASES, record.basis)],
      ['Termin', record.appointmentAt ? new Date(record.appointmentAt as string).toLocaleString('de-DE', { timeZone: 'Europe/Berlin', dateStyle: 'medium', timeStyle: 'short' }) : ''],
      ['Ort', String(record.location ?? '')],
      ['Für den Auftraggeber', String(record.customerRepresentative ?? '')],
      ['Für den Auftragnehmer', String(record.ourRepresentative ?? '')],
      ['Weitere Teilnehmer', String(record.participants ?? '')],
    ];
    const body: Content[] = [factsTable(facts)];
    body.push({ text: 'Festgestellte Mängel', style: 'section' });
    if (list.length) {
      const head = ['Nr.', 'Mangel', 'Ort', 'Frist', 'Stand'].map((t) => ({ text: t, bold: true, color: GREY, fontSize: 8.5 }));
      body.push({
        table: {
          headerRows: 1,
          widths: [mm(20), '*', mm(32), mm(20), mm(30)],
          body: [
            head,
            ...list.map((d) => [
              d.number,
              { stack: [{ text: d.title, bold: d.essential }, ...(d.description ? [{ text: d.description, fontSize: 7.5 }] : []), ...(d.essential ? [{ text: 'wesentlich', fontSize: 7.5, color: RED }] : [])] },
              d.location ?? '',
              formatDate(d.dueDate),
              label(DEFECT_STATES, d.state).split(' (')[0].split(' – ')[0],
            ]),
          ],
        },
        layout: 'lightHorizontalLines',
      });
    } else body.push({ text: 'Keine.', color: GREY });
    if (record.reservations) body.push({ text: 'Vorbehalte', style: 'section' }, { text: String(record.reservations) });
    body.push({ text: `Vertragsstrafe: ${record.penaltyReserved ? 'vorbehalten' : 'nicht vorbehalten'}`, margin: [0, mm(2), 0, 0] });

    body.push({ text: 'Ergebnis', style: 'section' });
    if (record.state === 'accepted') {
      body.push({
        text: [
          { text: `Die Leistung ist am ${formatDate(record.acceptedOn)} abgenommen`, bold: true },
          list.some((d) => OPEN_DEFECT.includes(d.state)) || record.reservations ? ' – unter Vorbehalt der oben genannten Mängel und Vorbehalte. ' : '. ',
          `Die Verjährungsfrist für Mängelansprüche (${vob ? '§ 13 Abs. 4 VOB/B' : '§ 634a BGB'}) beträgt ${record.warrantyYears} Jahre und endet am ${formatDate(record.warrantyEnd)}.`,
        ],
      });
      if (record.kind === 'fictitious') {
        body.push({ text: `Die Abnahme wurde am ${formatDate(record.requestedOn)} mit Frist bis ${formatDate(record.deadline)} verlangt; der Auftraggeber hat sie nicht unter Angabe von Mängeln verweigert (§ 640 Abs. 2 BGB).`, margin: [0, mm(2), 0, 0] });
      }
    } else if (record.state === 'refused') {
      body.push({ text: [{ text: `Die Abnahme wurde am ${formatDate(record.refusedOn)} verweigert. `, bold: true, color: RED }, `Genannte Mängel: ${record.refusalReason ?? ''}`] });
    } else {
      body.push({ text: '☐ Die Leistung wird abgenommen.   ☐ Die Leistung wird unter Vorbehalt der oben genannten Mängel abgenommen.   ☐ Die Abnahme wird verweigert.' });
    }

    const [sig] = await tx
      .select({ data: attachments.data, mimeType: attachments.mimeType })
      .from(attachments)
      .where(and(eq(attachments.model, 'acceptance'), eq(attachments.recordId, record.id as number), eq(attachments.purpose, 'signature')))
      .limit(1);
    const customerSig: Content =
      sig && isRenderableImage(sig.data, 'image/png')
        ? {
            stack: [
              { image: `data:image/png;base64,${sig.data.toString('base64')}`, fit: [200, 70] },
              { canvas: [{ type: 'line', x1: 0, y1: 2, x2: 200, y2: 2, lineWidth: 0.6, lineColor: GREY }] },
              { text: `Auftraggeber: ${record.signedBy ?? ''}, ${record.signedAt ? new Date(record.signedAt as string).toLocaleString('de-DE', { timeZone: 'Europe/Berlin' }) : ''}`, fontSize: 8, color: GREY },
            ],
          }
        : signatureLine('Datum, Unterschrift Auftraggeber');
    body.push({ columns: [customerSig, signatureLine('Datum, Unterschrift Auftragnehmer')], margin: [0, mm(14), 0, 0], unbreakable: true } as Content);
    if (record.state === 'accepted') info.push(['Gewährleistung bis', formatDate(record.warrantyEnd)]);
    return { subject: `Abnahmeprotokoll${subjectOf ? ` – ${subjectOf}` : ''}`, recipient, info, body, fileName: `Abnahmeprotokoll_${record.number}.pdf` };
  },
});

/* ───────────── Mangel ───────────── */

export const defectModel = defineModel({
  name: 'defect',
  label: 'Mangel',
  labelPlural: 'Mängel',
  app: APP,
  icon: 'alert',
  table: defects,
  displayField: 'number',
  order: 'dueDate',
  companyField: 'companyId',
  rowAccess: ownDefects,
  calendar: {
    start: 'dueDate',
    title: ['number', 'title'],
    color: 'projectId',
    filter: 'responsibleUserId',
    warn: { field: 'state', values: ['open', 'in_progress'], overdue: true, label: 'Frist überschritten' },
    muted: { field: 'state', values: ['closed', 'rejected'] },
    holidays: true,
  },
  groups: [
    { key: 'main', label: 'Mangel' },
    { key: 'refs', label: 'Bezug' },
    { key: 'work', label: 'Beseitigung' },
    { key: 'notes', label: 'Notizen' },
  ],
  fields: {
    number: { label: 'Nummer', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    title: { label: 'Mangel', type: 'char', required: true, maxLength: 200, list: true, search: true, group: 'main' },
    state: { label: 'Stand', type: 'selection', options: DEFECT_STATES, readonly: true, list: true, group: 'main' },
    essential: { label: 'Wesentlicher Mangel', type: 'bool', list: true, group: 'main', help: 'Nur wegen wesentlicher Mängel darf die Abnahme verweigert werden (§ 640 Abs. 1 BGB, § 12 Abs. 3 VOB/B)' },
    location: { label: 'Ort / Bauteil', type: 'char', maxLength: 200, search: true, group: 'main' },
    description: { label: 'Beschreibung', type: 'text', group: 'main', help: 'Erscheinungsbild genau beschreiben (Symptom), Ursache muss der Kunde nicht nennen; Fotos unter „Dateien“' },
    reportedOn: { label: 'Gemeldet am', type: 'date', list: true, group: 'main', help: 'leer = heute; bei VOB/B zählt die schriftliche Mängelrüge' },
    reportedBy: { label: 'Gemeldet von', type: 'char', maxLength: 150, group: 'main' },
    dueDate: { label: 'Frist zur Beseitigung', type: 'date', list: true, group: 'main' },
    phase: { label: 'Phase', type: 'selection', options: DEFECT_PHASES, readonly: true, list: true, group: 'main' },
    warrantyUntil: {
      label: 'Verjährung',
      type: 'date',
      readonly: true,
      group: 'main',
      help: 'VOB/B § 13 Abs. 5 Nr. 1: 2 Jahre ab schriftlicher Rüge bzw. ab Abnahme der Beseitigung, nicht vor Ende der Gewährleistung. BGB: Ende der Gewährleistung',
    },
    acceptanceId: { label: 'Abnahme', type: 'many2one', relation: 'acceptance', group: 'refs', help: 'leer = nach der Abnahme gemeldet: Kraken ordnet die Abnahme des Auftrags zu' },
    saleOrderId: { label: 'Auftrag', type: 'many2one', relation: 'sale_order', list: true, group: 'refs' },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project', list: true, group: 'refs' },
    partnerId: { label: 'Kunde', type: 'many2one', relation: 'partner', list: true, group: 'refs', help: 'leer = von Abnahme, Auftrag bzw. Projekt' },
    responsibleUserId: { label: 'Verantwortlich', type: 'many2one', relation: 'user', list: true, group: 'work', help: 'leer = Projektleitung; bekommt die Erinnerung bei Fristablauf' },
    subcontractorId: { label: 'Nachunternehmer', type: 'many2one', relation: 'partner', group: 'work', help: 'Hat ein Nachunternehmer den Mangel verursacht: Aufforderung an ihn drucken (Rückgriff)' },
    fixedOn: { label: 'Behoben am', type: 'date', readonly: true, group: 'work', showIf: { state: ['fixed', 'closed'] } },
    fixNote: { label: 'Was wurde gemacht?', type: 'text', group: 'work' },
    closedOn: { label: 'Erledigt am', type: 'date', readonly: true, group: 'work', showIf: { state: ['closed', 'rejected'] } },
    rejectionReason: { label: 'Begründung der Zurückweisung', type: 'text', readonly: true, group: 'work', showIf: { state: 'rejected' } },
    cost: { label: 'Kosten der Beseitigung', type: 'money', group: 'work', help: 'z. B. für den Rückgriff auf den Nachunternehmer' },
    notes: { label: 'Interne Notizen', type: 'text', group: 'notes' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, group: 'refs' },
  },
  hooks: {
    async beforeCreate(data, ctx) {
      data.number = await ctx.nextSequence('defect');
    },
  },
  actions: [
    {
      key: 'start',
      label: 'In Arbeit',
      visibleIf: { state: 'open' },
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'in_progress' });
        return 'Mangel ist in Arbeit';
      },
    },
    {
      key: 'fixed',
      label: 'Behoben melden',
      primary: true,
      visibleIf: { state: ['open', 'in_progress'] },
      input: {
        fixedOn: { label: 'Behoben am', type: 'date', required: true },
        fixNote: { label: 'Was wurde gemacht?', type: 'text' },
      },
      defaults: (record) => ({ fixedOn: today(), fixNote: record.fixNote }),
      async run(_record, input, ctx) {
        await ctx.set({ state: 'fixed', fixedOn: input.fixedOn, fixNote: text(input.fixNote) });
        await ctx.note(`Behoben am ${formatDate(input.fixedOn)}${text(input.fixNote) ? `: ${text(input.fixNote)}` : ''}`);
        return 'Als behoben gemeldet – jetzt die Beseitigung vom Kunden abnehmen lassen';
      },
    },
    {
      key: 'close',
      label: 'Beseitigung abgenommen',
      requires: 'defect.create',
      visibleIf: { state: ['fixed', 'open', 'in_progress'] },
      input: { closedOn: { label: 'Abgenommen am', type: 'date', required: true } },
      defaults: () => ({ closedOn: today() }),
      async run(record, input, ctx) {
        await ctx.set({ state: 'closed', closedOn: input.closedOn, ...(record.fixedOn ? {} : { fixedOn: input.closedOn }) });
        const [d] = await ctx.tx.select({ warrantyUntil: defects.warrantyUntil }).from(defects).where(eq(defects.id, record.id as number));
        await ctx.note(`Beseitigung abgenommen am ${formatDate(input.closedOn)}.`);
        return d?.warrantyUntil ? `Erledigt – Ansprüche aus diesem Mangel verjähren am ${formatDate(d.warrantyUntil)}` : 'Erledigt';
      },
    },
    {
      key: 'reject',
      label: 'Zurückweisen',
      requires: 'defect.create',
      visibleIf: { state: ['open', 'in_progress'] },
      input: { rejectionReason: { label: 'Warum liegt kein Mangel vor?', type: 'text', required: true, help: 'z. B. Verschleiß, Fremdeinwirkung, Bedienfehler, vereinbarte Ausführung' } },
      async run(_record, input, ctx) {
        await ctx.set({ state: 'rejected', rejectionReason: text(input.rejectionReason) });
        await ctx.note(`Zurückgewiesen: ${text(input.rejectionReason) ?? ''}`);
        return 'Zurückgewiesen – bitte dem Kunden schriftlich begründen';
      },
    },
    {
      key: 'reopen',
      label: 'Wieder öffnen',
      requires: 'defect.create',
      visibleIf: { state: ['fixed', 'closed', 'rejected'] },
      confirm: 'Den Mangel wieder öffnen?',
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'open' });
        return 'Wieder offen';
      },
    },
  ],
  /** Aufforderung zur Mängelbeseitigung an den Nachunternehmer bzw. Mängelbericht */
  async pdfDocument(record, { tx }) {
    const disp = (record._display ?? {}) as Record<string, string>;
    const toSub = !!record.subcontractorId && OPEN_DEFECT.includes(String(record.state));
    const [addressee] = await tx
      .select()
      .from(partners)
      .where(eq(partners.id, (toSub ? record.subcontractorId : record.partnerId) as number));
    const facts: [string, string][] = [
      ['Mangel', String(record.title)],
      ['Ort / Bauteil', String(record.location ?? '')],
      ['Projekt', disp.projectId ?? ''],
      ['Auftrag', disp.saleOrderId ?? ''],
      ['Kunde', toSub ? (disp.partnerId ?? '') : ''],
      ['Gemeldet', [formatDate(record.reportedOn), record.reportedBy].filter(Boolean).join(' von ')],
      ['Frist zur Beseitigung', formatDate(record.dueDate)],
      ['Stand', label(DEFECT_STATES, record.state)],
      ['Behoben am', formatDate(record.fixedOn)],
      ['Erledigt am', formatDate(record.closedOn)],
      ['Kosten', record.cost ? money.format(Number(record.cost)) : ''],
    ];
    const body: Content[] = [];
    if (toSub) {
      body.push(
        { text: 'Sehr geehrte Damen und Herren,', margin: [0, 0, 0, mm(3)] },
        {
          text:
            'an Ihrer Leistung wurde der folgende Mangel festgestellt. Wir fordern Sie auf, ihn ' +
            (record.dueDate ? `bis zum ${formatDate(record.dueDate)} ` : 'unverzüglich ') +
            'zu beseitigen und uns die Beseitigung anzuzeigen (§ 13 Abs. 5 Nr. 1 VOB/B bzw. § 635 BGB). Nach fruchtlosem Ablauf der Frist ' +
            'behalten wir uns vor, den Mangel auf Ihre Kosten beseitigen zu lassen (§ 13 Abs. 5 Nr. 2 VOB/B, § 637 BGB).',
          margin: [0, 0, 0, mm(4)],
        },
      );
    }
    body.push(factsTable(facts));
    if (record.description) body.push({ text: 'Beschreibung', style: 'section' }, { text: String(record.description) });
    if (record.fixNote) body.push({ text: 'Beseitigung', style: 'section' }, { text: String(record.fixNote) });
    if (record.state === 'rejected') body.push({ text: 'Zurückgewiesen', style: 'section' }, { text: String(record.rejectionReason ?? '') });
    if (toSub) body.push({ text: 'Mit freundlichen Grüßen', margin: [0, mm(6), 0, 0] });
    else body.push({ columns: [signatureLine('Datum, Unterschrift Auftraggeber (Beseitigung abgenommen)'), signatureLine('Datum, Unterschrift Auftragnehmer')], margin: [0, mm(16), 0, 0] });
    const info: [string, string][] = [
      ['Mangel', String(record.number)],
      ['Datum', formatDate(today())],
    ];
    return {
      subject: toSub ? `Aufforderung zur Mängelbeseitigung ${record.number}` : `Mängelbericht ${record.number}`,
      recipient: addressee ? addressOf(addressee) : [],
      info,
      body,
      fileName: `${toSub ? 'Maengelbeseitigung' : 'Maengelbericht'}_${record.number}.pdf`,
    };
  },
});
