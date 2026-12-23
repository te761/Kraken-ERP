import { and, eq } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { API_KEY_PREFIX, endSessions, hashApiKey } from '../auth/auth';
import { clearTwoFactor } from '../auth/two-factor';
import { apiKeys, calendarFeeds, companies, roles, sequences, userCompanies, userRoles, users } from '../db/schema';
import { UserError } from '../core/errors';
import { defineModel, Options } from '../core/model';
import { permissionOptions } from '../core/registry';
import { normalizeIban } from './iban';

/** Bundesländer für die Feiertage (ISO 3166-2 ohne „DE-“) */
export const HOLIDAY_STATES: Options = [
  ['BW', 'Baden-Württemberg'], ['BY', 'Bayern'], ['BE', 'Berlin'], ['BB', 'Brandenburg'], ['HB', 'Bremen'], ['HH', 'Hamburg'],
  ['HE', 'Hessen'], ['MV', 'Mecklenburg-Vorpommern'], ['NI', 'Niedersachsen'], ['NW', 'Nordrhein-Westfalen'], ['RP', 'Rheinland-Pfalz'],
  ['SL', 'Saarland'], ['SN', 'Sachsen'], ['ST', 'Sachsen-Anhalt'], ['SH', 'Schleswig-Holstein'], ['TH', 'Thüringen'],
];

export const COUNTRIES: Options = [
  ['DE', 'Deutschland'],
  ['AT', 'Österreich'],
  ['CH', 'Schweiz'],
  ['NL', 'Niederlande'],
  ['BE', 'Belgien'],
  ['LU', 'Luxemburg'],
  ['FR', 'Frankreich'],
  ['DK', 'Dänemark'],
  ['PL', 'Polen'],
  ['CZ', 'Tschechien'],
  ['IT', 'Italien'],
  ['ES', 'Spanien'],
  ['GB', 'Vereinigtes Königreich'],
  ['US', 'Vereinigte Staaten'],
];

