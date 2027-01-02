/**
 * Prüfpflichtige Arbeitsmittel (App Arbeitssicherheit): elektrische Geräte nach DGUV Vorschrift 3, Leitern,
 * Anschlagmittel, PSA gegen Absturz, Feuerlöscher …
 *  - Geräteart: Prüfverfahren, Frist (auf Baustellen kürzer), Grundlage, wer prüfen darf, Fehlerquote der letzten 12 Monate
 *  - Arbeitsmittel: Inventarnummer, bei wem es ist, Schutzklasse und Leitungslänge (Grenzwerte), Fälligkeit und Zustand
 *  - Prüfung: Prüfprotokoll mit Sicht-, Funktions- und Messprüfung, Ergebnis und nächster Fälligkeit
 * Fälligkeit, Zustand, Sperre, Grenzwerte und Erinnerungen setzt die Datenbank (Migration 0170).
 * Wer nur „equipment.read“ hat (Monteure), sieht die Arbeitsmittel, die er hat oder die in seinem Fahrzeug sind.
 */
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Content } from 'pdfmake/interfaces';
import { nextFreeNumber } from '../core/sequences';
import { equipment, equipmentKinds, equipmentTests } from '../db/schema';
import type { Tx } from '../db/client';
import { defineModel, Options, UserContext } from '../core/model';
import { formatDate, GREY, mm, renderLabels } from '../core/pdf';
import { UserError } from '../core/errors';

const APP = 'Arbeitssicherheit';

export const EQUIPMENT_METHODS: Options = [
  ['electrical', 'Elektrische Prüfung (Sicht-, Mess- und Funktionsprüfung)'],
  ['rcd', 'Fehlerstrom-Schutzeinrichtung (Auslöseprüfung)'],
  ['visual', 'Sicht- und Funktionsprüfung'],
];

export const EQUIPMENT_STATES: Options = [
  ['ok', 'In Ordnung'],
  ['due', 'Bald fällig'],
  ['overdue', 'Überfällig – gesperrt'],
  ['failed', 'Nicht bestanden – gesperrt'],
  ['defect', 'Defekt gemeldet – gesperrt'],
  ['unknown', 'Ohne Prüfdatum'],
  ['retired', 'Ausgesondert'],
];

export const USE_AREAS: Options = [
  ['site', 'Baustelle / Montage'],
  ['workshop', 'Werkstatt / Lager'],
  ['office', 'Büro'],
];

export const TEST_TYPES: Options = [
  ['initial', 'Erstprüfung'],
  ['repeat', 'Wiederholungsprüfung'],
  ['repair', 'Prüfung nach Instandsetzung'],
];

export const TEST_RESULTS: Options = [
  ['passed', 'Bestanden'],
  ['failed', 'Nicht bestanden'],
];

export const PROTECTION_CLASSES: Options = [
  ['I', 'Schutzklasse I (Schutzleiter)'],
  ['II', 'Schutzklasse II (schutzisoliert)'],
  ['III', 'Schutzklasse III (Schutzkleinspannung)'],
];

const label = (opts: Options, v: unknown) => opts.find(([k]) => k === v)?.[1] ?? '';

/** Grenzwerte eines Arbeitsmittels (DIN EN 50699) – dieselbe Funktion wie beim Speichern der Prüfung */
export interface Limits {
  peResistanceMax?: number;
  insulationMin?: number;
  peCurrentMax?: number;
  touchCurrentMax?: number;
}
export async function equipmentLimits(tx: Tx, id: number): Promise<Limits> {
  const [r] = (
    await tx.execute(sql`SELECT equipment_limits(protection_class, cable_length_m, heating, power_kw) AS l FROM equipment WHERE id = ${id}`)
  ).rows as { l: Record<string, string | number> }[];
  return Object.fromEntries(Object.entries(r?.l ?? {}).map(([k, v]) => [k, Number(v)])) as Limits;
}

