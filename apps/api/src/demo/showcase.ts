/**
 * Demodaten für alle Bereiche („Rundgang“). Läuft nach den Grunddaten der Demo (base.ts, `node dist/demo/cli.js`) und ergänzt den fiktiven
 * Netzbau-Betrieb um Benutzer, Vertrieb, Faktura, Verträge, Lastschrift, Einkauf, Lager, Zeiterfassung, Urlaub,
 * Lohn, Spesen, Fuhrpark, Tickets, QM, Schulungen, Leistungen, Formulare und Geräte.
 *
 * Alles geht über dieselben Prüfungen und Abläufe wie die Oberfläche (RecordsService, Aktionen, Datenbankregeln).
 * Daten liegen relativ zu heute (letzte Wochen bis nächste Wochen), damit Fristen, Erinnerungen und Plantafel passen.
 * Jeder Bereich läuft für sich: Scheitert einer, laufen die anderen weiter, der Bericht nennt den Fehler.
 * Ein zweiter Lauf tut nichts (Merker: Benutzer „petra.wagner@demo.kraken“).
 */
import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { getModel } from '../core/registry';
import { RecordsService } from '../core/records.service';
import type { UserContext } from '../core/model';
import { installPackage, isInstalled } from '../packages/packages';
import { importStatement, autoMatch } from '../billing/payments';
import { prenoticeDays } from '../billing/debit';
import { targetDayAfter } from '../billing/target';
import { startAttempt, lessonDone, finishAttempt, closeSession, addDueParticipants } from '../lms/lms';

type Row = Record<string, any>;

export const DEMO_PASSWORD = 'Demo-Kraken-2026';
export const SHOWCASE_MARKER = 'petra.wagner@demo.kraken';
const MARKER = SHOWCASE_MARKER;

const rs = new RecordsService();
const q = async (s: ReturnType<typeof sql>) => (await db.execute(s)).rows as Row[];
const one = async (s: ReturnType<typeof sql>) => (await q(s))[0];

