/**
 * Datenquellen für den Odoo-Import. Beide liefern Datensätze im selben Format:
 *   { _key: "<eindeutige Odoo-Kennung>", feld: wert, verknüpfung: { ref, name } | null }
 *
 * - OdooApiSource: liest live über die JSON-RPC-Schnittstelle von Odoo (Benutzer + API-Schlüssel).
 * - CsvSource: liest CSV-Exporte aus Odoo ("Importkompatibler Export"), eine Datei je Modell,
 *   z. B. res.partner.csv. Verknüpfungen stehen dort als Spalte "feld/id".
 *
 * Die Kennung (_key) unterscheidet sich je Quelle: "res.partner,42" (API) bzw. "__export__.res_partner_42_…" (CSV).
 * Deshalb pro Datenbestand immer dieselbe Quelle verwenden.
 */
import { parse } from 'csv-parse/sync';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { checkOdooUrl } from './limits';

export interface Ref {
  ref: string;
  name?: string;
  /** nur bei Ländern: ISO-Code, z. B. "DE" */
  code?: string;
}

/** `_key` = Odoo-Kennung des Datensatzes. Nicht "ref" – so heißt in Odoo das Feld für die Kundennummer. */
export type OdooRecord = { _key: string } & Record<string, unknown>;

export interface Source {
  readonly label: string;
  read(model: string, fields: string[]): Promise<OdooRecord[]>;
  /**
   * Datensätze in kleinen Paketen liefern (für Anhänge: nicht alle Dateien gleichzeitig im Speicher).
   * Nur die Odoo-API kennt Anhänge und Notizen mit Zuordnung zu den Datensätzen; der CSV-Export hat dafür keine.
   */
  readEach?(model: string, fields: string[], onBatch: (rows: OdooRecord[]) => Promise<void>, batchSize?: number): Promise<void>;
  /** Ein einzelnes (großes) Feld eines Datensatzes nachladen, z. B. den Inhalt eines Anhangs – erst, wenn feststeht, dass er gebraucht wird */
  readField?(model: string, id: number, field: string): Promise<unknown>;
}

/* ───────────── CSV-Export ───────────── */

export class CsvSource implements Source {
  readonly label: string;

  constructor(private readonly dir: string) {
    this.label = `CSV-Export (${dir})`;
    if (!existsSync(dir)) throw new Error(`Ordner ${dir} nicht gefunden`);
  }

  async read(model: string, fields: string[]): Promise<OdooRecord[]> {
    const file = path.join(this.dir, `${model}.csv`);
    if (!existsSync(file)) return [];
    const rows: Record<string, string>[] = parse(readFileSync(file), {
      columns: true,
      bom: true,
      skip_empty_lines: true,
      relax_column_count: true,
    });
    return rows
      .filter((r) => r.id)
      .map((row) => {
        const rec: OdooRecord = { _key: row.id };
        for (const f of fields) {
          if (`${f}/id` in row) {
            const ids = row[`${f}/id`] ? row[`${f}/id`].split(',').map((s) => s.trim()) : [];
            // Namen nur bei mehreren Kennungen trennen – ein einzelner Name darf Kommas enthalten („10 Tage 2 % Skonto, 30 Tage netto“)
            const names = !row[f] ? [] : ids.length > 1 ? row[f].split(',').map((s) => s.trim()) : [row[f].trim()];
            const refs: Ref[] = ids.map((ref, i) => ({ ref, name: names[i], code: countryCode(ref) }));
            // mehrere Kennungen = Mehrfachverknüpfung, auch wenn das Studio-Feld nicht auf _ids endet
            rec[f] = isMany(f) || refs.length > 1 ? refs : (refs[0] ?? null);
          } else if (f in row) {
            rec[f] = row[f] === '' ? null : row[f];
          }
        }
        return rec;
      });
  }
}

/** "base.de" → "DE" (externe Kennungen der Länder in Odoo). */
function countryCode(ref: string) {
  const m = /^base\.([a-z]{2})$/.exec(ref);
  return m ? m[1].toUpperCase() : undefined;
}

/** Mehrfachverknüpfungen (many2many) erkennt man in Odoo an der Endung _ids. */
const isMany = (f: string) => f.endsWith('_ids');

/* ───────────── Odoo-API (JSON-RPC) ───────────── */

export interface OdooApiConfig {
  url: string;
  db: string;
  user: string;
  apiKey: string;
  /** http:// zulassen (sonst nur https oder der eigene Rechner) */
  allowHttp?: boolean;
  /** Zeit je Aufruf in ms (Standard 120 000) */
  timeoutMs?: number;
  /** größte erlaubte Antwort in Byte (Standard 256 MB) */
  maxResponseBytes?: number;
}

export class OdooApiSource implements Source {
  readonly label: string;
  private uid: number | null = null;
  private countries: Map<number, string> | null = null;
  private fieldInfo = new Map<string, Record<string, { type: string; relation?: string }>>();

  constructor(private readonly cfg: OdooApiConfig) {
    checkOdooUrl(cfg.url, cfg.allowHttp);
    this.label = `Odoo-API (${cfg.url}, Datenbank ${cfg.db})`;
  }

