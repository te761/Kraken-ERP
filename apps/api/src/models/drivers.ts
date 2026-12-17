/**
 * Führerscheinkontrolle (App Fuhrpark): Halter müssen sich regelmäßig davon überzeugen, dass ihre Fahrer eine gültige
 * Fahrerlaubnis haben (§ 21 Abs. 1 Nr. 2 StVG) – üblich ist die Vorlage des Originals alle 6 Monate.
 *  - Führerschein: Klassen, Befristungen (Dokument, Klassen C/D, Schlüsselzahl 95), eigene Frist; Stand und Sperre
 *  - Kontrolle: Datum, Art, Ergebnis, wer kontrolliert hat
 * Fälligkeit, Stand, Sperre, Klassen (FeV § 6 Abs. 3) und Erinnerungen rechnet die Datenbank (Migration 0172). Ein
 * gesperrter Fahrer lässt sich keinem Fahrzeug zuordnen; braucht das Fahrzeug eine Klasse, muss sie im Führerschein stehen.
 * Wer Führerscheine nicht pflegt, sieht nur den eigenen (Monteure: „Wann muss ich meinen Führerschein zeigen?“).
 */
import { and, desc, eq, sql } from 'drizzle-orm';
import type { Content } from 'pdfmake/interfaces';
import { driverLicenseChecks, driverLicenses } from '../db/schema';
import { defineModel, Options, UserContext } from '../core/model';
import { formatDate, GREY, mm } from '../core/pdf';
import { UserError } from '../core/errors';

const APP = 'Fuhrpark';

export const LICENSE_CLASSES: Options = [
  ['AM', 'AM – Kleinkrafträder, Roller bis 45 km/h'],
  ['A1', 'A1 – Leichtkrafträder bis 125 cm³'],
  ['A2', 'A2 – Krafträder bis 35 kW'],
  ['A', 'A – Krafträder'],
  ['B', 'B – Kraftfahrzeuge bis 3,5 t'],
  ['BE', 'BE – B mit Anhänger über 750 kg'],
  ['C1', 'C1 – bis 7,5 t'],
  ['C1E', 'C1E – C1 mit Anhänger'],
  ['C', 'C – über 3,5 t'],
  ['CE', 'CE – C mit Anhänger'],
  ['D1', 'D1 – Kleinbusse bis 16 Fahrgäste'],
  ['D1E', 'D1E – D1 mit Anhänger'],
  ['D', 'D – Busse'],
  ['DE', 'DE – D mit Anhänger'],
  ['L', 'L – Zugmaschinen und Arbeitsmaschinen bis 40 km/h'],
  ['T', 'T – Zugmaschinen bis 60 km/h (Land- und Forstwirtschaft)'],
];

export const LICENSE_STATES: Options = [
  ['ok', 'In Ordnung'],
  ['due', 'Kontrolle bald fällig'],
  ['overdue', 'Kontrolle überfällig – gesperrt'],
  ['invalid', 'Nicht in Ordnung – gesperrt'],
  ['expired', 'Abgelaufen – gesperrt'],
  ['unknown', 'Noch nicht kontrolliert – gesperrt'],
  ['inactive', 'Archiviert'],
];

export const CHECK_METHODS: Options = [
  ['original', 'Vorlage des Originals'],
  ['electronic', 'Elektronische Kontrolle (Prüfsiegel, Lesegerät, App)'],
];

export const CHECK_RESULTS: Options = [
  ['valid', 'In Ordnung'],
  ['invalid', 'Nicht in Ordnung'],
];

const label = (opts: Options, v: unknown) => opts.find(([k]) => k === v)?.[1] ?? '';
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });

/** Wer Führerscheine nicht pflegt oder kontrolliert, sieht nur den eigenen */
export function ownLicense(user: UserContext) {
  const p = user.permissions;
  if (p.has('*') || p.has('driver_license.write') || p.has('driver_license.*') || p.has('driver_license_check.create')) return undefined;
  return sql`(${driverLicenses.employeeId} IN (SELECT id FROM employees WHERE user_id = ${user.id}))`;
}

/* ───────────── Führerschein ───────────── */