export const companyModel = defineModel({
  name: 'company',
  label: 'Unternehmen',
  labelPlural: 'Unternehmen',
  app: 'Einstellungen',
  icon: 'building',
  table: companies,
  displayField: 'name',
  companyField: 'id',
  groups: [
    { key: 'main', label: 'Allgemein' },
    { key: 'address', label: 'Adresse' },
    { key: 'tax', label: 'Steuer & Kontakt' },
    { key: 'legal', label: 'Briefbogen: Register & Bank' },
    { key: 'privacy', label: 'Datenschutz' },
  ],
  fields: {
    name: { label: 'Name', type: 'char', required: true, list: true, search: true, group: 'main' },
    street: { label: 'Straße', type: 'char', group: 'address' },
    zip: { label: 'PLZ', type: 'char', maxLength: 20, group: 'address' },
    city: { label: 'Ort', type: 'char', list: true, group: 'address' },
    countryCode: { label: 'Land', type: 'selection', options: COUNTRIES, required: true, group: 'address' },
    vatId: { label: 'USt-IdNr.', type: 'char', maxLength: 30, list: true, group: 'tax' },
    taxNumber: { label: 'Steuernummer', type: 'char', maxLength: 30, group: 'tax' },
    email: { label: 'E-Mail', type: 'email', group: 'tax' },
    phone: { label: 'Telefon', type: 'phone', group: 'tax' },
    website: { label: 'Website', type: 'url', group: 'tax' },
    currency: { label: 'Währung', type: 'selection', options: [['EUR', 'Euro']], required: true, group: 'main' },
    registerCourt: { label: 'Registergericht', type: 'char', maxLength: 100, group: 'legal', help: 'z. B. Amtsgericht Essen' },
    registerNumber: { label: 'Registernummer', type: 'char', maxLength: 30, group: 'legal', help: 'z. B. HRB 12345' },
    managingDirectors: { label: 'Geschäftsführung', type: 'char', maxLength: 300, group: 'legal' },
    iban: { label: 'IBAN', type: 'char', maxLength: 34, group: 'legal' },
    creditorId: { label: 'Gläubiger-ID (SEPA-Lastschrift)', type: 'char', maxLength: 35, group: 'legal', help: 'Gläubiger-Identifikationsnummer der Bundesbank, z. B. DE98ZZZ09999999999 – nötig für Einzugsläufe' },
    bic: { label: 'BIC', type: 'char', maxLength: 11, group: 'legal' },
    bankName: { label: 'Bank', type: 'char', group: 'legal' },
    invoiceNote: { label: 'Hinweis auf Rechnungen', type: 'text', group: 'legal', help: 'z. B. Factoring-Abtretung; erscheint unter jeder Rechnung' },
    invoiceMailText: {
      label: 'E-Mail-Text für Rechnungen',
      type: 'text',
      group: 'legal',
      help: 'Leer = Standardtext. Platzhalter: {art} {nummer} {kunde} {betrag} {faellig} {datum} {unternehmen}',
    },
    dunningMailText: {
      label: 'E-Mail-Text für Mahnungen',
      type: 'text',
      group: 'legal',
      help: 'Leer = Standardtext. Zusätzlich {stufe} und {offen}',
    },
    datevConsultantNumber: { label: 'DATEV Beraternummer', type: 'char', maxLength: 10, group: 'legal' },
    datevClientNumber: { label: 'DATEV Mandantennummer', type: 'char', maxLength: 10, group: 'legal' },
    lodasHoursWageType: {
      label: 'LODAS: Lohnart Arbeitsstunden',
      type: 'char',
      maxLength: 4,
      group: 'legal',
      help: 'Eigene Lohnart im LODAS-Mandanten für die Stunden der Stundenlöhner (beim Steuerbüro erfragen)',
    },
    lodasBonusWageType: { label: 'LODAS: Lohnart Leistungsbonus', type: 'char', maxLength: 10, group: 'legal', help: 'Lohnart im LODAS-Mandanten für den Bonus aus Leistungsvorgaben (wird als Betrag übergeben)' },
    lodasOvertimeWageType: { label: 'LODAS: Lohnart ausgezahlte Überstunden', type: 'char', maxLength: 10, group: 'legal', help: 'Eigene Lohnart im LODAS-Mandanten für Überstunden, die mit der Abrechnung ausgezahlt werden' },
    lodasCostCenters: { label: 'LODAS: Stunden und Spesen je Kostenstelle', type: 'bool', group: 'legal', help: 'Stundenlöhner-Stunden werden nach den Einsätzen der Einsatzplanung auf die Kostenstellen der Projekte verteilt, Spesen nach dem Projekt des Eintrags (nur bei Monatssumme)' },
    lodasDefaultCostCenter: { label: 'LODAS: Kostenstelle ohne Projekt', type: 'char', maxLength: 20, group: 'legal', help: 'Für Stunden ohne Einsatz oder auf Projekten ohne Kostenstelle' },
    lodasHoursMode: {
      label: 'LODAS: Stunden übergeben als',
      type: 'selection',
      options: [
        ['sum', 'Monatssumme je Mitarbeiter'],
        ['daily', 'Je Tag (Kalendarium, z. B. Baulohn)'],
      ],
      group: 'legal',
    },
    datevBankAccount: { label: 'DATEV-Bankkonto', type: 'char', maxLength: 9, group: 'legal', help: 'Sachkonto der Bank im Zahlungs-Buchungsstapel; leer = 1200 (SKR 03) bzw. 1800 (SKR 04)' },
    datevConstructionTaxAccount: {
      label: 'DATEV-Konto Bauabzugsteuer',
      type: 'char',
      maxLength: 9,
      group: 'legal',
      help: 'Sachkonto für die bei Bauleistungen einbehaltene Bauabzugsteuer (Verbindlichkeit gegenüber dem Finanzamt) – bitte mit dem Steuerbüro abstimmen; leer = nicht übergeben, Hinweis im Export',
    },
    constructionTaxLimit: {
      label: 'Freigrenze Bauabzugsteuer (je Lieferant und Jahr)',
      type: 'money',
      group: 'legal',
      help: '§ 48 Abs. 2 EStG: 5.000 €; 15.000 €, wenn wir ausschließlich steuerfreie Vermietungsumsätze ausführen',
    },
    fiscalYearStart: {
      label: 'Wirtschaftsjahr beginnt im Monat',
      type: 'int',
      group: 'legal',
      help: '1 = Januar (Kalenderjahr); bei abweichendem Wirtschaftsjahr z. B. 7 für Juli. DATEV-Exporte gehen nie über zwei Wirtschaftsjahre.',
    },
    datevInvoicesUntil: { label: 'Ausgangsrechnungen an DATEV übergeben bis', type: 'date', readonly: true, group: 'legal', help: 'Wer danach eine Rechnung mit früherem Datum bucht, bekommt einen Hinweis' },
    datevChart: {
      label: 'Kontenrahmen',
      type: 'selection',
      required: true,
      group: 'legal',
      options: [
        ['03', 'SKR 03'],
        ['04', 'SKR 04'],
      ],
    },
    numberPrefix: {
      label: 'Kürzel in Rechnungsnummern',
      type: 'char',
      maxLength: 10,
      group: 'legal',
      help: 'Nur bei weiteren Unternehmen nötig, z. B. „NB“ → RE-NB-2026-00001. Jedes Unternehmen hat eigene lückenlose Kreise.',
    },
    purchaseApprovalThreshold: {
      label: 'Freigabe im Einkauf ab (netto)',
      type: 'money',
      group: 'legal',
      help: 'Materialanforderungen und Bestellungen ab diesem Betrag brauchen eine Freigabe (Vier-Augen-Prinzip)',
    },
    invoiceInbox: {
      label: 'Rechnungseingang (E-Mail)',
      type: 'email',
      maxLength: 200,
      group: 'legal',
      help: 'z. B. eingangsrechnungen@firma.de – der Mailserver leitet diese Adresse per SMTP an Kraken weiter; Anhänge werden Eingangsrechnungen',
    },
    supportInbox: {
      label: 'Kundendienst (E-Mail)',
      type: 'email',
      maxLength: 200,
      group: 'legal',
      help: 'z. B. service@firma.de – der Mailserver leitet diese Adresse per SMTP an Kraken weiter; jede Mail wird ein Ticket, Antworten mit [TK-…] im Betreff landen am Ticket',
    },
    holidayState: {
      label: 'Bundesland (Feiertage)',
      type: 'selection',
      group: 'legal',
      options: HOLIDAY_STATES,
    },
    attendanceEarlyHour: { label: 'Anmeldung vor … Uhr markieren', type: 'int', group: 'legal', help: 'Zeit zählt wie gestempelt, der Tag wird nur zur Prüfung markiert' },
    attendanceAutoCloseHours: { label: 'Nicht abgemeldet: beenden nach … Std.', type: 'int', group: 'legal' },
    attendanceOffline: {
      label: 'Stempeln am Handy auch ohne Netz',
      type: 'bool',
      group: 'legal',
      help: 'Das Handy merkt sich die Uhrzeit und sendet sie nach, sobald wieder Netz da ist. Sie kommt von der Uhr des Handys und lässt sich verstellen – der Tag wird deshalb immer zur Prüfung markiert und geht erst danach in den Lohnexport.',
    },
    vacationDays: { label: 'Urlaubstage im Jahr (5-Tage-Woche)', type: 'decimal', group: 'legal', help: 'Teilzeit mit weniger Arbeitstagen anteilig; am Mitarbeiter änderbar' },
    vacationCarryUntil: { label: 'Resturlaub verfällt nach (MM-TT)', type: 'char', maxLength: 5, group: 'legal', help: 'Standard 03-31 (BUrlG § 7). Verfall setzt einen rechtzeitigen Hinweis an die Mitarbeiter voraus.' },
    vacationExitRule: {
      label: 'Urlaub im Austrittsjahr',
      type: 'selection',
      options: [
        ['statutory', 'Wartezeit im Jahr erfüllt (Eintritt bis 1.7., Austritt nach 30.6.): mindestens voller gesetzlicher Urlaub (BUrlG § 5)'],
        ['prorata', 'Immer 1/12 je vollem Monat'],
      ],
      group: 'legal',
      help: 'Gesetzlich: Wer nach dem 30.6. ausscheidet und länger als 6 Monate beschäftigt war, hat mindestens den vollen gesetzlichen Jahresurlaub (4 Wochen); vertraglicher Mehrurlaub wird gezwölftelt. Abweichungen nur für den Mehrurlaub – mit Personal/Steuerbüro abstimmen.',
    },
    rebillMarkup: {
      label: 'Zuschlag beim Weiterberechnen (%)',
      type: 'decimal',
      group: 'legal',
      help: 'Vorgabe für Fremdkosten aus Eingangsrechnungen, die an Kunden weiterberechnet werden; je Position änderbar',
    },
    licenseCheckMonths: {
      label: 'Führerscheinkontrolle alle … Monate',
      type: 'int',
      group: 'legal',
      help: 'Fuhrpark: Halter müssen die Fahrerlaubnis ihrer Fahrer regelmäßig prüfen (§ 21 StVG); üblich sind 6 Monate. Am Führerschein änderbar.',
    },
    defaultHourlyCost: {
      restricted: { perm: 'project.costing' },
      label: 'Kostensatz je Stunde (Vorgabe)',
      type: 'money',
      group: 'legal',
      help: 'Nachkalkulation: Lohnkosten je Arbeitsstunde für Mitarbeiter ohne eigenen Kostensatz (am Mitarbeiter unter „Beschäftigung“)',
    },
    privacyContact: {
      label: 'Ansprechpartner Datenschutz',
      type: 'text',
      group: 'privacy',
      help: 'Name und Kontakt des Datenschutzbeauftragten bzw. der zuständigen Stelle – steht in jeder Datenauskunft',
    },
    privacyNotice: {
      label: 'Hinweise in der Datenauskunft',
      type: 'text',
      group: 'privacy',
      help: 'z. B. Zwecke, Empfänger, Herkunft der Daten und Rechte der Person (Art. 15 DSGVO) – erscheint am Anfang jeder Auskunft',
    },
    retentionVouchersYears: {
      label: 'Aufbewahrung Buchungsbelege (Jahre)',
      type: 'int',
      group: 'privacy',
      help: 'Rechnungen, Eingangsrechnungen, Zahlungen, Spesen: 8 Jahre seit 1.1.2025 (§ 147 Abs. 3 AO, § 257 Abs. 4 HGB), gerechnet ab Ende des Kalenderjahres. Nur ändern, wenn das Steuerbüro es sagt.',
    },
    retentionLettersYears: {
      label: 'Aufbewahrung Handels- und Geschäftsbriefe (Jahre)',
      type: 'int',
      group: 'privacy',
      help: 'Angebote, Aufträge, Bestellungen, Verträge: 6 Jahre (§ 257 Abs. 4 HGB, § 147 Abs. 3 AO)',
    },
    retentionStaffYears: {
      label: 'Aufbewahrung Personalunterlagen nach Austritt (Jahre)',
      type: 'int',
      group: 'privacy',
      help: 'Lohnkonto bis Ende des 6. Kalenderjahres nach der letzten Eintragung (§ 41 EStG); mögliche Ansprüche verjähren in 3 Jahren',
    },
    retentionRequestsYears: {
      label: 'Aufbewahrung Anfragen ohne Auftrag (Jahre)',
      type: 'int',
      group: 'privacy',
      help: 'Leads, Tickets und Kontakte ohne Geschäft: so lange nach der letzten Änderung, dann zum Anonymisieren vorgeschlagen (Verjährung 3 Jahre, § 195 BGB)',
    },
    calendarFeeds: {
      label: 'Kalender-Abos erlauben',
      type: 'bool',
      group: 'privacy',
      help: 'Benutzer können eigene Termine und Kalender als Abo (ICS) in Outlook, Google oder dem Handy einbinden. Die Termine liegen dann auch beim Anbieter des Kalenders. Aus: alle Abos von Benutzern mit diesem Hauptunternehmen liefern nichts mehr.',
    },
  },
  hooks: {
    beforeCreate: normalizeIban,
    beforeWrite: (data) => normalizeIban(data),
    // Wer ein Unternehmen anlegt, darf es auch sehen.
    async afterCreate(record, { tx, user }) {
      await tx.insert(userCompanies).values({ userId: user.id, companyId: record.id as number }).onConflictDoNothing();
      user.companyIds.push(record.id as number); // gilt sofort, nicht erst ab der nächsten Anfrage
    },
  },
});

