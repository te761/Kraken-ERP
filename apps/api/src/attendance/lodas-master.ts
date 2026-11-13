/**
 * Stammdaten-Übergabe für DATEV LODAS (ASCII-Import „Stammdaten“): neue und geänderte Mitarbeiter als Datei fürs Lohnbüro.
 *
 *   - Übergeben werden Personalnummer, Name, Geburtsdatum, Anschrift, Eintritt/Austritt und Wochenarbeitszeit.
 *   - „Neue und geänderte“: Vergleich mit der Prüfsumme der letzten Übergabe (lodas_master_hash); „Alle“ übergibt jeden aktiven Mitarbeiter.
 *   - Unvollständige Datensätze gehen mit Hinweis mit; ohne gültige Personalnummer (1–5 Ziffern) nicht.
 *
 * Satzart- und Feldnamen nach Schnittstellenhandbuch, nicht gegen ein echtes LODAS geprüft (Testimport beim Steuerbüro).
 */
import { sql } from 'drizzle-orm';
import { cp1252 } from '../billing/invoicing';
import { UserError } from '../core/errors';
import type { Tx } from '../db/client';

const de = (iso: string | null) => (iso ? `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}` : '');
const str = (v: unknown) => (v == null || v === '' ? '' : `"${String(v).replace(/"/g, '""').replace(/[;\r\n]+/g, ' ')}"`);

export interface MasterResult {
  fileName: string;
  data: Buffer;
  employees: number;
  ids: number[];
  warnings: string[];
}

export async function buildLodasMaster(tx: Tx, companyId: number, scope: 'new' | 'all'): Promise<MasterResult> {
  const [company] = (await tx.execute(sql`SELECT name, datev_consultant_number AS berater, datev_client_number AS mandant FROM companies WHERE id = ${companyId}`)).rows as Array<Record<string, string | null>>;
  if (!company?.berater || !company?.mandant) throw new UserError('Bitte erst Beraternummer und Mandantennummer eintragen (Einstellungen › Unternehmen › DATEV).', 400);
  const rows = (await tx.execute(sql`
    SELECT e.id, e.personnel_number AS pnr, e.last_name, e.first_name, e.birthday::text AS birthday, e.private_street AS street, e.private_house_number AS nr,
           e.private_zip AS zip, e.private_city AS city, e.entry_date::text AS entry, e.exit_date::text AS exit, e.weekly_hours::text AS hours,
           e.lodas_sync_hash IS NULL AS is_new, lodas_master_hash(e) <> coalesce(e.lodas_sync_hash, '') AS changed
    FROM employees e
    WHERE e.active AND (e.company_id = ${companyId} OR e.company_id IS NULL)
    ORDER BY e.personnel_number, e.last_name`)).rows as Array<Record<string, string | boolean | number | null>>;

  const warnings: string[] = [];
  const body: string[] = [];
  const ids: number[] = [];
  for (const r of rows) {
    if (scope === 'new' && !r.changed) continue;
    const name = `${r.first_name ?? ''} ${r.last_name}`.trim();
    const pnr = String(r.pnr ?? '');
    if (!/^\d{1,5}$/.test(pnr)) {
      warnings.push(`${name}: Personalnummer „${pnr || '–'}“ passt nicht zu LODAS (1–5 Ziffern) – nicht übergeben.`);
      continue;
    }
    const missing: string[] = [];
    if (!r.birthday) missing.push('Geburtsdatum');
    if (!r.street || !r.zip || !r.city) missing.push('Anschrift');
    if (!r.entry) missing.push('Eintritt');
    if (missing.length) warnings.push(`${name}: ${missing.join(', ')} fehlt – bitte vor dem Import im Lohnbüro ergänzen.`);
    body.push(
      [
        '11',
        pnr,
        str(r.last_name),
        str(r.first_name),
        de(r.birthday as string | null),
        str(r.street),
        str(r.nr),
        str(r.zip),
        str(r.city),
        de(r.entry as string | null),
        de(r.exit as string | null),
        r.hours ? String(r.hours).replace('.', ',') : '',
      ].join(';') + ';',
    );
    ids.push(Number(r.id));
  }
  if (!body.length) {
    throw new UserError(scope === 'new' ? 'Es gibt keine neuen oder geänderten Mitarbeiter zu übergeben' : 'Es gibt keine Mitarbeiter zu übergeben', 400);
  }
  const stamp = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  const text =
    [
      '[Allgemein]',
      'Ziel=LODAS',
      'Version_SST=1.0',
      `BeraterNr=${company.berater}`,
      `MandantenNr=${company.mandant}`,
      'Datumsformat=TT.MM.JJJJ',
      'Feldtrennzeichen=;',
      'Zahlenkomma=,',
      'Stringbegrenzer="',
      '',
      '[Satzbeschreibung]',
      '11;u_lod_psd_mitarbeiter;pnr#psd;duevo_familienname#psd;duevo_vorname#psd;geburtsdatum_ttmmjj#psd;adresse_strassenname#psd;adresse_strasse_nr#psd;adresse_plz#psd;adresse_ort#psd;eintrittdatum_ttmmjj#psd;austrittdatum_ttmmjj#psd;arbeitszeit_woche#psd;',
      '',
      '[Stammdaten]',
      ...body,
      '',
      `* Kraken – ${company.name} – Stammdaten-Übergabe ${de(stamp)} (${scope === 'new' ? 'neue und geänderte' : 'alle'}): ${body.length} Mitarbeiter`,
      ...warnings.map((w) => `* Hinweis: ${w}`),
    ].join('\r\n') + '\r\n';
  return { fileName: `LODAS_Stammdaten_${company.berater}_${company.mandant}_${stamp}.txt`, data: cp1252(text), employees: body.length, ids, warnings };
}