export const driverLicenseModel = defineModel({
  name: 'driver_license',
  label: 'Führerschein',
  labelPlural: 'Führerscheine',
  app: APP,
  icon: 'id-card',
  table: driverLicenses,
  displayField: 'displayName',
  order: 'nextCheckDue',
  companyField: 'companyId',
  rowAccess: ownLicense,
  calendar: { start: 'nextCheckDue', title: ['displayName'], color: 'employeeId', filter: 'employeeId', warn: { field: 'nextCheckDue', overdue: true, label: 'überfällig' }, holidays: true },
  groups: [
    { key: 'main', label: 'Führerschein' },
    { key: 'classes', label: 'Klassen und Befristungen' },
    { key: 'check', label: 'Kontrolle' },
    { key: 'checks', label: 'Kontrollen' },
    { key: 'notes', label: 'Notizen' },
  ],
  fields: {
    employeeId: { label: 'Mitarbeiter', type: 'many2one', relation: 'employee', required: true, list: true, group: 'main' },
    displayName: { label: 'Führerschein', type: 'char', readonly: true, hidden: true },
    state: { label: 'Stand', type: 'selection', options: LICENSE_STATES, readonly: true, list: true, group: 'main' },
    blocked: { label: 'Gesperrt', type: 'bool', readonly: true, hidden: true },
    licenseNumber: { label: 'Führerscheinnummer', type: 'char', maxLength: 40, search: true, group: 'main', help: 'Feld 5 des Führerscheins' },
    issuedOn: { label: 'Ausgestellt am', type: 'date', group: 'main', help: 'Feld 4a' },
    issuingAuthority: { label: 'Ausstellende Behörde', type: 'char', maxLength: 150, group: 'main', help: 'Feld 4c' },
    cardValidUntil: { label: 'Dokument gültig bis', type: 'date', list: true, group: 'main', help: 'Feld 4b; Kartenführerscheine seit 2013 gelten 15 Jahre. Danach gesperrt, bis das neue Dokument eingetragen ist.' },
    classes: { label: 'Klassen', type: 'multiselect', options: LICENSE_CLASSES, list: true, group: 'classes', help: 'Wie auf dem Führerschein; eingeschlossene Klassen (z. B. C1 in C) rechnet Kraken selbst' },
    heavyValidUntil: { label: 'Klassen C/D gültig bis', type: 'date', group: 'classes', help: 'Spalte 11 – die Klassen C1 bis DE sind auf 5 Jahre befristet. Pflicht, sobald eine dieser Klassen eingetragen ist.' },
    code95Until: { label: 'Schlüsselzahl 95 bis', type: 'date', group: 'classes', help: 'Berufskraftfahrerqualifikation; nur für gewerbliche Fahrten mit C/D, die nicht unter die Handwerkerregelung fallen' },
    restrictions: { label: 'Auflagen und Schlüsselzahlen', type: 'char', maxLength: 200, group: 'classes', help: 'Feld 12, z. B. „01“ (Sehhilfe) oder „96“ (Anhänger bis 4,25 t mit B)' },
    intervalMonths: { label: 'Eigene Kontrollfrist (Monate)', type: 'int', group: 'check', help: 'leer = Frist des Unternehmens (Einstellungen › Unternehmen)' },
    intervalEffective: { label: 'Kontrollfrist (Monate)', type: 'int', readonly: true, group: 'check' },
    lastCheckOn: { label: 'Letzte Kontrolle', type: 'date', readonly: true, list: true, group: 'check' },
    lastResult: { label: 'Ergebnis', type: 'selection', options: CHECK_RESULTS, readonly: true, group: 'check' },
    nextCheckDue: { label: 'Nächste Kontrolle', type: 'date', readonly: true, list: true, group: 'check' },
    checkIds: { label: 'Kontrollen', type: 'one2many', relation: 'driver_license_check', inverse: 'licenseId', group: 'checks' },
    notes: { label: 'Notizen', type: 'text', group: 'notes' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, group: 'main', help: 'vom Mitarbeiter' },
  },
  actions: [
    {
      key: 'recordCheck',
      label: 'Kontrolle erfassen',
      permission: 'read',
      requires: 'driver_license_check.create',
      primary: true,
      bulk: true,
      visibleIf: { active: true },
      input: {
        checkedOn: { label: 'Kontrolliert am', type: 'date', required: true },
        method: { label: 'Art', type: 'selection', options: CHECK_METHODS, required: true },
        result: { label: 'Ergebnis', type: 'selection', options: CHECK_RESULTS, required: true },
        notes: { label: 'Bemerkung', type: 'text', help: 'Pflicht bei „nicht in Ordnung“, z. B. nicht vorgelegt, Klasse fehlt, Fahrverbot' },
      },
      defaults: () => ({ checkedOn: today(), method: 'original', result: 'valid' }),
      async run(record, input, ctx) {
        const notes = typeof input.notes === 'string' && input.notes.trim() ? input.notes.trim().slice(0, 2000) : null;
        await ctx.tx.insert(driverLicenseChecks).values({
          number: await ctx.nextSequence('driver_license_check'),
          licenseId: record.id as number,
          checkedOn: String(input.checkedOn),
          method: String(input.method),
          result: String(input.result),
          checkerName: ctx.user.name,
          checkerUserId: ctx.user.id,
          notes,
          createdBy: ctx.user.id,
          updatedBy: ctx.user.id,
        });
        const [l] = await ctx.tx.select({ nextCheckDue: driverLicenses.nextCheckDue }).from(driverLicenses).where(eq(driverLicenses.id, record.id as number));
        await ctx.note(`Führerscheinkontrolle am ${formatDate(input.checkedOn)}: ${label(CHECK_RESULTS, input.result)} (${label(CHECK_METHODS, input.method)})`);
        return input.result === 'valid'
          ? `Kontrolle erfasst – nächste am ${formatDate(l?.nextCheckDue)}`
          : 'Kontrolle erfasst: nicht in Ordnung – der Fahrer ist gesperrt';
      },
    },
  ],
  /** Kontrollnachweis: Führerscheindaten, alle Kontrollen, Erklärung des Fahrers mit Unterschrift */
  async pdfDocument(record, { tx }) {
    const disp = (record._display ?? {}) as Record<string, string>;
    const checks = await tx
      .select()
      .from(driverLicenseChecks)
      .where(and(eq(driverLicenseChecks.licenseId, record.id as number), eq(driverLicenseChecks.active, true)))
      .orderBy(desc(driverLicenseChecks.checkedOn), desc(driverLicenseChecks.id));
    const classes = (record.classes as string[] | null) ?? [];
    const facts: [string, string][] = [
      ['Fahrer/in', disp.employeeId ?? ''],
      ['Führerscheinnummer', String(record.licenseNumber ?? '')],
      ['Ausgestellt', [formatDate(record.issuedOn), record.issuingAuthority].filter(Boolean).join(', ')],
      ['Dokument gültig bis', formatDate(record.cardValidUntil)],
      ['Klassen', classes.join(', ')],
      ['Klassen C/D gültig bis', formatDate(record.heavyValidUntil)],
      ['Schlüsselzahl 95 bis', formatDate(record.code95Until)],
      ['Auflagen', String(record.restrictions ?? '')],
      ['Kontrollfrist', record.intervalEffective ? `${record.intervalEffective} Monate` : ''],
    ];
    const body: Content[] = [
      { table: { widths: [mm(40), '*'], body: facts.filter(([, v]) => v).map(([k, v]) => [{ text: k, color: GREY }, v]) }, layout: 'noBorders' },
      {
        text: [
          { text: 'Stand: ', bold: true },
          { text: label(LICENSE_STATES, record.state), bold: true, color: record.blocked ? '#b3261e' : undefined },
          ...(record.nextCheckDue ? [{ text: `   Nächste Kontrolle: ${formatDate(record.nextCheckDue)}`, bold: true }] : []),
        ],
        margin: [0, mm(4), 0, mm(2)],
      },
    ];
    const head = ['Datum', 'Kontrolle', 'Art', 'Kontrolliert von', 'Ergebnis'].map((t) => ({ text: t, bold: true, color: GREY, fontSize: 8.5 }));
    body.push({
      table: {
        headerRows: 1,
        widths: [mm(20), mm(22), '*', mm(38), mm(34)],
        body: [
          head,
          ...checks.map((c) => [
            formatDate(c.checkedOn),
            c.number,
            label(CHECK_METHODS, c.method),
            c.checkerName,
            { stack: [{ text: label(CHECK_RESULTS, c.result), bold: true, color: c.result === 'invalid' ? '#b3261e' : undefined }, ...(c.notes ? [{ text: c.notes, fontSize: 7.5 }] : [])] },
          ]),
        ],
      },
      layout: 'lightHorizontalLines',
    });
    if (!checks.length) body.push({ text: 'Noch keine Kontrolle erfasst.', color: GREY, margin: [0, mm(2), 0, 0] });
    body.push({
      text:
        'Erklärung: Ich besitze die oben genannte Fahrerlaubnis. Wird sie mir entzogen, wird ein Fahrverbot verhängt oder ' +
        'ändern sich Klassen oder Auflagen, teile ich das sofort mit und fahre bis dahin keine Firmenfahrzeuge.',
      margin: [0, mm(8), 0, 0],
    });
    body.push({
      columns: [
        { stack: [{ canvas: [{ type: 'line', x1: 0, y1: 0, x2: 200, y2: 0, lineWidth: 0.6, lineColor: GREY }] }, { text: 'Datum, Unterschrift Fahrer/in', fontSize: 8, color: GREY }] },
        { stack: [{ canvas: [{ type: 'line', x1: 0, y1: 0, x2: 200, y2: 0, lineWidth: 0.6, lineColor: GREY }] }, { text: 'Datum, Unterschrift Kontrolle', fontSize: 8, color: GREY }] },
      ],
      margin: [0, mm(16), 0, 0],
    });
    const info: [string, string][] = [
      ['Letzte Kontrolle', formatDate(record.lastCheckOn)],
      ['Nächste Kontrolle', formatDate(record.nextCheckDue)],
    ];
    return { subject: `Führerscheinkontrolle: ${disp.employeeId ?? ''}`, recipient: [], info, body, fileName: `Fuehrerscheinkontrolle_${record.id}.pdf` };
  },
});