export const userModel = defineModel({
  name: 'user',
  label: 'Benutzer',
  labelPlural: 'Benutzer',
  app: 'Einstellungen',
  icon: 'user',
  table: users,
  displayField: 'name',
  companyField: 'companyId',
  groups: [
    { key: 'main', label: 'Zugang' },
    { key: 'access', label: 'Rechte & Unternehmen' },
    { key: 'keys', label: 'Dienstzugänge und Kalender-Abos' },
  ],
  fields: {
    name: { label: 'Name', type: 'char', required: true, list: true, search: true, group: 'main' },
    login: { label: 'Login (E-Mail)', type: 'email', required: true, list: true, search: true, group: 'main' },
    password: {
      label: 'Neues Passwort',
      type: 'password',
      hashColumn: 'passwordHash',
      help: 'Leer lassen, um das Passwort nicht zu ändern',
      group: 'main',
    },
    authProviderId: {
      label: 'Anmeldung über',
      type: 'many2one',
      relation: 'auth_provider',
      list: true,
      group: 'main',
      help: 'Leer = Kraken-Passwort. Mit Verzeichnisdienst (Active Directory, Microsoft …) gilt dessen Passwort; ein Kraken-Passwort wird dabei gelöscht.',
    },
    externalId: { label: 'Kennung im Verzeichnis', type: 'char', readonly: true, group: 'main' },
    lastLoginAt: { label: 'Letzte Anmeldung', type: 'datetime', readonly: true, list: true, group: 'main' },
    totpEnabledAt: {
      label: 'Zwei-Faktor seit',
      type: 'datetime',
      readonly: true,
      list: true,
      group: 'main',
      help: 'Code aus einer Authenticator-App nach dem Passwort. Richtet jeder selbst ein (Menü oben rechts › Anmeldung & Sicherheit); Pflicht über die Rolle.',
    },
    notifyChannel: {
      label: 'Benachrichtigen',
      type: 'selection',
      options: [
        ['app', 'In der App'],
        ['email', 'Per E-Mail'],
        ['both', 'In der App und per E-Mail'],
      ],
      group: 'main',
      help: 'Kann jeder selbst unter Benachrichtigungen ändern',
    },
    notifyEmail: { label: 'E-Mail für Benachrichtigungen', type: 'email', group: 'main', help: 'Leer = Login' },
    approvalLimit: { label: 'Freigabegrenze Einkauf (netto)', type: 'money', group: 'access', help: 'Bis zu diesem Betrag darf der Benutzer Bestellungen und Materialanforderungen freigeben; leer = keine Freigabe' },
    roleIds: {
      label: 'Rollen',
      type: 'many2many',
      relation: 'role',
      through: { table: userRoles, from: 'userId', to: 'roleId' },
      group: 'access',
    },
    companyId: { label: 'Hauptunternehmen', type: 'many2one', relation: 'company', required: true, list: true, group: 'access' },
    companyIds: {
      label: 'Weitere Unternehmen',
      type: 'many2many',
      relation: 'company',
      through: { table: userCompanies, from: 'userId', to: 'companyId' },
      group: 'access',
    },
    apiKeyIds: { label: 'API-Schlüssel (Dienstzugänge)', type: 'one2many', relation: 'api_key', inverse: 'userId', group: 'keys' },
    calendarFeedIds: { label: 'Kalender-Abos', type: 'one2many', relation: 'calendar_feed', inverse: 'userId', readonly: true, group: 'keys', help: 'Legt jeder selbst an (Benutzermenü › Kalender-Abos); sperren über „Kalender-Abos sperren“' },
  },
  actions: [
    {
      key: 'apiKey',
      label: 'API-Schlüssel erzeugen',
      input: { name: { label: 'Wofür?', type: 'char', required: true, maxLength: 100, help: 'z. B. „Webshop“ oder „Buchhaltung“' } },
      defaults: () => ({ name: 'Anbindung' }),
      async run(record, input, ctx) {
        if (!ctx.user.permissions.has('*')) throw new UserError('Nur Administratoren erzeugen API-Schlüssel', 403);
        const key = API_KEY_PREFIX + randomBytes(24).toString('base64url');
        await ctx.tx.insert(apiKeys).values({
          userId: record.id as number,
          name: String(input.name),
          prefix: key.slice(0, 10),
          keyHash: hashApiKey(key),
          createdBy: ctx.user.id,
          updatedBy: ctx.user.id,
        });
        await ctx.note(`API-Schlüssel „${input.name}“ erzeugt (${key.slice(0, 10)}…).`);
        return `Neuer API-Schlüssel – jetzt kopieren, er wird nicht wieder angezeigt: ${key}`;
      },
    },
    {
      key: 'endSessions',
      label: 'Überall abmelden',
      confirm: 'Alle Anmeldungen dieses Benutzers beenden? Er muss sich auf allen Geräten neu anmelden.',
      async run(record, _input, ctx) {
        await endSessions(record.id as number, ctx.tx);
        await ctx.note('Alle Sitzungen beendet.');
        return record.id === ctx.user.id ? 'Alle Sitzungen beendet – bitte neu anmelden' : 'Alle Sitzungen beendet';
      },
    },
    {
      key: 'revokeCalendarFeeds',
      label: 'Kalender-Abos sperren',
      confirm: 'Alle Kalender-Abos dieses Benutzers sperren? Outlook, Google und Handy erhalten über die Adressen keine Termine mehr.',
      async run(record, _input, ctx) {
        if (!ctx.user.permissions.has('*')) throw new UserError('Nur Administratoren sperren Kalender-Abos', 403);
        const r = await ctx.tx
          .update(calendarFeeds)
          .set({ active: false, updatedBy: ctx.user.id, updatedAt: new Date() })
          .where(and(eq(calendarFeeds.userId, record.id as number), eq(calendarFeeds.active, true)))
          .returning({ id: calendarFeeds.id });
        await ctx.note(`${r.length} Kalender-Abo(s) gesperrt.`);
        return r.length ? `${r.length === 1 ? '1 Kalender-Abo' : `${r.length} Kalender-Abos`} gesperrt` : 'Keine aktiven Kalender-Abos';
      },
    },
    {
      key: 'resetTwoFactor',
      label: 'Zwei-Faktor zurücksetzen',
      confirm:
        'Zweiten Faktor dieses Benutzers zurücksetzen (z. B. Handy verloren)? Danach meldet er sich nur mit Passwort an – verlangt eine seiner Rollen den zweiten Faktor, richtet er die App bei der nächsten Anmeldung neu ein.',
      async run(record, _input, ctx) {
        if (!ctx.user.permissions.has('*')) throw new UserError('Nur Administratoren setzen den zweiten Faktor zurück', 403);
        if (!record.totpEnabledAt) return 'Der zweite Faktor ist nicht eingerichtet';
        await clearTwoFactor(ctx.tx, record.id as number);
        await ctx.note('Zwei-Faktor zurückgesetzt.');
        return 'Zwei-Faktor zurückgesetzt';
      },
    },
    {
      key: 'revokeKeys',
      label: 'API-Schlüssel sperren',
      confirm: 'Alle API-Schlüssel dieses Benutzers sperren? Verbundene Dienste verlieren sofort den Zugang.',
      async run(record, _input, ctx) {
        if (!ctx.user.permissions.has('*')) throw new UserError('Nur Administratoren sperren API-Schlüssel', 403);
        const r = await ctx.tx
          .update(apiKeys)
          .set({ active: false, updatedBy: ctx.user.id, updatedAt: new Date() })
          .where(and(eq(apiKeys.userId, record.id as number), eq(apiKeys.active, true)))
          .returning({ id: apiKeys.id });
        await ctx.note(`${r.length} API-Schlüssel gesperrt.`);
        return r.length ? `${r.length} API-Schlüssel gesperrt` : 'Keine aktiven API-Schlüssel';
      },
    },
  ],
  hooks: {
    beforeWrite(data, old, { user }) {
      if (old.id === user.id && data.active === false) throw new UserError('Sie können sich nicht selbst archivieren');
      if ('authProviderId' in data && (data.authProviderId ?? null) !== (old.authProviderId ?? null)) {
        // eigene Anmeldung nicht umstellen – sonst sperrt man sich bei einem Fehler im Verzeichnis selbst aus
        if (old.id === user.id) throw new UserError('Die eigene Anmeldung kann man nicht umstellen (Notzugang bleibt)', 400, { authProviderId: 'Eigener Benutzer' });
        // mit Verzeichnisdienst gilt dessen Passwort; Verknüpfung entsteht bei der nächsten Anmeldung über die E-Mail
        if (data.authProviderId) data.passwordHash = null;
        data.externalId = null;
      }
      if (data.password && (data.authProviderId ?? old.authProviderId)) throw new UserError('Benutzer mit Verzeichnisdienst haben kein Kraken-Passwort', 400, { password: 'Nicht möglich' });
      // neues Passwort: alle bestehenden Sitzungen enden (wer das alte Passwort oder ein Token hatte, ist draußen).
      // Ändert man das eigene Passwort, meldet die Oberfläche danach neu an.
      if (data.password) data.sessionsValidFrom = new Date();
    },
    beforeCreate(data) {
      if (data.authProviderId && data.password) throw new UserError('Benutzer mit Verzeichnisdienst haben kein Kraken-Passwort', 400, { password: 'Nicht möglich' });
    },
  },
});