/** Monteure und andere mit „equipment.read“: nur, was sie haben oder in ihrem Fahrzeug ist */
export function ownEquipment(user: UserContext) {
  const p = user.permissions;
  if (p.has('*') || p.has('equipment.write') || p.has('equipment.all')) return undefined;
  return sql`(${equipment.employeeId} IN (SELECT id FROM employees WHERE user_id = ${user.id})
    OR ${equipment.vehicleId} IN (SELECT v.id FROM vehicles v JOIN employees d ON d.id = v.driver_id WHERE d.user_id = ${user.id}))`;
}

const num = (v: unknown, digits = 3) =>
  v === null || v === undefined || v === '' ? '' : Number(v).toLocaleString('de-DE', { maximumFractionDigits: digits });
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });

/* ───────────── Geräteart ───────────── */

export const equipmentKindModel = defineModel({
  name: 'equipment_kind',
  label: 'Geräteart',
  labelPlural: 'Gerätearten und Prüffristen',
  app: APP,
  icon: 'list',
  table: equipmentKinds,
  displayField: 'name',
  order: 'sequence',
  fields: {
    name: { label: 'Name', type: 'char', required: true, maxLength: 150, list: true, search: true },
    method: { label: 'Prüfverfahren', type: 'selection', required: true, options: EQUIPMENT_METHODS, list: true },
    intervalMonths: { label: 'Prüffrist (Monate)', type: 'int', required: true, list: true, help: 'Richtwert – die Frist legt das Unternehmen in der Gefährdungsbeurteilung fest' },
    siteIntervalMonths: { label: 'Frist auf Baustellen (Monate)', type: 'int', list: true, help: 'kürzere Frist für Arbeitsmittel mit Einsatzbereich Baustelle; leer = wie oben' },
    basis: { label: 'Grundlage', type: 'char', maxLength: 300 },
    tester: { label: 'Wer prüft', type: 'char', maxLength: 200, help: 'z. B. Elektrofachkraft, zur Prüfung befähigte Person, Sachkundiger' },
    userCheck: { label: 'Kontrolle durch den Benutzer', type: 'char', maxLength: 300, help: 'steht auf dem Prüfnachweis, z. B. „Vor jeder Benutzung auf sichtbare Schäden prüfen“' },
    sequence: { label: 'Reihenfolge', type: 'int' },
    tests12m: { label: 'Wiederholungsprüfungen (12 Monate)', type: 'int', readonly: true, list: true },
    failed12m: { label: 'davon nicht bestanden', type: 'int', readonly: true },
    errorRate: {
      label: 'Fehlerquote (%)',
      type: 'decimal',
      digits: 1,
      readonly: true,
      list: true,
      help: 'Anteil nicht bestandener Wiederholungsprüfungen der letzten 12 Monate (täglich neu). Unter 2 % kann die Frist verlängert werden (Gefährdungsbeurteilung, Höchstfristen beachten).',
    },
  },
});

/* ───────────── Arbeitsmittel ───────────── */