/** Kalendertag relativ zu heute (Europe/Berlin), JJJJ-MM-TT */
function day(offset = 0): string {
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  const d = new Date(`${today}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}
/** Zeitpunkt an einem Tag (Ortszeit Berlin, grob über den Offset des Tages) */
function at(dayStr: string, hhmm: string): string {
  const probe = new Date(`${dayStr}T12:00:00Z`);
  const local = new Date(probe.toLocaleString('en-US', { timeZone: 'Europe/Berlin' }));
  const offH = Math.round((local.getTime() - new Date(probe.toLocaleString('en-US', { timeZone: 'UTC' })).getTime()) / 3_600_000);
  return `${dayStr}T${hhmm}:00+0${offH}:00`;
}
const monthStart = (offsetMonths = 0) => {
  const [y, m] = day().split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + offsetMonths, 1));
  return d.toISOString().slice(0, 10);
};
const SIG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const isoDow = (d: string) => ((new Date(`${d}T12:00:00Z`).getUTCDay() + 6) % 7) + 1;
/** Feiertage am Sitz der Firma (Vorjahr bis nächstes Jahr), gefüllt beim Start */
const holidays = new Set<string>();
const isWorkday = (d: string) => isoDow(d) <= 5 && !holidays.has(d);
/** die letzten n Arbeitstage (Mo–Fr ohne Feiertage) vor heute, älteste zuerst */
function pastWorkdays(n: number): string[] {
  const out: string[] = [];
  for (let i = 1; out.length < n && i < 200; i++) if (isWorkday(day(-i))) out.push(day(-i));
  return out.reverse();
}
/** Ausbildungsbeginn: der letzte 1. August, der lange genug her ist, damit alle Demo-Zeiten danach liegen */
function trainingStart(): string {
  const year = Number(day(-90).slice(0, 4));
  return day(-90) >= `${year}-08-01` ? `${year}-08-01` : `${year - 1}-08-01`;
}
/** die nächsten n Arbeitstage ab heute + offset Tage */
function futureWorkdays(n: number, offset: number): string[] {
  const out: string[] = [];
  for (let i = offset; out.length < n && i < offset + 200; i++) if (isWorkday(day(i))) out.push(day(i));
  return out;
}

export interface ShowcaseReport {
  sections: { name: string; ok: boolean; info: string }[];
  users: { login: string; name: string; role: string }[];
}

export class Showcase {
  private admin!: UserContext;
  private actors = new Map<string, UserContext>();
  private companyId!: number;
  private ids: Record<string, any> = {};
  readonly report: ShowcaseReport = { sections: [], users: [] };

  // ───────────── Hilfen ─────────────
  private model(name: string) {
    const m = getModel(name);
    if (!m) throw new Error(`Modell ${name} fehlt`);
    return m;
  }
  async c(name: string, data: Row, as: UserContext = this.admin): Promise<Row> {
    return rs.create(this.model(name), as, data) as Promise<Row>;
  }
  async u(name: string, id: number, data: Row, as: UserContext = this.admin): Promise<Row> {
    return rs.update(this.model(name), as, id, data) as Promise<Row>;
  }
  async a(name: string, id: number, key: string, input: Row = {}, as: UserContext = this.admin) {
    return rs.runAction(this.model(name), as, id, key, input);
  }
  async la(name: string, key: string, input: Row = {}, as: UserContext = this.admin) {
    return rs.runListAction(this.model(name), as, key, input);
  }
  private who(key: string) {
    const u = this.actors.get(key);
    if (!u) throw new Error(`Demo-Benutzer ${key} fehlt`);
    return u;
  }
  private async idOf(table: string, where: string): Promise<number> {
    const r = await one(sql.raw(`SELECT id FROM ${table} WHERE ${where} ORDER BY id LIMIT 1`));
    if (!r) throw new Error(`${table}: ${where} nicht gefunden`);
    return Number(r.id);
  }
  private emp(name: string) {
    return this.idOf('employees', `full_name = '${name.replace(/'/g, "''")}'`);
  }
  private product(code: string) {
    return this.idOf('products', `default_code = '${code}'`);
  }
  private partner(name: string) {
    return this.idOf('partners', `name = '${name.replace(/'/g, "''")}'`);
  }

  private async section(name: string, fn: () => Promise<string | void>) {
    try {
      const info = (await fn()) ?? '';
      this.report.sections.push({ name, ok: true, info });
    } catch (e) {
      const cause = (e as any)?.cause?.message;
      const msg = cause ?? (e instanceof Error ? ((e as any).response?.message ?? e.message) : String(e));
      const fields = (e as any).response?.fields ? ` ${JSON.stringify((e as any).response.fields)}` : '';
      this.report.sections.push({ name, ok: false, info: `${typeof msg === 'string' ? msg : JSON.stringify(msg)}${fields}` });
    }
  }

  // ───────────── Ablauf ─────────────
  async run(): Promise<ShowcaseReport | null> {
    if (await one(sql`SELECT 1 FROM users WHERE login = ${MARKER}`)) return null;
    const [main] = await q(sql`SELECT id FROM companies ORDER BY id LIMIT 1`);
    this.companyId = Number(main.id);
    const admin = await one(sql`SELECT id, name, login FROM users WHERE id IN (SELECT user_id FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE r.name = 'Administrator') ORDER BY id LIMIT 1`);
    const companies = (await q(sql`SELECT id FROM companies`)).map((r) => Number(r.id));
    this.admin = { id: Number(admin.id), name: String(admin.name), login: String(admin.login), companyId: this.companyId, companyIds: companies, permissions: new Set(['*']) };

    await this.section('Grundeinstellungen, Benutzer und Rollen', () => this.basics());
    // nach den Grundeinstellungen: dort steht das Bundesland
    const year = Number(day().slice(0, 4));
    const free = await q(sql`SELECT h.day::text AS day FROM companies c, generate_series(${year - 1}::int, ${year + 1}::int) y, kraken_holidays(y, c.holiday_state) h WHERE c.id = ${this.companyId}`);
    for (const h of free) holidays.add(String(h.day));
    await this.section('Vorlagenpaket Energie/Netzbau', () => this.packages());
    await this.section('Vertrieb (Leads)', () => this.sales());
    await this.section('Aufträge, Aufmaß und Rechnungen', () => this.billing());
    await this.section('Serviceverträge und Lastschrift', () => this.contracts());
    await this.section('Einkauf und Eingangsrechnungen', () => this.purchasing());
    await this.section('Lager, Kabel und Inventur', () => this.stock());
    await this.section('Zeiterfassung, Urlaub und Krankheit', () => this.attendance());
    await this.section('Spesen und Dienstreisen', () => this.expenses());
    await this.section('Fuhrpark', () => this.fleet());
    await this.section('Kontoauszug und Bankabgleich', () => this.bank());
    await this.section('Tickets (Kundendienst und intern)', () => this.tickets());
    await this.section('Qualitätsmanagement', () => this.qm());
    await this.section('Schulungen', () => this.lms());
    await this.section('Leistungsvorgaben und Bonus', () => this.performance());
    await this.section('Außendienst: Berichte, Formulare, Geräte', () => this.field());
    await this.section('Lohn: Überstunden und LODAS-Export', () => this.payroll());
    return this.report;
  }

  // ───────────── Grundeinstellungen ─────────────
  private async basics() {
    await this.u('company', this.companyId, {
      street: 'Industriestraße 14', zip: '12345', city: 'Musterstadt', vatId: 'DE298765432', taxNumber: '316/5714/0815',
      email: 'info@netzbau-demo.example', phone: '0201 123456-0', website: 'https://netzbau-demo.example',
      registerCourt: 'Amtsgericht Musterstadt', registerNumber: 'HRB 9876', managingDirectors: 'Martin Berger',
      iban: 'DE89 3704 0044 0532 0130 00', bic: 'COBADEFFXXX', bankName: 'Commerzbank Dortmund', creditorId: 'DE98ZZZ09999999999',
      datevConsultantNumber: '1234567', datevClientNumber: '10001', datevChart: '03', datevBankAccount: '1200',
      lodasHoursWageType: '100', lodasBonusWageType: '300', lodasOvertimeWageType: '920', lodasHoursMode: 'sum',
      holidayState: 'NW', attendanceEarlyHour: 6, attendanceAutoCloseHours: 12, vacationDays: '30',
      purchaseApprovalThreshold: '2500', rebillMarkup: '10',
    });
    // Arbeitszeit, Personalnummern, Ausweise, Vorgesetzte
    const staff: [string, number, string, string, 'hourly' | 'salary', string | null][] = [
      ['Martin Berger', 40, '1001', '0004 711 001', 'salary', null],
      ['Tobias Schulte', 40, '1002', '0004 711 002', 'salary', 'Martin Berger'],
      ['Katarzyna Nowak', 40, '1003', '0004 711 003', 'salary', 'Martin Berger'],
      ['Laura Becker', 40, '1004', '0004 711 004', 'salary', 'Martin Berger'],
      ['Petra Wagner', 30, '1005', '0004 711 005', 'salary', 'Martin Berger'],
      ['Andreas Kowalski', 40, '1006', '0004 711 006', 'hourly', 'Tobias Schulte'],
      ['Mehmet Yılmaz', 40, '1007', '0004 711 007', 'hourly', 'Andreas Kowalski'],
      ['Sven Richter', 40, '1008', '0004 711 008', 'hourly', 'Andreas Kowalski'],
      ['Ivan Petrov', 40, '1009', '0004 711 009', 'hourly', 'Andreas Kowalski'],
      ['Daniel Wolff', 40, '1010', '0004 711 010', 'hourly', 'Andreas Kowalski'],
      ['Emre Şahin', 40, '1011', '0004 711 011', 'hourly', 'Tobias Schulte'],
      ['Lukas Fischer', 40, '1012', '0004 711 012', 'hourly', 'Tobias Schulte'],
      ['Rafał Zieliński', 40, '1013', '0004 711 013', 'hourly', 'Tobias Schulte'],
      ['Jonas Klein', 40, '1014', '0004 711 014', 'hourly', 'Katarzyna Nowak'],
      ['Nina Hartmann', 32, '1015', '0004 711 015', 'hourly', 'Katarzyna Nowak'],
      ['Ahmet Öztürk', 40, '1016', '0004 711 016', 'hourly', 'Katarzyna Nowak'],
      ['Werner Krause', 40, '1017', '0004 711 017', 'salary', 'Tobias Schulte'],
      ['Tim Neumann', 40, '1018', '0004 711 018', 'hourly', 'Andreas Kowalski'],
      ['Hannah Vogel', 20, '1019', '0004 711 019', 'hourly', 'Katarzyna Nowak'],
      ['Gisela Brandt', 10, '1020', '0004 711 020', 'hourly', 'Petra Wagner'],
      ['Klaus Dietrich', 40, '1021', '0004 711 021', 'hourly', 'Andreas Kowalski'],
    ];
    const empIds: Record<string, number> = {};
    for (const [name] of staff) empIds[name] = await this.emp(name);
    for (const [name, hours, pnr, badge, wage, manager] of staff) {
      await this.u('employee', empIds[name], {
        weeklyHours: String(hours), workDays: hours <= 20 ? '123' : hours <= 32 ? '1234' : '12345', personnelNumber: pnr, badge, wageType: wage,
        entryDate: name === 'Tim Neumann' ? trainingStart() : '2021-03-01', surchargeEligible: wage === 'hourly',
        employmentType: name === 'Tim Neumann' ? 'trainee' : name === 'Hannah Vogel' ? 'student' : name === 'Gisela Brandt' ? 'mini' : hours < 40 ? 'part' : 'full',
        managerId: manager ? empIds[manager] : null,
        vacationDays: '30',
      });
    }
    await this.u('employee', empIds['Mehmet Yılmaz'], { deputyId: empIds['Sven Richter'] });
    await this.u('employee', empIds['Andreas Kowalski'], { deputyId: empIds['Tobias Schulte'] });
    this.ids.emp = empIds;

    // Benutzer je Rolle, mit Mitarbeiter verknüpft
    const roles = Object.fromEntries((await q(sql`SELECT id, name FROM roles`)).map((r) => [r.name, Number(r.id)]));
    const people: [string, string, string, string[]][] = [
      ['petra', 'Petra Wagner', MARKER, ['Personal', 'Faktura']],
      ['tobias', 'Tobias Schulte', 'tobias.schulte@demo.kraken', ['Disposition', 'Einkauf', 'Vertrieb', 'Prozessverantwortliche']],
      ['katarzyna', 'Katarzyna Nowak', 'katarzyna.nowak@demo.kraken', ['Disposition', 'Qualitätsmanagement', 'Schulungsverwaltung']],
      ['laura', 'Laura Becker', 'laura.becker@demo.kraken', ['Disposition', 'Tickets bearbeiten', 'Vertrieb']],
      ['martin', 'Martin Berger', 'martin.berger@demo.kraken', ['Administrator']],
      ['andreas', 'Andreas Kowalski', 'andreas.kowalski@demo.kraken', ['Monteur', 'Arbeitssicherheit']],
      ['mehmet', 'Mehmet Yılmaz', 'mehmet.yilmaz@demo.kraken', ['Monteur']],
      ['jonas', 'Jonas Klein', 'jonas.klein@demo.kraken', ['Monteur']],
      ['werner', 'Werner Krause', 'werner.krause@demo.kraken', ['Lager', 'Einkauf']],
    ];
    for (const [key, name, login, roleNames] of people) {
      const limit = key === 'martin' ? '100000' : key === 'tobias' ? '5000' : key === 'werner' ? '1500' : undefined;
      const u = await this.c('user', { name, login, password: DEMO_PASSWORD, companyId: this.companyId, roleIds: roleNames.map((r) => roles[r]).filter(Boolean), notifyChannel: 'app', approvalLimit: limit });
      await this.u('employee', empIds[name], { userId: u.id, workEmail: login });
      this.actors.set(key, { id: Number(u.id), name, login, companyId: this.companyId, companyIds: this.admin.companyIds, permissions: new Set(['*']) });
      this.report.users.push({ login, name, role: roleNames.join(', ') });
    }
    // Urlaub entscheidet der Benutzer des Vorgesetzten
    const userOfEmp = Object.fromEntries(people.map(([key, name]) => [name, this.actors.get(key)!.id]));
    for (const [name, , , , , manager] of staff) if (manager && userOfEmp[manager]) await this.u('employee', empIds[name], { leaveApproverId: userOfEmp[manager] });
    // Kiosk-Benutzer (Stempeluhr am Eingang)
    await this.c('user', { name: 'Kiosk Eingang Musterstadt', login: 'kiosk@demo.kraken', password: DEMO_PASSWORD, companyId: this.companyId, roleIds: [roles['Zeiterfassung (Terminal)']] });
    this.report.users.push({ login: 'kiosk@demo.kraken', name: 'Kiosk Eingang Musterstadt', role: 'Zeiterfassung (Terminal)' });
    return `${staff.length} Mitarbeiter mit Arbeitszeit, ${people.length + 1} Benutzer`;
  }

  private async packages() {
    if (!(await isInstalled('energie-netzbau'))) await installPackage('energie-netzbau', this.admin.id);
    return 'Geschäftsbereiche, Projektvorlagen, Formulare, Gerätearten';
  }

  // ───────────── Vertrieb ─────────────
  private async sales() {
    const areas = Object.fromEntries((await q(sql`SELECT id, code FROM business_areas`)).map((r) => [r.code, Number(r.id)]));
    const sources = (await q(sql`SELECT id, name FROM lead_sources ORDER BY id`)).map((r) => Number(r.id));
    const reasons = (await q(sql`SELECT id FROM lead_lost_reasons ORDER BY id`)).map((r) => Number(r.id));
    const tobias = this.who('tobias');
    const laura = this.who('laura');
    const leads: Row[] = [
      { customerType: 'private', contactName: 'Familie Morgenroth', email: 'morgenroth@privat.example', phone: '0231 555 77', street: 'Am Hang 3', zip: '44227', city: 'Dortmund', businessAreaId: areas.PVP, sourceId: sources[0], expectedRevenue: '18000', description: 'PV mit Speicher, Dach Süd, ca. 45 m²' },
      { customerType: 'private', contactName: 'Herr Albrecht', email: 'albrecht@privat.example', phone: '02304 12 34 56', street: 'Lindenweg 9', zip: '58239', city: 'Schwerte', businessAreaId: areas.WP, sourceId: sources[1], expectedRevenue: '24000', description: 'Wärmepumpe statt Gasheizung, Altbau 1978' },
      { customerType: 'business', companyName: 'Autohaus Kemper GmbH', contactName: 'Frau Kemper', email: 'kemper@autohaus-kemper.example', phone: '02303 44 55 0', street: 'Hansastraße 101', zip: '59425', city: 'Unna', businessAreaId: areas.LS, sourceId: sources[2], expectedRevenue: '42000', description: '8 Ladepunkte für Kundenparkplatz und Werkstatt' },
      { customerType: 'business', companyName: 'Logistik Dreher KG', contactName: 'Herr Dreher', email: 'dreher@logistik-dreher.example', phone: '0201 77 66 55', street: 'Am Hafen 4', zip: '59174', city: 'Kamen', businessAreaId: areas.PVG, sourceId: sources[0], expectedRevenue: '96000', description: 'PV auf Hallendach 2.400 m², Eigenverbrauch' },
      { customerType: 'private', contactName: 'Familie Yıldız', email: 'yildiz@privat.example', phone: '0231 98 76 54', street: 'Rosenstraße 17', zip: '44141', city: 'Dortmund', businessAreaId: areas.LS, sourceId: sources[1], expectedRevenue: '2400', description: 'Wallbox 11 kW in der Garage' },
      { customerType: 'business', companyName: 'Bäckerei Sonnenschein', contactName: 'Herr Sonnenschein', email: 'info@baeckerei-sonnenschein.example', phone: '02304 55 44 33', street: 'Marktplatz 2', zip: '58239', city: 'Schwerte', businessAreaId: areas.PVG, sourceId: sources[0], expectedRevenue: '31000', description: 'PV und Speicher für Backstube' },
    ];
    const created: Row[] = [];
    for (const [i, l] of leads.entries()) created.push(await this.c('lead', { ...l, userId: i % 2 ? laura.id : tobias.id, expectedClose: day(14 + i * 7) }, i % 2 ? laura : tobias));
    // Ortstermin, Wiedervorlage, Angebot, gewonnen, verloren
    await this.a('lead', created[0].id, 'visit', { siteVisitAt: at(day(2), '10:00'), userId: tobias.id }, tobias);
    await this.a('lead', created[1].id, 'followup', { nextActionOn: day(-1), nextAction: 'Rückruf wegen Förderantrag (überfällig)' }, laura);
    const quote = await this.a('lead', created[2].id, 'quote', { name: 'Angebot Ladepark Autohaus Kemper', billingMethod: 'ordered' }, laura);
    const quoteId = Number((quote.record as Row | null)?.orderIds?.[0] ?? (await one(sql`SELECT id FROM sale_orders WHERE lead_id = ${created[2].id} ORDER BY id DESC LIMIT 1`)).id);
    await this.c('sale_order_line', { orderId: quoteId, description: 'Ladestation 22 kW, wandmontiert, inkl. Lastmanagement', quantity: '8', uomId: 1, unitPrice: '2890', taxRate: '19' });
    await this.c('sale_order_line', { orderId: quoteId, description: 'Kabeltrasse und Zuleitung', quantity: '1', uomId: 10, unitPrice: '9800', taxRate: '19' });
    await this.a('sale_order', quoteId, 'send', {}, laura);
    const won = await this.a('lead', created[4].id, 'quote', { name: 'Wallbox Familie Yıldız', billingMethod: 'ordered' }, laura);
    const wonOrder = Number((await one(sql`SELECT id FROM sale_orders WHERE lead_id = ${created[4].id} ORDER BY id DESC LIMIT 1`)).id);
    void won;
    await this.c('sale_order_line', { orderId: wonOrder, description: 'Wallbox 11 kW inkl. Montage und Anmeldung beim Netzbetreiber', quantity: '1', uomId: 10, unitPrice: '1990', taxRate: '19' });
    await this.a('lead', created[4].id, 'won', { orderId: wonOrder, createProject: true, startDate: day(7), managerId: tobias.id }, laura);
    if ((await one(sql`SELECT state FROM sale_orders WHERE id = ${wonOrder}`)).state !== 'confirmed') await this.a('sale_order', wonOrder, 'confirm', {}, laura);
    await this.a('lead', created[5].id, 'lost', { lostReasonId: reasons[0], lostNote: 'Mitbewerber 12 % günstiger' }, tobias);
    return `${leads.length} Leads in allen Phasen (Ortstermin, Wiedervorlage, Angebot, gewonnen, verloren)`;
  }

  // ───────────── Faktura ─────────────
  private async billing() {
    const petra = this.who('petra');
    const rheinruhr = await this.partner('Rheinruhr Netz GmbH');
    const stadtwerke = await this.partner('Stadtwerke Emscherstadt AG');
    const glasfaser = await this.partner('Glasfaser Westfalen GmbH');
    const wohnbau = await this.partner('Wohnbau Ruhrbogen eG');
    const project1 = await this.idOf('projects', `partner_id = ${rheinruhr}`);
    const project3 = await this.idOf('projects', `partner_id = ${glasfaser}`);
    const project5 = await this.idOf('projects', `partner_id = ${wohnbau}`);
    await this.u('partner', rheinruhr, { invoiceEmail: 'rechnungen@rheinruhr-netz.example', paymentTermDays: 30, skontoDays: 10, skontoPercent: '2', buyerReference: '04011000-12345-67' });

    // 1) Rahmenauftrag nach Aufmaß: Positionen, Aufmaß aus den Aufgaben, Rechnung
    const so = await this.c('sale_order', { name: 'Rahmenvertrag Hausanschlüsse 2026 – Los 3', partnerId: rheinruhr, projectId: project1, billingMethod: 'measured', customerRef: 'BE-2026-0417', frameOrderRef: 'RV-HA-2026' });
    for (const [code, qty] of [['HA-GAS15', 40], ['HA-WAS15', 25], ['KOPFL', 30], ['OF-PFL', 120], ['STD-FA', 200]] as const) {
      await this.c('sale_order_line', { orderId: so.id, productId: await this.product(code), quantity: String(qty) });
    }
    await this.a('sale_order', so.id, 'confirm');
    const lines = await q(sql`SELECT id, product_id FROM sale_order_lines WHERE order_id = ${so.id} ORDER BY id`);
    const m1 = await this.c('measurement', { orderId: so.id, periodStart: monthStart(-1), periodEnd: day(-1 - Number(day().slice(8, 10)) + 1) });
    const tasks = (await q(sql`SELECT id FROM tasks WHERE project_id = ${project1} ORDER BY id LIMIT 4`)).map((r) => Number(r.id));
    for (const [i, t] of tasks.entries()) {
      await this.c('measurement_line', { measurementId: m1.id, orderLineId: lines[i % 2].id, taskId: t, quantity: '1' });
      await this.c('measurement_line', { measurementId: m1.id, orderLineId: lines[2].id, taskId: t, quantity: '1' });
      await this.c('measurement_line', { measurementId: m1.id, orderLineId: lines[3].id, taskId: t, quantity: String(4 + i) });
    }
    await this.a('measurement', m1.id, 'submit');
    await this.a('measurement', m1.id, 'approve', {}, this.who('tobias'));
    await this.a('sale_order', so.id, 'invoice', { invoiceType: 'standard', basis: 'measured', invoiceDate: day(-20) }, petra);
    const inv1 = await one(sql`SELECT id FROM invoices WHERE order_id = ${so.id} ORDER BY id DESC LIMIT 1`);
    await this.a('invoice', inv1.id, 'post', {}, petra);
    // zweites Aufmaß: eingereicht, wartet auf Freigabe
    const m2 = await this.c('measurement', { orderId: so.id, periodStart: monthStart(0), periodEnd: day(-1) });
    await this.c('measurement_line', { measurementId: m2.id, orderLineId: lines[0].id, taskId: tasks[0], quantity: '2' });
    await this.c('measurement_line', { measurementId: m2.id, orderLineId: lines[4].id, description: 'Regiestunden Leitungsortung', quantity: '6' });
    await this.a('measurement', m2.id, 'submit');

    // 2) Festpreisauftrag mit Abschlag und Schlussrechnung
    const so2 = await this.c('sale_order', { name: 'Versorgung Quartier Ruhrbogen – Festpreis', partnerId: wohnbau, projectId: project5, billingMethod: 'ordered', customerRef: 'WR-77/2026', handlingFeePercent: '0' });
    await this.c('sale_order_line', { orderId: so2.id, description: 'Erschließung Gas/Wasser/Glasfaser 24 WE, pauschal', quantity: '1', uomId: 10, unitPrice: '86400', taxRate: '19' });
    await this.c('sale_order_line', { orderId: so2.id, productId: await this.product('MSH-KL'), quantity: '24' });
    await this.a('sale_order', so2.id, 'confirm');
    await this.a('sale_order', so2.id, 'invoice', { invoiceType: 'down_payment', dpMode: 'percent', dpValue: '30', invoiceDate: day(-40) }, petra);
    const dp = await one(sql`SELECT id FROM invoices WHERE order_id = ${so2.id} ORDER BY id DESC LIMIT 1`);
    await this.a('invoice', dp.id, 'post', {}, petra);
    const dpRow = await one(sql`SELECT amount_total::float AS t FROM invoices WHERE id = ${dp.id}`);
    await this.a('invoice', dp.id, 'pay', { date: day(-25), amount: String(dpRow.t) }, petra);

    // 3) Einzelrechnungen: bezahlt mit Skonto, teilbezahlt, überfällig mit Mahnung, Gutschrift, Entwurf
    const mk = async (partnerId: number, date: string, items: [string, string, string][], extra: Row = {}) => {
      const inv = await this.c('invoice', { partnerId, invoiceDate: date, invoiceType: 'standard', ...extra }, petra);
      for (const [desc, qty, price] of items) await this.c('invoice_line', { invoiceId: inv.id, description: desc, quantity: qty, uomId: 2, unitPrice: price, taxRate: '19' }, petra);
      return Number(inv.id);
    };
    const a = await mk(stadtwerke, day(-35), [['Störungsbeseitigung Wasserleitung Am Wasserturm 12', '6', '68'], ['Bagger 8 t inkl. Fahrer', '4', '98']], { projectId: await this.idOf('projects', `partner_id = ${stadtwerke}`), skontoDays: 10, skontoPercent: '2', paymentTermDays: 30 });
    await this.a('invoice', a, 'post', {}, petra);
    const at = await one(sql`SELECT amount_total::float AS t FROM invoices WHERE id = ${a}`);
    await this.a('invoice', a, 'pay', { date: day(-28), amount: (Math.round(at.t * 98) / 100).toFixed(2), rest: 'skonto' }, petra);
    const b = await mk(glasfaser, day(-30), [['Tiefbau Glasfaser Haltern Süd, Abschlag Oktober', '120', '58']], { projectId: project3 });
    await this.a('invoice', b, 'post', {}, petra);
    await this.a('invoice', b, 'pay', { date: day(-5), amount: '3000', rest: 'open', note: 'Teilzahlung laut Avis' }, petra);
    const c = await mk(await this.partner('Gemeindewerke Haldenbach'), day(-60), [['Hausanschluss Wasser Kirchplatz 4', '1', '1690'], ['Oberfläche Pflaster', '8', '58']], { paymentTermDays: 14 });
    await this.a('invoice', c, 'post', {}, petra);
    await this.a('invoice', c, 'dun', { sendMail: false }, petra);
    const d = await mk(stadtwerke, day(-15), [['Spülbohrung da63', '35', '42']]);
    await this.a('invoice', d, 'post', {}, petra);
    await this.a('invoice', d, 'reverse', {}, petra);
    await mk(wohnbau, day(), [['Baustellensicherung Quartier Ruhrbogen (Entwurf)', '1', '850']]);
    return 'Aufmaßauftrag mit freigegebenem und offenem Aufmaß, Abschlag, Skonto, Teilzahlung, Mahnung, Gutschrift, Entwurf';
  }

  // ───────────── Verträge und Lastschrift ─────────────
  private async contracts() {
    const petra = this.who('petra');
    const areas = Object.fromEntries((await q(sql`SELECT id, code FROM business_areas`)).map((r) => [r.code, Number(r.id)]));
    const customers: [string, string, string, string, string, string][] = [
      ['Familie Morgenroth', 'Am Hang 3', '44227', 'Dortmund', 'DE02 1203 0000 0000 2020 51', 'MR-0001'],
      ['Dr. Ulrike Hansen', 'Parkallee 12', '58239', 'Schwerte', 'DE02 5001 0517 0137 0750 30', 'MR-0002'],
      ['Familie Kowalczyk', 'Weidenweg 5', '12345', 'Musterstadt', 'DE91 1000 0000 0123 4567 89', 'MR-0003'],
    ];
    const pv = await this.c('product', { name: 'Wartung PV-Anlage (jährlich)', type: 'service', uomId: 10, salePrice: '189', taxRate: '19', canBeSold: true });
    let n = 0;
    for (const [name, street, zip, city, iban, mref] of customers) {
      const p = await this.c('partner', { name, street, zip, city, countryCode: 'DE', isCustomer: true, email: `${mref.toLowerCase()}@privat.example` });
      const bank = await this.c('partner_bank', { partnerId: p.id, iban });
      await this.u('partner', Number(p.id), { paymentMethod: 'debit', mandateRef: mref, mandateDate: day(-200), mandateBankId: bank.id });
      const c = await this.c('service_contract', {
        name: `Wartungsvertrag PV ${name}`, partnerId: p.id, businessAreaId: areas.PVP, startDate: monthStart(-10), minTermMonths: 24, renewMonths: 12, noticeDays: 90,
        billingMonths: '12', billingMode: 'advance', serviceMonths: '12', nextServiceOn: day(10 + n * 9), serviceLeadDays: 21, serviceTitle: 'Jahreswartung PV-Anlage', serviceHours: '2',
        siteStreet: street, siteZip: zip, siteCity: city, userId: this.who('tobias').id,
      }, petra);
      await this.c('service_contract_line', { contractId: c.id, productId: pv.id, quantity: '1' }, petra);
      await this.a('service_contract', Number(c.id), 'activate', {}, petra);
      n++;
    }
    // fällige Rechnungen und Termine erzeugen, Rechnungen buchen
    await this.la('service_contract', 'run_due', {}, petra);
    const drafts = await q(sql`SELECT i.id FROM invoices i JOIN service_contracts c ON c.id = i.service_contract_id WHERE i.state = 'draft'`).catch(() => [] as Row[]);
    for (const d of drafts) await this.a('invoice', Number(d.id), 'post', {}, petra);
    // Kündigung eines Vertrags
    const last = await one(sql`SELECT id FROM service_contracts ORDER BY id DESC LIMIT 1`);
    await this.a('service_contract', Number(last.id), 'notice', { noticeReceivedOn: day(-3) }, petra);
    // Lastschrift-Lauf: offene Lastschrift-Rechnungen einsammeln und verbuchen – Einzug nach Ablauf der Vorabankündigung
    const run = await this.c('debit_run', { executionDate: targetDayAfter(day(prenoticeDays()), 0) }, petra);
    await this.a('debit_run', Number(run.id), 'collect', {}, petra);
    const lines = await one(sql`SELECT count(*)::int AS n FROM debit_run_lines WHERE run_id = ${run.id}`);
    if (lines.n > 0) await this.a('debit_run', Number(run.id), 'execute', {}, petra);
    return `${customers.length} Wartungsverträge mit SEPA-Mandat, ${drafts.length} Vertragsrechnungen, Lastschrift-Lauf mit ${lines.n} Einzügen, eine Kündigung`;
  }

  // ───────────── Einkauf ─────────────
  private async purchasing() {
    const tobias = this.who('tobias');
    const andreas = this.who('andreas');
    const werner = this.who('werner');
    const main = await this.idOf('stock_locations', `kind = 'internal' AND parent_id IS NULL`);
    const van = await this.idOf('stock_locations', `name = 'Fahrzeug MU-NB 401'`);
    const project1 = await this.idOf('projects', `code IS NOT NULL OR true`);
    const task = await this.idOf('tasks', `project_id = ${project1}`);
    const rohr = await this.product('PE32G');
    const muffe = await this.product('ESM32');
    const aba = await this.product('ABA6332');
    const brandt = await this.partner('Rohrhandel Brandt KG');
    const schulte = await this.partner('Kabel & Leerrohr Schulte GmbH');
    for (const [code, sup] of [['PE32G', brandt], ['ESM32', brandt], ['ABA6332', brandt], ['SP7', schulte], ['HUEP', schulte]] as const) {
      await this.u('product', await this.product(code), { supplierId: sup });
    }
    // Materialanforderung vom Monteur: eingereicht → freigegeben → beschafft
    const mr = await this.c('material_request', { name: 'Material HA Ginsterweg', taskId: task, locationId: van, sourceLocationId: main, neededBy: day(3) }, andreas);
    await this.c('material_request_line', { requestId: mr.id, productId: rohr, quantity: '60' }, andreas);
    await this.c('material_request_line', { requestId: mr.id, productId: aba, quantity: '25' }, andreas);
    await this.a('material_request', Number(mr.id), 'submit', {}, andreas);
    if ((await one(sql`SELECT state FROM material_requests WHERE id = ${mr.id}`)).state === 'to_approve') await this.a('material_request', Number(mr.id), 'approve', {}, tobias);
    await this.a('material_request', Number(mr.id), 'procure', {}, werner).catch(() => undefined);
    const mr2 = await this.c('material_request', { name: 'Kleinmaterial Störungsdienst', locationId: van, sourceLocationId: main, neededBy: day(5) }, this.who('mehmet'));
    await this.c('material_request_line', { requestId: mr2.id, productId: muffe, quantity: '20' }, this.who('mehmet'));
    await this.a('material_request', Number(mr2.id), 'submit', {}, this.who('mehmet'));

    // Bestellung über der Freigabegrenze: Freigabe, Versand, Wareneingang, Rechnung
    const po = await this.c('purchase_order', { partnerId: brandt, date: day(-12), expectedDate: day(-5), projectId: project1, locationId: main }, werner);
    await this.c('purchase_order_line', { orderId: po.id, productId: rohr, quantity: '500', unitPrice: '2.15' }, werner);
    await this.c('purchase_order_line', { orderId: po.id, productId: aba, quantity: '40', unitPrice: '54.20' }, werner);
    await this.c('purchase_order_line', { orderId: po.id, description: 'Frachtpauschale', quantity: '1', uomId: 10, unitPrice: '65', taxRate: '19' }, werner);
    await this.a('purchase_order', Number(po.id), 'submit', {}, werner);
    if ((await one(sql`SELECT state FROM purchase_orders WHERE id = ${po.id}`)).state === 'to_approve') await this.a('purchase_order', Number(po.id), 'approve', {}, this.who('martin'));
    await this.a('purchase_order', Number(po.id), 'send', { expectedDate: day(-5), supplierRef: 'AB-77812' }, werner);
    await this.a('purchase_order', Number(po.id), 'receive', { mode: 'all', reference: 'LS 4471' }, werner);
    await this.a('purchase_order', Number(po.id), 'bill', { vendorRef: 'RB-2026-11873', invoiceDate: day(-4) }, werner);
    const vb = await one(sql`SELECT id FROM vendor_bills WHERE purchase_order_id = ${po.id} ORDER BY id DESC LIMIT 1`);
    await this.a('vendor_bill', Number(vb.id), 'approve', {}, tobias);
    await this.a('vendor_bill', Number(vb.id), 'pay', { paidAt: day(-1) }, this.who('petra'));
    // zweite Bestellung: versandt, Ware unterwegs
    const po2 = await this.c('purchase_order', { partnerId: schulte, date: day(-2), expectedDate: day(4), locationId: main }, werner);
    await this.c('purchase_order_line', { orderId: po2.id, productId: await this.product('SP7'), quantity: '2000', unitPrice: '0.38' }, werner);
    await this.c('purchase_order_line', { orderId: po2.id, productId: await this.product('HUEP'), quantity: '30', unitPrice: '17.20' }, werner);
    await this.a('purchase_order', Number(po2.id), 'submit', {}, werner);
    if ((await one(sql`SELECT state FROM purchase_orders WHERE id = ${po2.id}`)).state === 'to_approve') await this.a('purchase_order', Number(po2.id), 'approve', {}, this.who('martin'));
    await this.a('purchase_order', Number(po2.id), 'send', { expectedDate: day(4) }, werner);
    // Eingangsrechnung ohne Bestellung (Subunternehmer, zur Prüfung)
    const sub = await this.c('vendor_bill', { partnerId: await this.partner('Horizontalbohrtechnik Ruhr GmbH'), vendorRef: 'HB-2026-311', invoiceDate: day(-6), receivedDate: day(-5), projectId: await this.idOf('projects', `name LIKE 'FTTH%'`) }, this.who('petra'));
    await this.c('vendor_bill_line', { billId: sub.id, description: 'Spülbohrung da63, 180 m', quantity: '180', unitPrice: '31', taxRate: '19' }, this.who('petra'));
    await this.c('vendor_bill_line', { billId: sub.id, description: 'Baustelleneinrichtung', quantity: '1', unitPrice: '450', taxRate: '19' }, this.who('petra'));
    return 'Materialanforderungen (freigegeben, eingereicht), Bestellung mit Freigabe → Wareneingang → Rechnung → bezahlt, offene Bestellung, Subunternehmer-Rechnung zur Prüfung';
  }

  // ───────────── Lager ─────────────
  private async stock() {
    const werner = this.who('werner');
    const main = await this.idOf('stock_locations', `kind = 'internal' AND parent_id IS NULL`);
    const supplier = await this.idOf('stock_locations', `kind = 'supplier'`);
    const site = await this.idOf('stock_locations', `kind = 'site'`);
    const van = await this.idOf('stock_locations', `name = 'Fahrzeug MU-NB 402'`);
    const task = await this.idOf('tasks', `name LIKE 'HA Gas Ahorn%'`);
    const move = async (productCode: string, qty: string, from: number, to: number, reference: string, extra: Row = {}) => {
      const m = await this.c('stock_move', { productId: await this.product(productCode), quantity: qty, fromLocationId: from, toLocationId: to, reference, ...extra }, werner);
      await this.a('stock_move', Number(m.id), 'book', {}, werner);
    };
    await move('SAND02', '12', supplier, main, 'LS Baustoffe Nordring 8812');
    await move('ESM32', '80', supplier, main, 'LS Rohrhandel Brandt 4497');
    await move('PE40G', '200', supplier, main, 'LS Rohrhandel Brandt 4502');
    await move('PE40G', '60', main, van, 'Fahrzeugbeladung');
    await move('ESM32', '12', main, van, 'Fahrzeugbeladung');
    await move('PE40G', '18', van, site, 'Verbrauch HA Ahornstraße', { taskId: task });
    // Entwurf: noch nicht gebucht
    await this.c('stock_move', { productId: await this.product('KASPH'), quantity: '10', fromLocationId: main, toLocationId: van, reference: 'Beladung morgen' }, werner);
    // Kabel: neues Stück, Abschnitt für eine Aufgabe
    const kabel = await this.product('NAYY4150');
    await move('NAYY4150', '500', supplier, main, 'LS Kabel & Leerrohr Schulte 1180');
    const piece = await this.c('cable_piece', { productId: kabel, locationId: main, originalLength: '500', lot: `T-${day().slice(2, 4)}17` }, werner);
    await this.a('cable_piece', Number(piece.id), 'cut', { length: '42.5', taskId: task, reference: 'Zuleitung Trafostation' }, werner);
    await this.a('cable_piece', Number(piece.id), 'cut', { length: '18', reference: 'Reserve Störungsdienst' }, werner);
    // Inventur Regal A: gezählt, noch nicht abgeschlossen
    const regal = await this.idOf('stock_locations', `name = 'Regal A'`);
    const inv = await this.c('stock_inventory', { name: `Inventur Regal A ${day().slice(0, 7)}`, locationId: regal, date: day() }, werner);
    await this.a('stock_inventory', Number(inv.id), 'start', {}, werner);
    const lines = await q(sql`SELECT id FROM stock_inventory_lines WHERE inventory_id = ${inv.id} ORDER BY id`);
    for (const [i, l] of lines.entries()) if (i % 2 === 0) await this.u('stock_inventory_line', Number(l.id), { countedQty: String(100 + i * 7) }, werner);
    return `5 Lagerbewegungen, 1 Entwurf, Kabelstück mit 2 Abschnitten, Inventur mit ${lines.length} Zählpositionen`;
  }

  // ───────────── Zeiterfassung, Urlaub, Krankheit ─────────────
  private async attendance() {
    const e = this.ids.emp as Record<string, number>;
    // Feiertage auslassen: Eine Abwesenheit nur an einem Feiertag lehnt Kraken ab
    const holidays = new Set((await q(sql`SELECT h.day::text AS day FROM generate_series(-1, 1) o, kraken_holidays(${Number(day().slice(0, 4))}::int + o, 'NW') h`)).map((h) => String(h.day)));
    const open = (d: string) => !holidays.has(d);
    const days = pastWorkdays(40).filter(open).slice(-28);
    const field = ['Andreas Kowalski', 'Mehmet Yılmaz', 'Sven Richter', 'Ivan Petrov', 'Daniel Wolff', 'Emre Şahin', 'Lukas Fischer', 'Rafał Zieliński', 'Jonas Klein', 'Ahmet Öztürk', 'Tim Neumann', 'Werner Krause', 'Nina Hartmann'];
    const office = ['Martin Berger', 'Tobias Schulte', 'Katarzyna Nowak', 'Laura Becker', 'Petra Wagner', 'Hannah Vogel', 'Gisela Brandt'];
    // Teilzeit: eigene Zeiten und nur an ihren Arbeitstagen
    const partTime: Record<string, [string, string, number[]]> = {
      'Petra Wagner': ['08:00', '14:15', [1, 2, 3, 4, 5]],
      'Hannah Vogel': ['08:30', '15:10', [1, 2, 3]],
      'Gisela Brandt': ['17:00', '20:20', [1, 2, 3]],
      'Nina Hartmann': ['07:00', '15:30', [1, 2, 3, 4]],
    };
    const petra = this.who('petra');
    // Urlaubsantrag in knapp zwei Wochen über drei Werktage: ein fester Abstand träfe am 20.12. nur Neujahr und Wochenende
    const soon = futureWorkdays(10, 12).filter(open).slice(0, 3);
    // Abwesenheiten zuerst (an diesen Tagen kein Stempel)
    const leaves: [string, number, string, string, boolean][] = [
      ['Ivan Petrov', 1, days[5], days[9], true],
      ['Sven Richter', 2, days[20], days[21], true],
      ['Rafał Zieliński', 3, days[14], days[14], true],
      ['Tim Neumann', 6, days[2], days[2], true],
      ['Daniel Wolff', 5, days[24], days[24], true],
      ['Mehmet Yılmaz', 1, day(30), day(39), false],
      ['Jonas Klein', 1, soon[0], soon[2], false],
    ];
    const off = new Set<string>();
    for (const [name, typeId, from, to, approve] of leaves) {
      const lv = await this.c('leave', { employeeId: e[name], typeId, dateFrom: from, dateTo: to, note: typeId === 2 ? 'Krankmeldung telefonisch' : undefined }, petra);
      if (approve && (await one(sql`SELECT state FROM leaves WHERE id = ${lv.id}`)).state === 'requested') await this.a('leave', Number(lv.id), 'approve', {}, this.who('martin'));
      if (approve) for (const d of days) if (d >= from && d <= to) off.add(`${name}|${d}`);
    }
    // Krankmeldung mit AU erhalten (die andere bleibt offen)
    const sick = await one(sql`SELECT id FROM leaves WHERE employee_id = ${e['Sven Richter']} ORDER BY id DESC LIMIT 1`);
    void sick;
    // Stempel: Feld 06:45–15:30, Büro 07:30–16:30, kleine Abweichungen, Ausreißer für Hinweise
    let n = 0;
    const rnd = (i: number, j: number) => ((i * 7 + j * 13) % 11) - 5;
    for (const [i, d] of days.entries()) {
      for (const [j, name] of [...field, ...office].entries()) {
        if (off.has(`${name}|${d}`)) continue;
        const pt = partTime[name];
        if (pt && !pt[2].includes(isoDow(d))) continue;
        const isOffice = office.includes(name);
        let from = pt?.[0] ?? (isOffice ? '07:30' : '06:45');
        let to = pt?.[1] ?? (isOffice ? '16:15' : '15:30');
        const shift = rnd(i, j);
        const mm = (t: string, m: number) => { const [h, x] = t.split(':').map(Number); const v = h * 60 + x + m; return `${String(Math.floor(v / 60)).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}`; };
        from = mm(from, shift); to = mm(to, shift * 2);
        if (name === 'Lukas Fischer' && i % 6 === 0) to = '18:45'; // lange Tage → Überstunden, über 10 Std.
        if (name === 'Emre Şahin' && i === days.length - 3) from = '05:20'; // vor Arbeitsbeginn
        if (name === 'Ahmet Öztürk' && i === days.length - 3) continue; // keine Anwesenheit
        if (name === 'Jonas Klein' && i === days.length - 7) to = '22:30'; // Nachtarbeit → Ruhezeit am Folgetag unter 11 Std.
        if (name === 'Ivan Petrov' && i === days.length - 2) {
          // Mittagspause als Lücke
          await this.att(e[name], at(d, from), at(d, '11:30'), 'kiosk');
          await this.att(e[name], at(d, '12:15'), at(d, to), 'kiosk');
          n += 2;
          continue;
        }
        await this.att(e[name], at(d, from), at(d, to), isOffice ? 'app' : 'kiosk');
        n++;
      }
    }
    // vergessen abzumelden (automatisch beendet) und am Samstag gearbeitet
    const lastDay = days[days.length - 1];
    await db.execute(sql`DELETE FROM attendances WHERE employee_id = ${e['Daniel Wolff']} AND kraken_local_day(check_in) = ${lastDay}::date`);
    await db.execute(sql`INSERT INTO attendances (employee_id, check_in, source, device) VALUES (${e['Daniel Wolff']}, ${at(lastDay, '06:50')}::timestamptz, 'kiosk', 'Eingang')`);
    await db.execute(sql`SELECT attendance_auto_close()`);
    const sun = day(-(isoDow(day()) % 7 || 7));
    await this.att(e['Lukas Fischer'], at(sun, '07:00'), at(sun, '12:30'), 'app', 'Notdienst Rohrbruch');
    // heute: Feldteam angemeldet (offen), Büro auch
    if (isoDow(day()) <= 5) {
      for (const name of [...field.slice(0, 8), ...office.slice(0, 2)]) await db.execute(sql`INSERT INTO attendances (employee_id, check_in, source, device) VALUES (${e[name]}, ${at(day(), office.includes(name) ? '07:35' : '06:50')}::timestamptz, 'kiosk', 'Eingang') ON CONFLICT DO NOTHING`).catch(() => undefined);
    }
    // „keine Anwesenheit“ für vergangene Tage, Tage prüfen
    for (const d of days) await db.execute(sql`SELECT attendance_mark_missing(${d}::date)`);
    await db.execute(sql`UPDATE attendance_days SET reviewed = true WHERE day < ${days[10]}::date AND NOT ('missing' = ANY(flags))`);
    // Überstundenauszahlung beantragt, Kontokorrektur
    await this.c('overtime_payout', { employeeId: e['Lukas Fischer'], month: monthStart(0), hours: '4', note: 'Auszahlung mit der Novemberabrechnung' }, petra).catch(() => undefined);
    await this.c('leave_adjustment', { employeeId: e['Andreas Kowalski'], year: Number(day().slice(0, 4)), days: '2', reason: 'Schwerbehinderung (anteilig)' }, petra);
    return `${n} Anwesenheiten über ${days.length} Arbeitstage, ${leaves.length} Abwesenheiten (genehmigt, beantragt, krank), Hinweise: automatisch beendet, über 10 Std., vor Arbeitsbeginn, Ruhezeit, Sonntag, keine Anwesenheit`;
  }
  private async att(employeeId: number, from: string, to: string, source: string, note?: string) {
    return db.execute(sql`INSERT INTO attendances (employee_id, check_in, check_out, source, check_out_source, device, note)
      VALUES (${employeeId}, ${from}::timestamptz, ${to}::timestamptz, ${source}, ${source}, ${source === 'kiosk' ? 'Eingang' : null}, ${note ?? null})`).catch((e) => {
      throw new Error(`Anwesenheit ${employeeId} ${from}–${to}: ${(e as any).cause?.message ?? e}`);
    });
  }

  // ───────────── Spesen ─────────────
  private async expenses() {
    const e = this.ids.emp as Record<string, number>;
    const mehmet = this.who('mehmet');
    const andreas = this.who('andreas');
    const days = pastWorkdays(10);
    const project = await this.idOf('projects', `name LIKE 'Gas-Hausanschlüsse%'`);
    const meal = await this.c('expense', { employeeId: e['Mehmet Yılmaz'], kind: 'meal', day: days[2], trip: 'day', timeFrom: '06:00', timeTo: '17:30', projectId: project, description: 'Baustelle Lippetal' }, mehmet);
    const km = await this.c('expense', { employeeId: e['Mehmet Yılmaz'], kind: 'mileage', day: days[3], rateId: await this.idOf('expense_rates', `code = 'mileage_car'`), quantity: '84', fromPlace: 'Musterstadt', toPlace: 'Lippetal', projectId: project }, mehmet);
    const park = await this.c('expense', { employeeId: e['Mehmet Yılmaz'], kind: 'receipt', day: days[4], category: 'parking', merchant: 'Parkhaus Hbf Dortmund', receiptAmount: '12.50', paidBy: 'employee' }, mehmet);
    const pdf = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 120]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');
    await rs.addAttachment(this.model('expense'), mehmet, Number(park.id), { name: 'Parkbeleg.pdf', mimeType: 'application/pdf', data: pdf });
    for (const x of [meal, km, park]) await this.a('expense', Number(x.id), 'submit', {}, mehmet);
    await this.a('expense', Number(meal.id), 'approve', {}, andreas);
    await this.a('expense', Number(km.id), 'approve', {}, andreas);
    // Dienstreise mit Übernachtung und Vorschuss
    const trip = await this.c('expense_trip', { name: 'Schulung Schweißaufsicht Essen', employeeId: e['Andreas Kowalski'], destination: 'Essen', startDay: days[6], endDay: days[7] }, andreas);
    await this.c('expense', { employeeId: e['Andreas Kowalski'], kind: 'meal', day: days[6], trip: 'arrival', tripId: trip.id }, andreas);
    await this.c('expense', { employeeId: e['Andreas Kowalski'], kind: 'meal', day: days[7], trip: 'departure', tripId: trip.id, breakfast: true }, andreas);
    await this.c('expense', { employeeId: e['Andreas Kowalski'], kind: 'lodging_flat', day: days[6], tripId: trip.id }, andreas);
    const next = await this.c('expense_trip', { name: 'Montage Glasfaser Bocholt', employeeId: e['Andreas Kowalski'], destination: 'Bocholt', startDay: day(9), endDay: day(11), projectId: project }, andreas);
    await db.execute(sql`UPDATE expense_trips SET planned = true WHERE id = ${next.id}`);
    const adv = await this.c('expense_advance', { employeeId: e['Andreas Kowalski'], tripId: next.id, amount: '150', reason: 'Hotel und Verpflegung vor Ort' }, andreas);
    await this.a('expense_advance', Number(adv.id), 'approve', {}, this.who('tobias'));
    return 'Verpflegung, Fahrtkosten, Beleg mit PDF (eingereicht/genehmigt), Dienstreise mit Übernachtung und genehmigtem Vorschuss';
  }

  // ───────────── Fuhrpark ─────────────
  private async fleet() {
    const e = this.ids.emp as Record<string, number>;
    const werner = this.who('werner');
    const vans = (await q(sql`SELECT id, name FROM vehicles WHERE type = 'van' ORDER BY id`)).map((r) => Number(r.id));
    const leasing = await this.idOf('vehicle_contract_types', `name = 'Leasing'`);
    const insurance = await this.idOf('vehicle_contract_types', `name = 'Vollkasko'`);
    const drivers = [e['Andreas Kowalski'], e['Mehmet Yılmaz'], e['Sven Richter'], e['Jonas Klein'], e['Nina Hartmann']];
    let fuelings = 0;
    for (const [i, v] of vans.entries()) {
      await this.u('vehicle', v, { driverId: drivers[i % drivers.length], fuelType: 'diesel' });
      const card = await this.c('vehicle_card', { vehicleId: v, kind: 'fuel', provider: 'DKV', number: `7002 1234 56${String(10 + i)}`, validUntil: day(400 - i * 50) }, werner);
      let km = 48000 + i * 9000;
      for (let w = 8; w >= 0; w--) {
        km += 620 + ((i * 37 + w * 11) % 180);
        await this.c('vehicle_fueling', { vehicleId: v, day: day(-w * 7 - i), liters: String(62 + ((w + i) % 9)), amount: String(((62 + ((w + i) % 9)) * 1.69).toFixed(2)), km, fullTank: true, fuel: 'diesel', cardId: card.id, employeeId: drivers[i % drivers.length], station: w % 2 ? 'Aral Musterstadt' : 'Shell Musterstadt' }, werner);
        fuelings++;
      }
      await this.c('vehicle_service_plan', { name: 'Inspektion', vehicleId: v, maintenanceType: 'inspection', intervalKm: 30000, lastKm: km - 28500 + i * 500, intervalDays: 365, lastDay: day(-330 + i * 20) }, werner);
      await this.c('vehicle_contract', { name: `Leasing ${i + 1}`, vehicleId: v, typeId: leasing, cost: String(489 + i * 30), costPeriod: 'month', startDate: day(-700), endDate: day(60 + i * 200), kmPerYear: 30000, startKm: 20000, number: `LV-2024-${100 + i}` }, werner);
      await this.c('vehicle_contract', { name: `Vollkasko ${i + 1}`, vehicleId: v, typeId: insurance, cost: '1180', costPeriod: 'year', startDate: day(-330), endDate: day(35), number: `VK-${4400 + i}` }, werner);
    }
    // Kilometerstand mit Tippfehler (zur Bestätigung)
    await this.c('vehicle_odometer', { vehicleId: vans[0], day: day(-1), km: 990000, employeeId: drivers[0] }, this.who('andreas')).catch(() => undefined);
    return `${vans.length} Transporter mit Tankkarte, ${fuelings} Tankungen, Wartungsplänen, Leasing- und Versicherungsverträgen`;
  }

  // ───────────── Bank ─────────────
  private async bank() {
    const petra = this.who('petra');
    const open = await q(sql`SELECT i.number, i.amount_residual::float AS r, p.name FROM invoices i JOIN partners p ON p.id = i.partner_id
      WHERE i.state = 'posted' AND i.kind = 'invoice' AND coalesce(i.payment_method, 'transfer') = 'transfer' ORDER BY i.id`);
    const iban = String((await one(sql`SELECT replace(iban, ' ', '') AS i FROM companies WHERE id = ${this.companyId}`)).i);
    const d = day(-1);
    const entries: { amount: string; dir: string; name: string; text: string; iban: string }[] = [];
    if (open[0]) entries.push({ amount: open[0].r.toFixed(2), dir: 'CRDT', name: open[0].name, text: `${open[0].number} Hausanschluesse Los 3`, iban: 'DE75512108001245126199' });
    entries.push({ amount: '1250.00', dir: 'CRDT', name: 'Unbekannter Einzahler', text: 'Abschlag Bauvorhaben ohne Bezug', iban: 'DE02300209000106531065' });
    entries.push({ amount: '486.90', dir: 'DBIT', name: 'Aral AG', text: 'DKV Tankkarten Abrechnung', iban: 'DE12500105170648489890' });
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"><BkToCstmrStmt><GrpHdr><MsgId>DEMO-${d}</MsgId><CreDtTm>${d}T18:00:00</CreDtTm></GrpHdr>
<Stmt><Id>DEMO-${d}</Id><ElctrncSeqNb>1</ElctrncSeqNb><Acct><Id><IBAN>${iban}</IBAN></Id></Acct>
${entries.map((e, i) => `<Ntry><Amt Ccy="EUR">${e.amount}</Amt><CdtDbtInd>${e.dir}</CdtDbtInd><Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>${d}</Dt></BookgDt><ValDt><Dt>${d}</Dt></ValDt><AcctSvcrRef>DEMO-${d}-${i}</AcctSvcrRef>
<NtryDtls><TxDtls><Refs><EndToEndId>NOTPROVIDED</EndToEndId></Refs><RltdPties>${e.dir === 'CRDT' ? `<Dbtr><Pty><Nm>${e.name}</Nm></Pty></Dbtr><DbtrAcct><Id><IBAN>${e.iban}</IBAN></Id></DbtrAcct>` : `<Cdtr><Pty><Nm>${e.name}</Nm></Pty></Cdtr><CdtrAcct><Id><IBAN>${e.iban}</IBAN></Id></CdtrAcct>`}</RltdPties>
<RmtInf><Ustrd>${e.text}</Ustrd></RmtInf></TxDtls></NtryDtls></Ntry>`).join('\n')}
</Stmt></BkToCstmrStmt></Document>`;
    await db.transaction((tx) => importStatement(tx as any, petra, { name: `Kontoauszug-${d}.xml`, data: Buffer.from(xml) }));
    await db.transaction((tx) => autoMatch(tx as any, petra)).catch(() => undefined);
    return `Kontoauszug mit ${entries.length} Umsätzen (zugeordnete Zahlung, unbekannter Eingang, Lastschrift)`;
  }

  // ───────────── Tickets ─────────────
  private async tickets() {
    const laura = this.who('laura');
    const teams = Object.fromEntries((await q(sql`SELECT id, name, internal FROM ticket_teams`)).map((r) => [r.internal ? 'intern' : 'kunde', Number(r.id)]));
    const cats = (await q(sql`SELECT id FROM ticket_categories ORDER BY id`)).map((r) => Number(r.id));
    const stadtwerke = await this.partner('Stadtwerke Emscherstadt AG');
    const contract = await one(sql`SELECT id, partner_id FROM service_contracts ORDER BY id LIMIT 1`);
    const list: Row[] = [
      { name: 'Wasser tritt am Hausanschluss aus – Am Wasserturm 31', priority: '3', channel: 'phone', partnerId: stadtwerke, contactName: 'Leitwarte Stadtwerke', contactPhone: '0209 555 100', description: 'Leitwarte meldet nasse Stelle im Gehweg vor Nr. 31, seit heute Morgen.', categoryId: cats[0], teamId: teams.kunde },
      { name: 'Wechselrichter zeigt Fehler 0x2F', priority: '2', channel: 'email', partnerId: contract?.partner_id, serviceContractId: contract?.id, contactEmail: 'mr-0001@privat.example', description: 'Seit Sonntag kein Ertrag mehr laut App.', categoryId: cats[1], teamId: teams.kunde },
      { name: 'Rückfrage Rechnung RE-2026-00004', priority: '1', channel: 'email', partnerId: await this.partner('Glasfaser Westfalen GmbH'), contactEmail: 'kreditoren@glasfaser-westfalen.example', description: 'Bitte Aufmaß zur Rechnung nachreichen.', categoryId: cats[2], teamId: teams.kunde },
      { name: 'Tablet im Crafter 2 startet nicht', priority: '2', channel: 'portal', description: 'Seit gestern bleibt es beim Logo hängen.', requesterId: this.who('mehmet').id, teamId: teams.intern },
    ];
    const ids: number[] = [];
    for (const t of list) ids.push(Number((await this.c('ticket', t, laura)).id));
    await this.a('ticket', ids[0], 'on_site', { deadline: day(1), hours: '3', note: 'Leckortung und Reparatur' }, laura);
    await this.a('ticket', ids[1], 'reply', { to: 'mr-0001@privat.example', message: 'Guten Tag, wir melden uns morgen zur Terminabsprache. Bitte lassen Sie die Anlage eingeschaltet.' }, laura).catch(() => undefined);
    await this.a('ticket', ids[2], 'solve', {}, laura);
    return `${list.length} Tickets: Einsatz vor Ort, Antwort per E-Mail, gelöst, internes IT-Anliegen`;
  }

  // ───────────── QM ─────────────
  private async qm() {
    const kat = this.who('katarzyna');
    const martin = this.who('martin');
    const tobias = this.who('tobias');
    const types = Object.fromEntries((await q(sql`SELECT id, name FROM qm_doc_types`)).map((r) => [r.name, Number(r.id)]));
    const typeId = (part: string) => Number(Object.entries(types).find(([n]) => n.toLowerCase().includes(part))?.[1] ?? Object.values(types)[0]);
    const deps = (await q(sql`SELECT id FROM departments ORDER BY id`)).map((r) => Number(r.id));
    const chapter = Number((await one(sql`SELECT id FROM qm_chapters ORDER BY id LIMIT 1`)).id);
    const docs: [string, string, string, boolean][] = [
      ['Lenkung von Dokumenten', 'verfahren', '<h2>Zweck</h2><p>Regelt Erstellung, Prüfung, Freigabe und Verteilung aller QM-Dokumente.</p><h2>Ablauf</h2><ol><li>Entwurf durch Verantwortliche</li><li>Prüfung (Vier-Augen)</li><li>Freigabe durch Geschäftsführung</li></ol>', true],
      ['Arbeitsanweisung Elektroschweißen PE-Rohr', 'anweisung', '<h2>Geltungsbereich</h2><p>Alle Muffen- und Sattelschweißungen an PE 100/PE 100-RC.</p><h2>Schritte</h2><ol><li>Rohr schälen (0,2 mm)</li><li>Reinigen mit PE-Reiniger</li><li>Einstecktiefe markieren</li><li>Schweißen, Abkühlzeit einhalten</li></ol>', true],
      ['Betriebsanweisung Minibagger', 'betriebsanweisung', '<p>Nur unterwiesene Personen ab 18 Jahren. Vor Arbeitsbeginn Sichtprüfung.</p>', false],
    ];
    let valid = 0;
    for (const [title, type, content, approve] of docs) {
      const d = await this.c('qm_document', { title, typeId: typeId(type), purpose: title, departmentIds: deps.slice(0, 6), chapterIds: [chapter], readConfirm: true, reviewMonths: 24, ownerId: kat.id }, kat);
      let v = await one(sql`SELECT id FROM qm_doc_versions WHERE document_id = ${d.id} ORDER BY id DESC LIMIT 1`);
      if (!v) { await this.a('qm_document', Number(d.id), 'new_version', {}, kat); v = await one(sql`SELECT id FROM qm_doc_versions WHERE document_id = ${d.id} ORDER BY id DESC LIMIT 1`); }
      await this.u('qm_doc_version', Number(v.id), { contentKind: 'text', content, changeReason: 'Erstausgabe', reviewerId: tobias.id, approverId: martin.id, validFrom: day() }, kat);
      await this.a('qm_doc_version', Number(v.id), 'submit', {}, kat);
      if (approve) {
        await this.a('qm_doc_version', Number(v.id), 'approve', { comment: 'Geprüft, passt.' }, tobias);
        await this.a('qm_doc_version', Number(v.id), 'approve', { comment: 'Freigegeben.' }, martin).catch((e) => { throw new Error(`Freigabe „${title}“: ${(e as any).response?.message ?? e.message}`); });
        valid++;
      }
    }
    // Prozesslandkarte
    const procs: [string, string, number][] = [['Unternehmen führen', 'management', 10], ['Angebot und Auftrag', 'core', 20], ['Bauausführung Hausanschluss', 'core', 30], ['Abrechnung', 'core', 40], ['Einkauf und Lager', 'support', 50], ['Personal und Schulung', 'support', 60]];
    const procIds: number[] = [];
    for (const [name, kind, sequence] of procs) procIds.push(Number((await this.c('qm_process', { name, kind, sequence, ownerId: tobias.id, purpose: `${name} – Ziele, Ablauf, Kennzahlen`, kpis: kind === 'core' ? 'Durchlaufzeit, Reklamationsquote' : undefined }, kat)).id));
    // Gefährdungsbeurteilung mit Maßnahmen nach STOP
    const gb = await this.c('qm_assessment', { kind: 'hazard', title: 'Arbeiten im Rohrgraben', processId: procIds[2], responsibleId: this.who('andreas').id, participants: 'Bauleitung, SiFa, Polier', assessedOn: day(-20), reviewMonths: 12, departmentId: deps[3] }, kat);
    const hz: [string, string, string, string, [string, string][]][] = [
      ['mechanical', 'Verschüttung bei Grabentiefe über 1,25 m', '3', '5', [['T', 'Verbau oder Böschung nach DIN 4124'], ['O', 'Freigabe des Grabens durch Polier vor Betreten']]],
      ['substances', 'Gasaustritt bei Anbohrung unter Druck', '2', '5', [['T', 'Gaswarngerät mitführen und einschalten'], ['P', 'Atemschutz bereithalten']]],
      ['physical', 'Lärm beim Verdichten', '4', '2', [['P', 'Gehörschutz tragen']]],
    ];
    let measures = 0;
    for (const [factor, description, p, sev, ms] of hz) {
      const h = await this.c('qm_hazard', { assessmentId: gb.id, factor, description, probability: p, severity: sev, residualProbability: '1', residualSeverity: sev }, kat);
      for (const [stop, text] of ms) {
        const m = await this.c('qm_measure', { hazardId: h.id, stop, description: text, responsibleId: this.who('andreas').id, dueOn: day(measures % 2 ? 14 : -3) }, kat);
        if (measures === 0) { await this.a('qm_measure', Number(m.id), 'done', {}, this.who('andreas')); await this.a('qm_measure', Number(m.id), 'effective', { checkNote: 'Vor Ort geprüft' }, kat); }
        measures++;
      }
    }
    await this.a('qm_assessment', Number(gb.id), 'activate', {}, kat);
    const risk = await this.c('qm_assessment', { kind: 'risk', title: 'Risiken und Chancen 2026', processId: procIds[0], responsibleId: martin.id, reviewMonths: 12 }, kat);
    await this.c('qm_hazard', { assessmentId: risk.id, factor: 'risk_people', description: 'Fachkräftemangel Rohrleitungsbau', probability: '4', severity: '4', residualProbability: '3', residualSeverity: '4' }, kat);
    await this.c('qm_hazard', { assessmentId: risk.id, factor: 'risk_customer', description: 'Neue Rahmenverträge Glasfaser', opportunity: true, probability: '3', severity: '4' }, kat);
    return `${docs.length} QM-Dokumente (${valid} freigegeben mit Vier-Augen, 1 in Prüfung), ${procs.length} Prozesse, Gefährdungsbeurteilung mit ${measures} Maßnahmen, Risikobewertung`;
  }

  // ───────────── Schulungen ─────────────
  private async lms() {
    const kat = this.who('katarzyna');
    const deps = Object.fromEntries((await q(sql`SELECT id, name FROM departments`)).map((r) => [r.name, Number(r.id)]));
    const course = await this.c('lms_course', { title: 'Unterweisung Gasanschluss sicher herstellen', kind: 'online', topic: 'Arbeitsschutz', passPercent: 80, durationMinutes: 20, validityMonths: 12, ownerId: kat.id }, kat);
    await this.c('lms_lesson', { courseId: course.id, sequence: 10, title: 'Gefahren beim Anbohren', kind: 'text', content: '<p>Beim Anbohren unter Druck kann Gas austreten. Gaswarngerät, Atemschutz und Feuerlöscher gehören an jede Baustelle.</p>' }, kat);
    const quiz = await this.c('lms_lesson', { courseId: course.id, sequence: 20, title: 'Kurztest', kind: 'quiz' }, kat);
    await this.c('lms_question', { lessonId: quiz.id, sequence: 10, question: 'Was muss vor dem Anbohren eingeschaltet sein?', answersText: '*Gaswarngerät\nRadio\nWarnblinkanlage', explanation: 'Das Gaswarngerät warnt vor explosionsfähiger Atmosphäre.' }, kat);
    await this.c('lms_question', { lessonId: quiz.id, sequence: 20, question: 'Was gehört an jede Gas-Baustelle?', answersText: '*Feuerlöscher\n*Atemschutz\nKaffeemaschine' }, kat);
    const ha = deps['Hausanschlüsse Gas/Wasser'];
    await this.c('lms_requirement', { courseId: course.id, appliesTo: 'departments', departmentIds: [ha, deps['Tiefbau']].filter(Boolean), intervalMonths: 12, firstDueDays: 30, remindDays: 14 }, kat);
    // Mehmet macht den Kurs online und besteht
    const mehmet = this.who('mehmet');
    const lessons = await q(sql`SELECT id FROM lms_lessons WHERE course_id = ${course.id} ORDER BY sequence`);
    const qs = await q(sql`SELECT id, answers_text FROM lms_questions WHERE lesson_id = ${quiz.id} ORDER BY sequence`);
    await db.transaction(async (tx) => {
      const att: any = await startAttempt(tx as any, mehmet, Number(course.id));
      const attemptId = Number(att.id ?? att.attemptId ?? att.attempt?.id);
      for (const l of lessons) if (Number(l.id) !== Number(quiz.id)) await lessonDone(tx as any, mehmet, attemptId, Number(l.id));
      // Antworten sind je Durchgang gemischt: die richtigen über den Text in der angezeigten Reihenfolge finden
      const shown = new Map<number, string[]>((att.lessons ?? []).flatMap((l: any) => l.questions.map((x: any) => [Number(x.id), x.answers as string[]])));
      const answers: Record<string, number[]> = {};
      for (const qq of qs) {
        const right = String(qq.answers_text).split('\n').filter((a) => a.startsWith('*')).map((a) => a.replace(/^\*\s*/, '').trim());
        answers[String(qq.id)] = right.map((t) => (shown.get(Number(qq.id)) ?? []).indexOf(t));
      }
      // Mindestdauer des Kurses: der Demo-Durchgang begann vor einer Stunde
      await tx.execute(sql`UPDATE lms_attempts SET started_at = now() - interval '1 hour' WHERE id = ${attemptId}`);
      await finishAttempt(tx as any, mehmet, attemptId, answers);
    });
    // Präsenzunterweisung mit Teilnehmern, abgeschlossen; nächste geplant
    const presence = await this.c('lms_course', { title: 'Jahresunterweisung Baustelle (UVV)', kind: 'presence', topic: 'Arbeitsschutz', durationMinutes: 90, validityMonths: 12, ownerId: kat.id }, kat);
    await this.c('lms_requirement', { courseId: presence.id, appliesTo: 'all', intervalMonths: 12, firstDueDays: 60 }, kat);
    const past = await this.c('lms_session', { courseId: presence.id, startsAt: at(day(-14), '07:00'), endsAt: at(day(-14), '08:30'), location: 'Besprechungsraum Musterstadt', trainer: 'Tobias Schulte', content: '<p>Verkehrssicherung, Graben, PSA, Erste Hilfe</p>' }, kat);
    const e = this.ids.emp as Record<string, number>;
    for (const n of ['Andreas Kowalski', 'Mehmet Yılmaz', 'Sven Richter', 'Ivan Petrov', 'Emre Şahin', 'Lukas Fischer']) {
      const p = await this.c('lms_session_participant', { sessionId: past.id, employeeId: e[n] }, kat);
      // anwesend (einer fehlte)
      if (n !== 'Ivan Petrov') await db.execute(sql`UPDATE lms_session_participants SET attended = true, signed_at = ${at(day(-14), '08:30')}::timestamptz WHERE id = ${p.id}`);
    }
    await db.transaction((tx) => closeSession(tx as any, kat, Number(past.id), false));
    const next = await this.c('lms_session', { courseId: presence.id, startsAt: at(day(9), '07:00'), endsAt: at(day(9), '08:30'), location: 'Besprechungsraum Musterstadt', trainer: 'Tobias Schulte' }, kat);
    await db.transaction((tx) => addDueParticipants(tx as any, kat, Number(next.id))).catch(() => undefined);
    // externer Nachweis
    const ext = await this.c('lms_course', { title: 'Schweißerprüfung PE (DVGW GW 330)', kind: 'external', topic: 'Qualifikation', validityMonths: 24, ownerId: kat.id }, kat);
    void ext;
    return 'Online-Kurs mit Test (bestanden), Präsenzunterweisung abgeschlossen + nächster Termin, Schulungspflichten je Abteilung, externer Nachweis';
  }

  // ───────────── Leistungen ─────────────
  private async performance() {
    const tobias = this.who('tobias');
    const kat = this.who('katarzyna');
    const e = this.ids.emp as Record<string, number>;
    const ftth = await this.idOf('projects', `name LIKE 'FTTH%'`);
    const unit = await this.c('work_unit_type', { name: 'Hausanschluss Glasfaser eingeblasen', unitLabel: 'Stück', bonusRate: '6.50' }, kat);
    const meter = await this.c('work_unit_type', { name: 'Tiefbau Glasfaser', unitLabel: 'Meter', bonusRate: '0.40' }, kat);
    await this.c('work_quota', { projectId: ftth, unitTypeId: unit.id, quantity: 420, dateFrom: monthStart(-1), dateTo: day(60) }, kat);
    await this.c('work_quota', { projectId: ftth, unitTypeId: meter.id, quantity: 12000, dateFrom: monthStart(-1), dateTo: day(60) }, kat);
    const team: [string, number, number][] = [['Jonas Klein', 6, 0], ['Nina Hartmann', 5, 0], ['Ahmet Öztürk', 0, 110]];
    for (const [n, perDay, m] of team) {
      if (perDay) await this.c('work_target', { employeeId: e[n], projectId: ftth, unitTypeId: unit.id, perDay, validFrom: monthStart(-1) }, kat);
      if (m) await this.c('work_target', { employeeId: e[n], projectId: ftth, unitTypeId: meter.id, perDay: m, validFrom: monthStart(-1) }, kat);
    }
    let outputs = 0;
    const days = pastWorkdays(12);
    for (const [i, d] of days.entries()) {
      for (const [n, perDay, m] of team) {
        if (!(await one(sql`SELECT 1 FROM attendances WHERE employee_id = ${e[n]} AND kraken_local_day(check_in) = ${d}::date`))) continue;
        const qty = perDay ? perDay + ((i + n.length) % 4) - 1 : m + ((i * 17) % 40) - 10;
        const o = await this.c('work_output', { employeeId: e[n], projectId: ftth, unitTypeId: perDay ? unit.id : meter.id, day: d, quantity: qty, note: i === 3 ? 'Bohrung stockt wegen Fels' : undefined }, kat);
        if (i < days.length - 3) await this.a('work_output', Number(o.id), 'approve', {}, tobias);
        outputs++;
      }
    }
    // Aufträge im Projekt (Adressliste), teils zugeteilt
    const streets = ['Lippestraße', 'Hullerner Straße', 'Sythener Straße', 'Am Kanal'];
    let orders = 0;
    for (const [i, st] of streets.entries()) for (let nr = 1; nr <= 4; nr++) {
      await this.c('work_order', { projectId: ftth, unitTypeId: unit.id, reference: `HS-${i + 1}${nr}`, street: `${st} ${nr * 3}`, zip: '45721', city: 'Haltern am See', units: 1 + (nr % 3), employeeId: nr % 2 ? e['Jonas Klein'] : null, plannedDay: nr % 2 ? day(nr) : null }, kat);
      orders++;
    }
    return `2 Leistungsarten mit Kontingent, Tagesvorgaben, ${outputs} Tagesleistungen (größtenteils freigegeben), ${orders} Aufträge im Projekt`;
  }

  // ───────────── Außendienst ─────────────
  private async field() {
    const andreas = this.who('andreas');
    const e = this.ids.emp as Record<string, number>;
    const tasks = (await q(sql`SELECT t.id FROM tasks t JOIN projects p ON p.id = t.project_id WHERE p.name LIKE 'HA Gas%' ORDER BY t.id LIMIT 3`)).map((r) => Number(r.id));
    // Bautagesberichte (einer unterschrieben)
    for (const [i, t] of tasks.entries()) {
      const r = await this.c('work_report', { taskId: t, date: day(-1 - i), crewIds: [e['Andreas Kowalski'], e['Mehmet Yılmaz'], e['Ivan Petrov']], workStart: '06:45', workEnd: '15:30', breakMinutes: 45, weather: i % 2 ? 'rain' : 'cloudy', temperature: 6 + i, activities: 'Kopfloch hergestellt, Anbohrung, Hauseinführung gesetzt, Druckprobe', obstacles: i === 1 ? 'Fremdleitung (Telekom) nicht im Plan – 1 Std. Wartezeit' : undefined }, andreas);
      await this.c('work_report_line', { reportId: r.id, productId: await this.product('PE32G'), quantity: String(8 + i * 3) }, andreas);
      await this.c('work_report_line', { reportId: r.id, productId: await this.product('ABA6332'), quantity: '1' }, andreas);
      await this.c('work_report_line', { reportId: r.id, productId: await this.product('KOPFL'), quantity: '1' }, andreas);
      if (i === 0) await this.a('work_report', Number(r.id), 'sign', { signedBy: 'Herr Schneider (Eigentümer)', signature: SIG }, andreas);
    }
    // Formulare: Last-Minute-Risikoanalyse (abgeschlossen) und PSA-Prüfung (Entwurf)
    const lmra = await this.idOf('form_templates', `code = 'lmra'`);
    const psa = await this.idOf('form_templates', `code = 'psa-pruefung'`);
    const f1 = await this.c('form_entry', { templateId: lmra, taskId: tasks[0], date: day(-1), employeeId: e['Andreas Kowalski'], data: { f1: 'Ja', f2: 'Ja', f3: 'Ja', f4: 'Ja', f5: 'Ja', f6: 'Ja', f7: 'Ja', f8: 'Ja', ergebnis: 'Arbeit kann beginnen', unterschrift: SIG } }, andreas);
    await this.a('form_entry', Number(f1.id), 'complete', {}, andreas);
    await this.c('form_entry', { templateId: psa, taskId: tasks[1], date: day(), employeeId: e['Mehmet Yılmaz'], data: { arbeitenUnterSpannung: 'Nein', helm: true, schuhe: true } }, andreas);
    // Projektvorlage anwenden (Wallbox-Projekt aus dem gewonnenen Lead)
    const tpl = await one(sql`SELECT id FROM project_templates WHERE name LIKE 'Ladestation%' LIMIT 1`);
    const wallbox = await one(sql`SELECT id FROM projects WHERE name LIKE '%Yıldız%' ORDER BY id DESC LIMIT 1`);
    if (tpl && wallbox) await this.a('project', Number(wallbox.id), 'apply_template', { templateId: Number(tpl.id) }, this.who('tobias'));
    // Geräte beim Kunden (PV-Anlage aus dem Wartungsvertrag)
    const kinds = Object.fromEntries((await q(sql`SELECT id, name FROM device_kinds`)).map((r) => [r.name, Number(r.id)]));
    const customer = await one(sql`SELECT partner_id FROM service_contracts ORDER BY id LIMIT 1`);
    const mod = await this.c('product', { name: 'PV-Modul 420 Wp Glas-Glas', type: 'storable', uomId: 1, salePrice: '189', costPrice: '112', taxRate: '0', deviceKindId: kinds['PV-Modul'], warrantyMonths: 300, powerKw: '0.42' });
    const wr = await this.c('product', { name: 'Hybrid-Wechselrichter 10 kW', type: 'storable', uomId: 1, salePrice: '2390', costPrice: '1540', taxRate: '0', deviceKindId: kinds['Wechselrichter'], warrantyMonths: 120, powerKw: '10' });
    let devices = 0;
    for (let i = 1; i <= 4; i++) { await this.c('device', { productId: mod.id, serialNumber: `JA42-2025-${7700 + i}`, partnerId: customer?.partner_id, installedOn: day(-300) }); devices++; }
    await this.c('device', { productId: wr.id, serialNumber: 'HWR10-88123', partnerId: customer?.partner_id, installedOn: day(-300) });
    devices++;
    return `${tasks.length} Bautagesberichte (1 unterschrieben), 2 Formulare, Projektvorlage angewendet, ${devices} Geräte beim Kunden`;
  }

  // ───────────── Lohn ─────────────
  private async payroll() {
    const petra = this.who('petra');
    const payout = await one(sql`SELECT id FROM overtime_payouts WHERE state = 'requested' ORDER BY id LIMIT 1`);
    if (payout) await this.a('overtime_payout', Number(payout.id), 'approve', {}, petra);
    // Tagesleistungen des Vormonats freigeben, dann LODAS-Datei für den Vormonat
    const prev = monthStart(-1);
    await this.la('work_output', 'approve_month', { month: prev }, this.who('tobias')).catch(() => undefined);
    const r = await this.la('payroll_export', 'lodas', { month: prev }, petra);
    return `Überstundenauszahlung genehmigt, LODAS-Datei ${prev.slice(5, 7)}/${prev.slice(0, 4)} erstellt (${r.message})`;
  }
}