export const roleModel = defineModel({
  name: 'role',
  label: 'Rolle',
  labelPlural: 'Rollen',
  app: 'Einstellungen',
  icon: 'shield',
  table: roles,
  displayField: 'name',
  fields: {
    name: { label: 'Name', type: 'char', required: true, list: true, search: true },
    description: { label: 'Beschreibung', type: 'text', list: true },
    requireTwoFactor: {
      label: 'Zwei-Faktor verlangen',
      type: 'bool',
      list: true,
      help: 'Wer diese Rolle hat, meldet sich mit Passwort nur noch mit Code aus einer Authenticator-App an und richtet sie bei der nächsten Anmeldung ein. Bestehende Sitzungen laufen weiter („Überall abmelden“ beendet sie). Anmeldung über Microsoft & Co.: dort einstellen.',
    },
    permissions: {
      label: 'Rechte',
      type: 'multiselect',
      options: permissionOptions,
      help: '"Vollzugriff" schließt alle anderen Rechte ein',
    },
  },
});

export const sequenceModel = defineModel({
  name: 'sequence',
  label: 'Nummernkreis',
  labelPlural: 'Nummernkreise',
  app: 'Einstellungen',
  icon: 'hash',
  table: sequences,
  displayField: 'name',
  order: 'code',
  fields: {
    name: { label: 'Bezeichnung', type: 'char', required: true, list: true, search: true },
    code: { label: 'Code', type: 'char', required: true, maxLength: 50, list: true, search: true },
    prefix: { label: 'Präfix', type: 'char', maxLength: 20, list: true },
    padding: { label: 'Stellen', type: 'int', list: true },
    nextNumber: { label: 'Nächste Nummer', type: 'int', required: true, list: true },
    step: { label: 'Schrittweite', type: 'int' },
  },
});