  private async rpc(service: string, method: string, args: unknown[]) {
    const timeoutMs = this.cfg.timeoutMs ?? 120_000;
    const max = this.cfg.maxResponseBytes ?? 256 * 1024 * 1024;
    let res: Response;
    try {
      res = await fetch(`${this.cfg.url.replace(/\/$/, '')}/jsonrpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'call', params: { service, method, args }, id: Date.now() }),
        // der API-Schlüssel steht im Anfragetext: nie einer Weiterleitung folgen (z. B. auf eine http-Adresse)
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if ((err as Error).name === 'TimeoutError') throw new Error(`Odoo antwortet nicht innerhalb von ${Math.round(timeoutMs / 1000)} Sekunden`);
      if (/redirect/i.test(String((err as Error).message) + String((err as { cause?: unknown }).cause ?? ''))) {
        throw new Error('Odoo leitet weiter – bitte die endgültige https-Adresse in ODOO_URL angeben');
      }
      throw err;
    }
    if (!res.ok) throw new Error(`Odoo antwortet mit HTTP ${res.status}`);
    const body = JSON.parse((await readLimited(res, max, timeoutMs)).toString('utf8')) as { result?: unknown; error?: { message: string; data?: { message?: string } } };
    if (body.error) throw new Error(`Odoo: ${body.error.data?.message ?? body.error.message}`);
    return body.result;
  }

  private async call(model: string, method: string, args: unknown[], kwargs: Record<string, unknown> = {}) {
    if (this.uid === null) {
      const uid = await this.rpc('common', 'authenticate', [this.cfg.db, this.cfg.user, this.cfg.apiKey, {}]);
      if (!uid) throw new Error('Anmeldung bei Odoo fehlgeschlagen (Benutzer oder API-Schlüssel falsch)');
      this.uid = uid as number;
    }
    return this.rpc('object', 'execute_kw', [this.cfg.db, this.uid, this.cfg.apiKey, model, method, args, kwargs]);
  }

  async readField(model: string, id: number, field: string): Promise<unknown> {
    const rows = (await this.call(model, 'read', [[id]], { fields: [field], context: { active_test: false, lang: 'de_DE' } })) as Record<string, unknown>[];
    const v = rows?.[0]?.[field];
    return v === false ? null : v;
  }

  async read(model: string, fields: string[]): Promise<OdooRecord[]> {
    const out: OdooRecord[] = [];
    await this.readEach(model, fields, async (rows) => void out.push(...rows));
    return out;
  }

  async readEach(model: string, fields: string[], onBatch: (rows: OdooRecord[]) => Promise<void>, batchSize = 500): Promise<void> {
    // Nur Felder abfragen, die es in dieser Odoo-Datenbank gibt (Studio-Felder fehlen anderswo).
    if (!this.fieldInfo.has(model)) {
      try {
        this.fieldInfo.set(model, (await this.call(model, 'fields_get', [], { attributes: ['type', 'relation'] })) as never);
      } catch (err) {
        if (/doesn't exist|does not exist|existiert nicht/i.test(String(err))) return; // Modul nicht installiert
        throw err;
      }
    }
    const info = this.fieldInfo.get(model)!;
    const wanted = fields.filter((f) => info[f]);
    if (wanted.includes('country_id')) await this.loadCountries();

    const ctx = { active_test: false, lang: 'de_DE' };
    for (let offset = 0; ; offset += batchSize) {
      const batch = (await this.call(model, 'search_read', [[]], {
        fields: wanted,
        limit: batchSize,
        offset,
        order: 'id',
        context: ctx,
      })) as Record<string, unknown>[];
      const out: OdooRecord[] = [];
      for (const raw of batch) {
        const rec: OdooRecord = { _key: `${model},${raw.id}` };
        for (const f of wanted) {
          const { type, relation } = info[f];
          const v = raw[f];
          if (type === 'many2one') {
            rec[f] = Array.isArray(v)
              ? { ref: `${relation},${v[0]}`, name: v[1] as string, code: f === 'country_id' ? this.countries?.get(v[0] as number) : undefined }
              : null;
          } else if (type === 'many2many' || type === 'one2many') {
            rec[f] = ((v as number[]) ?? []).map((id) => ({ ref: `${relation},${id}` }));
          } else if (type === 'boolean') {
            rec[f] = !!v;
          } else {
            rec[f] = v === false ? null : v; // Odoo liefert "false" für leere Felder
          }
        }
        out.push(rec);
      }
      await onBatch(out);
      if (batch.length < batchSize) break;
    }
  }

  private async loadCountries() {
    if (this.countries) return;
    const rows = (await this.call('res.country', 'search_read', [[]], { fields: ['code'] })) as { id: number; code: string }[];
    this.countries = new Map(rows.map((r) => [r.id, r.code]));
  }
}

/** Antwort lesen, aber nicht mehr als `max` Byte und nicht länger als `timeoutMs` (der Strom wird dann abgebrochen) */
async function readLimited(res: Response, max: number, timeoutMs: number): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length'));
  if (declared > max) throw new Error(`Antwort von Odoo zu groß (${Math.round(declared / 1048576)} MB, höchstens ${Math.round(max / 1048576)} MB)`);
  if (!res.body) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let size = 0;
  const reader = res.body.getReader();
  const timer = setTimeout(() => void reader.cancel(new Error('Zeit überschritten')), timeoutMs);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) {
        await reader.cancel();
        throw new Error(`Antwort von Odoo zu groß (über ${Math.round(max / 1048576)} MB) – abgebrochen`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    clearTimeout(timer);
  }
  return Buffer.concat(chunks);
}