export const equipmentModel = defineModel({
  name: 'equipment',
  label: 'Arbeitsmittel',
  labelPlural: 'Arbeitsmittel',
  app: APP,
  icon: 'plug',
  table: equipment,
  displayField: 'displayName',
  order: 'number',
  companyField: 'companyId',
  rowAccess: ownEquipment,
  calendar: { start: 'nextDue', title: ['number', 'name'], color: 'kindId', filter: 'employeeId', warn: { field: 'nextDue', overdue: true, label: 'überfällig' }, holidays: true },
  groups: [
    { key: 'main', label: 'Arbeitsmittel' },
    { key: 'place', label: 'Wo ist es?' },
    { key: 'test', label: 'Prüfung' },
    { key: 'electric', label: 'Elektrische Daten (Grenzwerte)' },
    { key: 'tests', label: 'Prüfprotokolle' },
    { key: 'notes', label: 'Notizen' },
  ],
  fields: {
    number: { label: 'Inventarnummer', type: 'char', maxLength: 30, list: true, search: true, group: 'main', help: 'leer = nächste Nummer; vorhandene Inventarnummern lassen sich übernehmen' },
    name: { label: 'Bezeichnung', type: 'char', required: true, maxLength: 200, list: true, search: true, group: 'main' },
    displayName: { label: 'Arbeitsmittel', type: 'char', readonly: true, hidden: true },
    kindId: { label: 'Geräteart', type: 'many2one', relation: 'equipment_kind', required: true, list: true, group: 'main' },
    state: { label: 'Zustand', type: 'selection', options: EQUIPMENT_STATES, readonly: true, list: true, group: 'main' },
    blocked: { label: 'Gesperrt', type: 'bool', readonly: true, hidden: true },
    manufacturer: { label: 'Hersteller', type: 'char', maxLength: 100, search: true, group: 'main' },
    model: { label: 'Typ', type: 'char', maxLength: 100, search: true, group: 'main' },
    serialNumber: { label: 'Seriennummer', type: 'char', maxLength: 100, search: true, group: 'main' },
    purchasedOn: { label: 'Gekauft am', type: 'date', group: 'main' },
    employeeId: { label: 'Bei Mitarbeiter', type: 'many2one', relation: 'employee', list: true, group: 'place' },
    vehicleId: { label: 'Im Fahrzeug', type: 'many2one', relation: 'vehicle', list: true, group: 'place' },
    projectId: { label: 'Auf Baustelle / Projekt', type: 'many2one', relation: 'project', group: 'place' },
    location: { label: 'Lagerort / Hinweis', type: 'char', maxLength: 200, group: 'place' },
    useArea: { label: 'Einsatzbereich', type: 'selection', required: true, options: USE_AREAS, group: 'test', help: 'Baustelle: kürzere Frist der Geräteart' },
    intervalMonths: { label: 'Eigene Prüffrist (Monate)', type: 'int', group: 'test', help: 'leer = Frist der Geräteart; abweichend nur nach Gefährdungsbeurteilung' },
    intervalEffective: { label: 'Prüffrist (Monate)', type: 'int', readonly: true, group: 'test' },
    inServiceOn: { label: 'In Betrieb seit', type: 'date', group: 'test', help: 'ohne erfasste Prüfung: erste Fälligkeit = In Betrieb seit + Frist' },
    firstDue: { label: 'Fällig laut bisherigem Nachweis', type: 'date', group: 'test', help: 'nur ohne erfasste Prüfung, z. B. aus der bisherigen Prüfliste übernommen' },
    lastTestOn: { label: 'Letzte Prüfung', type: 'date', readonly: true, list: true, group: 'test' },
    lastResult: { label: 'Ergebnis', type: 'selection', options: TEST_RESULTS, readonly: true, group: 'test' },
    nextDue: { label: 'Nächste Prüfung', type: 'date', readonly: true, list: true, group: 'test' },
    defectReportedAt: { label: 'Defekt gemeldet am', type: 'datetime', readonly: true, group: 'test', showIf: { defectReportedAt: { not: null } } },
    defectReportedBy: { label: 'Gemeldet von', type: 'many2one', relation: 'user', readonly: true, group: 'test', showIf: { defectReportedAt: { not: null } } },
    defectNote: { label: 'Defekt', type: 'text', readonly: true, group: 'test', showIf: { defectReportedAt: { not: null } } },
    retiredOn: { label: 'Ausgesondert am', type: 'date', readonly: true, group: 'test', showIf: { active: false } },
    retiredReason: { label: 'Grund', type: 'char', readonly: true, group: 'test', showIf: { active: false } },
    protectionClass: { label: 'Schutzklasse', type: 'selection', options: PROTECTION_CLASSES, group: 'electric' },
    cableLengthM: { label: 'Länge der Anschlussleitung (m)', type: 'decimal', digits: 1, group: 'electric', showIf: { protectionClass: 'I' }, help: 'Grenzwert Schutzleiterwiderstand: 0,3 Ω bis 5 m, je weitere 7,5 m + 0,1 Ω, höchstens 1 Ω' },
    heating: { label: 'Mit Heizelementen', type: 'bool', group: 'electric', showIf: { protectionClass: 'I' }, help: 'andere Grenzwerte für Isolationswiderstand und Schutzleiterstrom' },
    powerKw: { label: 'Leistung (kW)', type: 'decimal', digits: 2, group: 'electric', showIf: { heating: true } },
    testIds: { label: 'Prüfprotokolle', type: 'one2many', relation: 'equipment_test', inverse: 'equipmentId', group: 'tests' },
    notes: { label: 'Notizen', type: 'text', group: 'notes' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
  },
  actions: [
    {
      key: 'recordTest',
      label: 'Prüfung erfassen',
      permission: 'read',
      requires: 'equipment_test.create',
      primary: true,
      visibleIf: { active: true },
      async run(record) {
        return { message: 'Prüfung erfassen', url: `/pruefungen/${record.id}` };
      },
    },
    {
      key: 'reportDefect',
      label: 'Defekt melden',
      permission: 'read',
      visibleIf: { active: true, defectReportedAt: null },
      input: { note: { label: 'Was ist defekt?', type: 'text', required: true } },
      async run(record, input, ctx) {
        const note = String(input.note ?? '').trim();
        if (!note) throw new UserError('Bitte beschreiben, was defekt ist', 400, { note: 'Pflichtfeld' });
        await ctx.set({ defectReportedAt: new Date(), defectReportedBy: ctx.user.id, defectNote: note.slice(0, 2000) });
        return 'Defekt gemeldet – das Arbeitsmittel ist gesperrt, die Prüfverantwortlichen sind benachrichtigt';
      },
    },
    {
      key: 'clearDefect',
      label: 'Defektmeldung aufheben',
      requires: 'equipment_test.create',
      visibleIf: { state: 'defect' },
      confirm: 'Defektmeldung ohne Prüfung aufheben (z. B. Fehlalarm)? Nach einer Reparatur stattdessen „Prüfung nach Instandsetzung“ erfassen.',
      async run(_record, _input, ctx) {
        await ctx.set({ defectReportedAt: null });
        return 'Defektmeldung aufgehoben';
      },
    },
    {
      key: 'retire',
      label: 'Aussondern',
      visibleIf: { active: true },
      input: { reason: { label: 'Grund', type: 'char', required: true, maxLength: 300 } },
      confirm: 'Arbeitsmittel aussondern? Es wird archiviert; die Prüfprotokolle bleiben erhalten.',
      async run(_record, input, ctx) {
        const reason = String(input.reason ?? '').trim();
        if (!reason) throw new UserError('Bitte einen Grund angeben', 400, { reason: 'Pflichtfeld' });
        await ctx.set({ active: false, retiredReason: reason.slice(0, 300), retiredOn: today() });
        return 'Ausgesondert';
      },
    },
    {
      key: 'labels',
      label: 'Etikett drucken',
      permission: 'read',
      input: {
        count: { label: 'Anzahl', type: 'int', required: true },
        skip: { label: 'Leere Etiketten am Bogenanfang', type: 'int', help: 'für angebrochene Bögen (3 × 8 Etiketten, 70 × 37 mm)' },
      },
      defaults: () => ({ count: 1, skip: 0 }),
      async run(record, input, ctx) {
        const count = Math.min(Math.max(Number(input.count) || 1, 1), 24);
        const [l] = await equipmentLabels(ctx.tx, [record.id as number]);
        const pdf = await renderLabels(Array(count).fill(l), { skip: Number(input.skip) || 0 });
        const id = await ctx.attach({ name: `Etikett ${record.number}.pdf`, mimeType: 'application/pdf', data: pdf, purpose: 'labels' });
        return { message: `${count} Etikett${count === 1 ? '' : 'en'} erstellt`, download: id };
      },
    },
  ],
  /** Prüfnachweis (Gerätekarte): Stammdaten und alle Prüfungen – gehört an den Einsatzort (BetrSichV § 14 Abs. 7) */
  async pdfDocument(record, { tx }) {
    const disp = (record._display ?? {}) as Record<string, string>;
    const [kind] = await tx.select().from(equipmentKinds).where(eq(equipmentKinds.id, record.kindId as number));
    const tests = await tx
      .select()
      .from(equipmentTests)
      .where(and(eq(equipmentTests.equipmentId, record.id as number), eq(equipmentTests.active, true)))
      .orderBy(desc(equipmentTests.testedOn), desc(equipmentTests.id));
    const body: Content[] = [];
    const facts: [string, string][] = [
      ['Geräteart', kind?.name ?? ''],
      ['Hersteller / Typ', [record.manufacturer, record.model].filter(Boolean).join(' ')],
      ['Seriennummer', String(record.serialNumber ?? '')],
      ['Schutzklasse', record.protectionClass ? label(PROTECTION_CLASSES, record.protectionClass) : ''],
      ['Prüfverfahren', label(EQUIPMENT_METHODS, kind?.method)],
      ['Prüffrist', record.intervalEffective ? `${record.intervalEffective} Monate (${label(USE_AREAS, record.useArea)})` : ''],
      ['Grundlage', kind?.basis ?? ''],
      ['Wer prüft', kind?.tester ?? ''],
      ['Bei', [disp.employeeId, disp.vehicleId, disp.projectId, record.location].filter(Boolean).join(', ')],
    ];
    body.push({
      columns: [
        {
          width: '*',
          table: { widths: [mm(32), '*'], body: facts.filter(([, v]) => v).map(([k, v]) => [{ text: k, color: GREY }, v]) },
          layout: 'noBorders',
        },
        { width: mm(30), stack: [{ qr: String(record.number), fit: mm(28) } as Content, { text: String(record.number), fontSize: 8, alignment: 'center', margin: [0, mm(1), 0, 0] }] },
      ],
      columnGap: mm(6),
    });
    const state = String(record.state ?? '');
    body.push({
      text: [
        { text: 'Zustand: ', bold: true },
        { text: label(EQUIPMENT_STATES, state), bold: true, color: record.blocked ? '#b3261e' : undefined },
        ...(record.nextDue ? [{ text: `   Nächste Prüfung: ${formatDate(record.nextDue)}`, bold: true }] : []),
      ],
      margin: [0, mm(4), 0, mm(2)],
    });
    if (kind?.userCheck) body.push({ text: [{ text: 'Benutzer: ', bold: true }, kind.userCheck], margin: [0, 0, 0, mm(3)] });
    const head = ['Datum', 'Prüfung', 'Prüfer', 'Messwerte', 'Ergebnis', 'Nächste'].map((t) => ({ text: t, bold: true, color: GREY, fontSize: 8.5 }));
    body.push({
      table: {
        headerRows: 1,
        widths: [mm(18), mm(30), '*', '*', mm(22), mm(18)],
        body: [
          head,
          ...tests.map((t) => [
            formatDate(t.testedOn),
            { stack: [label(TEST_TYPES, t.testType), { text: t.number, fontSize: 7.5, color: GREY }] },
            { stack: [t.testerName, ...(t.instrument ? [{ text: t.instrument, fontSize: 7.5, color: GREY }] : [])] },
            { text: measuredText(t), fontSize: 8.5 },
            { stack: [{ text: label(TEST_RESULTS, t.result), bold: true, color: t.result === 'failed' ? '#b3261e' : undefined }, ...(t.defects ? [{ text: t.defects, fontSize: 7.5 }] : [])] },
            formatDate(t.nextDue),
          ]),
        ],
      },
      layout: 'lightHorizontalLines',
    });
    if (!tests.length) body.push({ text: 'Noch keine Prüfung erfasst.', color: GREY, margin: [0, mm(2), 0, 0] });
    const info: [string, string][] = [
      ['Inventarnummer', String(record.number ?? '')],
      ['Letzte Prüfung', formatDate(record.lastTestOn)],
      ['Nächste Prüfung', formatDate(record.nextDue)],
    ];
    return { subject: `Prüfnachweis ${record.number}: ${record.name}`, recipient: [], info, body, fileName: `Pruefnachweis_${record.number}.pdf` };
  },
  hooks: {
    async beforeCreate(data, ctx) {
      if (typeof data.number === 'string') data.number = data.number.trim();
      if (!data.number) data.number = await nextFreeNumber(ctx.tx, 'equipment', equipment.number);
    },
  },
});

/** Die PDF-Schrift (Barlow) kennt Ω, ≥ und ≤ nicht – im Freitext ersetzen */
function pdfSafe(v: unknown): string {
  return String(v ?? '').replace(/Ω/g, 'Ohm').replace(/≥/g, '>=').replace(/≤/g, '<=');
}

function measuredText(t: typeof equipmentTests.$inferSelect): string {
  const parts = [
    t.peResistance !== null ? `R_PE ${num(t.peResistance)} Ohm` : '',
    t.insulation !== null ? `R_ISO ${num(t.insulation, 2)} MOhm` : '',
    t.peCurrent !== null ? `I_PE ${num(t.peCurrent)} mA` : '',
    t.touchCurrent !== null ? `I_B ${num(t.touchCurrent)} mA` : '',
    t.rcdTripMs !== null ? `t_A ${num(t.rcdTripMs, 1)} ms` : '',
    t.rcdTripMa !== null ? `I_A ${num(t.rcdTripMa, 1)} mA` : '',
  ].filter(Boolean);
  const checks = [t.visualOk === false ? 'Sicht: Mängel' : t.visualOk ? 'Sicht i. O.' : '', t.functionOk === false ? 'Funktion: Mängel' : t.functionOk ? 'Funktion i. O.' : ''].filter(Boolean);
  return [...checks, ...parts].join(', ');
}

/** Etiketten: QR-Code mit der Inventarnummer, Bezeichnung, Hersteller und Typ */
export async function equipmentLabels(tx: Tx, ids: number[]) {
  const rows = await tx
    .select({ number: equipment.number, name: equipment.name, manufacturer: equipment.manufacturer, model: equipment.model, kind: equipmentKinds.name })
    .from(equipment)
    .innerJoin(equipmentKinds, eq(equipmentKinds.id, equipment.kindId))
    .where(inArray(equipment.id, ids))
    .orderBy(asc(equipment.number));
  return rows.map((r) => ({ code: r.number, title: r.name, subtitle: [r.manufacturer, r.model].filter(Boolean).join(' ') || r.kind }));
}

/* ───────────── Prüfung (Prüfprotokoll) ───────────── */

export const equipmentTestModel = defineModel({
  name: 'equipment_test',
  label: 'Prüfung',
  labelPlural: 'Prüfprotokolle',
  app: APP,
  icon: 'check',
  table: equipmentTests,
  displayField: 'number',
  order: '-testedOn',
  companyVia: 'equipmentId',
  groups: [
    { key: 'main', label: 'Prüfung' },
    { key: 'values', label: 'Sicht-, Funktions- und Messprüfung' },
    { key: 'result', label: 'Ergebnis' },
  ],
  fields: {
    number: { label: 'Protokoll', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    equipmentId: { label: 'Arbeitsmittel', type: 'many2one', relation: 'equipment', required: true, list: true, group: 'main' },
    testedOn: { label: 'Geprüft am', type: 'date', required: true, list: true, group: 'main' },
    testType: { label: 'Art', type: 'selection', required: true, options: TEST_TYPES, list: true, group: 'main' },
    testerName: { label: 'Prüfer', type: 'char', maxLength: 150, list: true, search: true, group: 'main', help: 'leer = Sie selbst' },
    testerUserId: { label: 'Prüfer (Benutzer)', type: 'many2one', relation: 'user', group: 'main' },
    testerPartnerId: { label: 'Prüfdienst (extern)', type: 'many2one', relation: 'partner', group: 'main' },
    instrument: { label: 'Prüfgerät', type: 'char', maxLength: 150, group: 'main', help: 'Hersteller, Typ und Seriennummer des Messgeräts' },
    method: { label: 'Prüfverfahren', type: 'selection', options: EQUIPMENT_METHODS, readonly: true, hidden: true },
    visualOk: { label: 'Sichtprüfung ohne Mängel', type: 'bool', group: 'values' },
    functionOk: { label: 'Funktionsprüfung ohne Mängel', type: 'bool', group: 'values' },
    peResistance: { label: 'Schutzleiterwiderstand (Ω)', type: 'decimal', digits: 3, group: 'values', showIf: { method: { not: ['visual', 'rcd'] } } },
    insulation: { label: 'Isolationswiderstand (MΩ)', type: 'decimal', digits: 2, group: 'values', showIf: { method: { not: ['visual', 'rcd'] } } },
    peCurrent: { label: 'Schutzleiterstrom (mA)', type: 'decimal', digits: 3, group: 'values', showIf: { method: { not: ['visual', 'rcd'] } } },
    touchCurrent: { label: 'Berührungsstrom (mA)', type: 'decimal', digits: 3, group: 'values', showIf: { method: { not: ['visual', 'rcd'] } } },
    rcdTripMs: { label: 'Auslösezeit (ms)', type: 'decimal', digits: 1, group: 'values', showIf: { method: { not: ['visual', 'electrical'] } } },
    rcdTripMa: { label: 'Auslösestrom (mA)', type: 'decimal', digits: 1, group: 'values', showIf: { method: { not: ['visual', 'electrical'] } } },
    limitsOk: { label: 'Messwerte im Grenzwert', type: 'bool', readonly: true, list: true, group: 'values' },
    limitNotes: { label: 'Außerhalb der Grenzwerte', type: 'text', readonly: true, group: 'values', showIf: { limitNotes: { not: null } } },
    result: { label: 'Ergebnis', type: 'selection', required: true, options: TEST_RESULTS, list: true, group: 'result' },
    defects: { label: 'Festgestellte Mängel', type: 'text', group: 'result', showIf: { result: 'failed' } },
    nextDue: { label: 'Nächste Prüfung', type: 'date', list: true, group: 'result', help: 'leer = Prüfdatum + Prüffrist' },
    notes: { label: 'Bemerkungen', type: 'text', group: 'result' },
  },
  /** Prüfprotokoll: Arbeitsmittel, Prüfer und Prüfgerät, Prüfschritte mit Messwert und Grenzwert, Ergebnis */
  async pdfDocument(record, { tx }) {
    const [e] = await tx
      .select({ e: equipment, kind: equipmentKinds })
      .from(equipment)
      .innerJoin(equipmentKinds, eq(equipmentKinds.id, equipment.kindId))
      .where(eq(equipment.id, record.equipmentId as number));
    if (!e) throw new UserError('Arbeitsmittel nicht gefunden', 404);
    const limits = await equipmentLimits(tx, e.e.id);
    const disp = (record._display ?? {}) as Record<string, string>;
    const body: Content[] = [];
    const facts: [string, string][] = [
      ['Arbeitsmittel', `${e.e.number} ${e.e.name}`],
      ['Geräteart', e.kind.name],
      ['Hersteller / Typ', [e.e.manufacturer, e.e.model].filter(Boolean).join(' ')],
      ['Seriennummer', e.e.serialNumber ?? ''],
      ['Schutzklasse', e.e.protectionClass ? label(PROTECTION_CLASSES, e.e.protectionClass) : ''],
      ['Anschlussleitung', e.e.cableLengthM ? `${num(e.e.cableLengthM, 1)} m` : ''],
      ['Grundlage', e.kind.basis ?? ''],
      ['Prüfer', [record.testerName, disp.testerPartnerId].filter(Boolean).join(', ')],
      ['Prüfgerät', String(record.instrument ?? '')],
    ];
    body.push({ table: { widths: [mm(34), '*'], body: facts.filter(([, v]) => v).map(([k, v]) => [{ text: k, color: GREY }, v]) }, layout: 'noBorders' });
    const ok = (v: unknown) => (v === true ? 'ohne Mängel' : v === false ? 'Mängel' : 'nicht angegeben');
    const rows: [string, string, string, string][] = [
      ['Sichtprüfung', '', '', ok(record.visualOk)],
      ['Funktionsprüfung', '', '', ok(record.functionOk)],
    ];
    const measure = (name: string, v: unknown, unit: string, limit: number | undefined, max: boolean, digits = 3) => {
      if (v === null || v === undefined || v === '') return;
      const bad = limit !== undefined && (max ? Number(v) > limit : Number(v) < limit);
      rows.push([name, `${num(v, digits)} ${unit}`, limit !== undefined ? `${max ? 'max.' : 'min.'} ${num(limit, digits)} ${unit}` : '', limit === undefined ? '' : bad ? 'außerhalb' : 'eingehalten']);
    };
    measure('Schutzleiterwiderstand', record.peResistance, 'Ohm', limits.peResistanceMax, true);
    measure('Isolationswiderstand', record.insulation, 'MOhm', limits.insulationMin, false, 2);
    measure('Schutzleiterstrom', record.peCurrent, 'mA', limits.peCurrentMax, true);
    measure('Berührungsstrom', record.touchCurrent, 'mA', limits.touchCurrentMax, true);
    measure('Auslösezeit RCD', record.rcdTripMs, 'ms', undefined, true, 1);
    measure('Auslösestrom RCD', record.rcdTripMa, 'mA', undefined, true, 1);
    const head = ['Prüfschritt', 'Messwert', 'Grenzwert', 'Bewertung'].map((t) => ({ text: t, bold: true, color: GREY, fontSize: 8.5 }));
    body.push({
      table: {
        headerRows: 1,
        widths: ['*', mm(32), mm(32), mm(30)],
        body: [head, ...rows.map((r) => r.map((c, i) => (i === 3 && (c === 'außerhalb' || c === 'Mängel') ? { text: c, color: '#b3261e', bold: true } : c)))],
      },
      layout: 'lightHorizontalLines',
      margin: [0, mm(5), 0, 0],
    });
    const failed = record.result === 'failed';
    body.push({
      text: [{ text: 'Ergebnis: ', bold: true }, { text: label(TEST_RESULTS, record.result), bold: true, color: failed ? '#b3261e' : '#1f7a3a' }],
      fontSize: 12,
      margin: [0, mm(5), 0, mm(1)],
    });
    if (failed) body.push({ text: 'Das Arbeitsmittel darf bis zur Instandsetzung und erneuten Prüfung nicht benutzt werden.', bold: true });
    if (record.defects) body.push({ text: [{ text: 'Mängel: ', bold: true }, pdfSafe(record.defects)], margin: [0, mm(2), 0, 0] });
    if (record.notes) body.push({ text: [{ text: 'Bemerkungen: ', bold: true }, pdfSafe(record.notes)], margin: [0, mm(2), 0, 0] });
    if (record.nextDue) body.push({ text: [{ text: 'Nächste Prüfung: ', bold: true }, formatDate(record.nextDue)], margin: [0, mm(2), 0, 0] });
    body.push({
      stack: [{ canvas: [{ type: 'line', x1: 0, y1: 0, x2: 200, y2: 0, lineWidth: 0.6, lineColor: GREY }] }, { text: 'Datum, Unterschrift Prüfer', fontSize: 8, color: GREY }],
      margin: [0, mm(18), 0, 0],
    });
    const info: [string, string][] = [
      ['Protokoll', String(record.number ?? '')],
      ['Geprüft am', formatDate(record.testedOn)],
      ['Art', label(TEST_TYPES, record.testType)],
    ];
    return { subject: `Prüfprotokoll ${record.number}: ${e.e.number} ${e.e.name}`, recipient: [], info, body, fileName: `Pruefprotokoll_${record.number}.pdf` };
  },
  hooks: {
    async beforeCreate(data, ctx) {
      data.number = await ctx.nextSequence('equipment_test');
      if (typeof data.testerName === 'string') data.testerName = data.testerName.trim();
      if (!data.testerName) {
        data.testerName = ctx.user.name;
        if (data.testerUserId === undefined && !data.testerPartnerId) data.testerUserId = ctx.user.id;
      }
      if (!data.testType) data.testType = 'repeat';
    },
  },
});