/** Nur Anzeige; Abos legt jeder unter „Kalender-Abos“ selbst an, gesperrt werden sie über die Aktion am Benutzer */
export const calendarFeedModel = defineModel({
  name: 'calendar_feed',
  label: 'Kalender-Abo',
  labelPlural: 'Kalender-Abos',
  app: 'Einstellungen',
  icon: 'calendar',
  table: calendarFeeds,
  displayField: 'name',
  hideInMenu: true,
  fields: {
    userId: { label: 'Benutzer', type: 'many2one', relation: 'user', readonly: true, list: true },
    name: { label: 'Name', type: 'char', readonly: true, list: true },
    kind: { label: 'Art', type: 'selection', options: [['personal', 'Mein Kalender'], ['view', 'Kalender einer Ansicht']], readonly: true, list: true },
    model: { label: 'Modell', type: 'char', readonly: true },
    prefix: { label: 'Adresse beginnt mit', type: 'char', readonly: true },
    lastUsedAt: { label: 'Zuletzt abgerufen', type: 'datetime', readonly: true, list: true },
    lastClient: { label: 'Abgerufen von', type: 'char', readonly: true, list: true },
  },
});

/**
 * Nur Anzeige; Schlüssel entstehen über die Aktion am Benutzer. Der Variablenname enthält bewusst kein „Key“: die
 * Code-Prüfung (CodeQL) hält Namen mit „key“ für Geheimnisse und meldete deshalb jeden Startfehler als Klartext im Protokoll,
 * obwohl hier nur die Beschreibung der Liste steht.
 */
export const apiAccessModel = defineModel({
  name: 'api_key',
  label: 'API-Schlüssel',
  labelPlural: 'API-Schlüssel',
  app: 'Einstellungen',
  icon: 'shield',
  table: apiKeys,
  displayField: 'name',
  hideInMenu: true,
  fields: {
    userId: { label: 'Benutzer', type: 'many2one', relation: 'user', readonly: true },
    name: { label: 'Wofür', type: 'char', readonly: true, list: true },
    prefix: { label: 'Beginnt mit', type: 'char', readonly: true, list: true },
    lastUsedAt: { label: 'Zuletzt benutzt', type: 'datetime', readonly: true, list: true },
  },
});