/* ───────────── Kontrolle ───────────── */

export const driverLicenseCheckModel = defineModel({
  name: 'driver_license_check',
  label: 'Führerscheinkontrolle',
  labelPlural: 'Führerscheinkontrollen',
  app: APP,
  icon: 'check',
  table: driverLicenseChecks,
  displayField: 'number',
  order: '-checkedOn',
  companyVia: 'licenseId',
  fields: {
    number: { label: 'Kontrolle', type: 'char', readonly: true, list: true, search: true },
    licenseId: { label: 'Führerschein', type: 'many2one', relation: 'driver_license', required: true, list: true },
    employeeId: { label: 'Mitarbeiter', type: 'many2one', relation: 'employee', readonly: true, list: true },
    checkedOn: { label: 'Kontrolliert am', type: 'date', required: true, list: true },
    method: { label: 'Art', type: 'selection', required: true, options: CHECK_METHODS, list: true },
    result: { label: 'Ergebnis', type: 'selection', required: true, options: CHECK_RESULTS, list: true },
    checkerName: { label: 'Kontrolliert von', type: 'char', maxLength: 150, list: true, search: true, help: 'leer = Sie selbst' },
    checkerUserId: { label: 'Kontrolliert von (Benutzer)', type: 'many2one', relation: 'user', readonly: true },
    notes: { label: 'Bemerkung', type: 'text', help: 'Pflicht bei „nicht in Ordnung“' },
  },
  hooks: {
    async beforeCreate(data, ctx) {
      data.number = await ctx.nextSequence('driver_license_check');
      if (typeof data.checkerName === 'string') data.checkerName = data.checkerName.trim();
      if (!data.checkerName) {
        data.checkerName = ctx.user.name;
        data.checkerUserId = ctx.user.id;
      }
      if (!data.method) data.method = 'original';
    },
    beforeWrite(data) {
      if (data.checkerName === '') throw new UserError('Bitte eintragen, wer kontrolliert hat', 400, { checkerName: 'Pflichtfeld' });
    },
  },
});
