/**
 * Grunddaten der Demo (fiktiver Netzbau-Betrieb) aus demo/base.json: Kontakte, Bankkonten, Abteilungen, Mitarbeitende,
 * Produkte, Fahrzeuge, Projekte, Aufgaben, Einsatzplanung, Wartung, Unfälle, Begehungen, Personenschäden, Vorsorge,
 * Lagerorte, Kabelstücke und Anfangsbestand. Darauf baut der Rundgang auf (showcase.ts).
 *
 * Alles geht über dieselben Prüfungen und Abläufe wie die Oberfläche (RecordsService); Nummern vergibt Kraken selbst.
 * Verweise, deren Ziel erst später angelegt wird (z. B. Leitung einer Abteilung), werden im zweiten Durchgang gesetzt.
 * Termine (Feldliste `shift`) werden um ganze Wochen verschoben, sodass die Demo-Woche die aktuelle Woche ist.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { getTableName, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { stockMoves } from '../db/schema';
import { getModel } from '../core/registry';
import { RecordsService } from '../core/records.service';
import type { ModelDef, UserContext } from '../core/model';
import { errText, redact } from '../core/logsafe';

type Row = Record<string, any>;
/** Verweis in base.json: _id im Zielmodell, Name eines mitgelieferten Datensatzes oder Lagerort eines Fahrzeugs */
type Ref = number | string | { vehicle: number };

export interface DemoBaseFile {
  anchor: string;
  shift: Record<string, string[]>;
  models: { model: string; system?: string[]; rows: Row[] }[];
  stock: { productId: number; locationId: Ref; quantity: number }[];
}

export const DEMO_BASE_FILE = path.join(__dirname, '..', '..', 'demo', 'base.json');

/** Tage, um die die Demo-Termine verschoben werden: ganze Wochen vom Anker-Montag bis zum Montag dieser Woche */
export function shiftDaysFor(anchorMonday: string, now = new Date()): number {
  const [y, m, d] = anchorMonday.split('-').map(Number);
  const anchor = Date.UTC(y, m - 1, d);
  const monday = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7));
  return Math.round((monday - anchor) / (7 * 86_400_000)) * 7;
}

export function shiftDay(day: string, days: number): string {
  const [y, m, d] = day.slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** Zeitpunkt in Ortszeit verschieben, damit 7:00 auch über die Zeitumstellung hinweg 7:00 bleibt */
export function shiftTime(t: string, days: number): string {
  const d = new Date(t);
  d.setDate(d.getDate() + days);
  return d.toISOString();
}

export interface DemoBaseReport {
  created: Record<string, number>;
  errors: string[];
}

export class DemoBase {
  private ids = new Map<string, Map<number, number>>();
  private names = new Map<string, Map<string, number>>();
  private rs = new RecordsService();
  readonly report: DemoBaseReport = { created: {}, errors: [] };

  constructor(
    private admin: UserContext,
    private data: DemoBaseFile = JSON.parse(readFileSync(DEMO_BASE_FILE, 'utf8')),
    private now = new Date(),
  ) {}

  /** Verweis auflösen; undefined = Ziel (noch) nicht angelegt */
  private async resolve(target: string, ref: Ref): Promise<number | undefined> {
    if (typeof ref === 'number') return this.ids.get(target)?.get(ref);
    if (typeof ref === 'object') {
      const vehicleId = this.ids.get('vehicle')?.get(ref.vehicle);
      const [loc] = (await db.execute(sql`SELECT id FROM stock_locations WHERE vehicle_id = ${vehicleId ?? null} ORDER BY id LIMIT 1`)).rows;
      if (!loc) throw new Error(`Lagerort zu Fahrzeug ${ref.vehicle} fehlt`);
      return Number(loc.id);
    }
    let byName = this.names.get(target);
    if (!byName) {
      const table = getTableName(getModel(target)!.table);
      // mitgelieferte Datensätze (Einheiten, Phasen, Körperteile, Lagerorte): der erste mit dem Namen
      const rows = (await db.execute(sql.raw(`SELECT id, name FROM ${table} ORDER BY id DESC`))).rows;
      byName = new Map(rows.map((r) => [String(r.name), Number(r.id)]));
      this.names.set(target, byName);
    }
    const id = byName.get(ref);
    if (!id) throw new Error(`${target} „${ref}“ fehlt`);
    return id;
  }

  async run(): Promise<DemoBaseReport> {
    const days = shiftDaysFor(this.data.anchor, this.now);
    const later: { def: ModelDef; id: number; field: string; ref: Ref }[] = [];
    for (const block of this.data.models) {
      const def = getModel(block.model);
      if (!def) throw new Error(`Modell ${block.model} fehlt`);
      const ids = new Map<number, number>();
      this.ids.set(block.model, ids);
      const shifted = new Set(this.data.shift[block.model] ?? []);
      const system = new Set(block.system ?? []);
      let n = 0;
      for (const row of block.rows) {
        const values: Row = {};
        const sys: Row = {};
        const deferred: { field: string; ref: Ref }[] = [];
        for (const [k, raw] of Object.entries(row)) {
          if (k === '_id') continue;
          const f = def.fields[k];
          if (!f) throw new Error(`${block.model}.${k} gibt es nicht`);
          let v: any = raw;
          if (shifted.has(k) && v) v = f.type === 'datetime' ? shiftTime(v, days) : shiftDay(v, days);
          if (f.type === 'many2one') {
            const id = await this.resolve(f.relation!, v);
            if (id === undefined) {
              deferred.push({ field: k, ref: v });
              continue;
            }
            v = id;
          } else if (f.type === 'many2many') {
            v = await Promise.all((v as Ref[]).map((x) => this.resolve(f.relation!, x)));
          }
          (system.has(k) ? sys : values)[k] = v;
        }
        try {
          const rec = await this.rs.create(def, this.admin, values, { system: sys });
          ids.set(row._id, Number(rec.id));
          for (const d of deferred) later.push({ def, id: Number(rec.id), ...d });
          n++;
        } catch (err) {
          this.report.errors.push(`${def.label ?? block.model} ${row.name ?? row._id}: ${describe(err)}`);
        }
      }
      this.report.created[block.model] = n;
    }
    for (const l of later) {
      try {
        const id = await this.resolve(l.def.fields[l.field].relation!, l.ref);
        if (id !== undefined) await this.rs.update(l.def, this.admin, l.id, { [l.field]: id });
      } catch (err) {
        this.report.errors.push(`${l.def.label ?? l.def.name} ${l.id}: ${describe(err)}`);
      }
    }
    await this.stock();
    await this.numbering();
    return this.report;
  }

  /** Nummernkreise hinter die mitgebrachten Nummern setzen (Debitoren, Kreditoren, Personalnummern 4-stellig wie in der Demo) */
  private async numbering() {
    await db.execute(sql`
      UPDATE sequences s SET next_number = greatest(s.next_number, x.highest + 1)
        FROM (SELECT 'debitor' code, max(debitor_number)::bigint highest FROM partners
              UNION ALL SELECT 'creditor', max(creditor_number)::bigint FROM partners
              UNION ALL SELECT 'employee', max(personnel_number::bigint) FROM employees WHERE personnel_number ~ '^[0-9]{1,15}$') x
       WHERE s.code = x.code AND x.highest IS NOT NULL`);
    await db.execute(sql`UPDATE sequences SET padding = 4 WHERE code = 'employee' AND padding > 4`);
  }

  /** Anfangsbestand: Buchung von „Inventurdifferenz“ an den Lagerplatz */
  private async stock() {
    const [inv] = (await db.execute(sql`SELECT id FROM stock_locations WHERE kind = 'inventory' ORDER BY id LIMIT 1`)).rows;
    if (!inv) throw new Error('Lagerort der Art „Inventurdifferenz“ fehlt');
    for (const s of this.data.stock) {
      const productId = this.ids.get('product')?.get(s.productId);
      const locationId = await this.resolve('stock_location', s.locationId);
      if (!productId || !locationId) {
        this.report.errors.push(`Bestand: Produkt ${s.productId} oder Lagerort fehlt`);
        continue;
      }
      await db.insert(stockMoves).values({
        reference: 'Anfangsbestand (Demo)',
        productId,
        quantity: String(s.quantity),
        fromLocationId: Number(inv.id),
        toLocationId: locationId,
        state: 'done',
        createdBy: this.admin.id,
        updatedBy: this.admin.id,
      });
    }
    this.report.created.stock_move = this.data.stock.length;
  }
}

function describe(err: unknown): string {
  const resp = (err as { getResponse?: () => { message?: string; fields?: Record<string, string> } }).getResponse?.();
  if (resp) return `${resp.message ?? 'Fehler'}${resp.fields ? ` (${Object.entries(resp.fields).map(([k, v]) => `${k}: ${v}`).join(', ')})` : ''}`;
  // Meldung der Datenbank mit geschwärzten Werten – nie die Parameter einer fehlgeschlagenen Abfrage
  const cause = (err as { cause?: { message?: string } }).cause?.message;
  return cause ? redact(cause) : errText(err).split('\n')[0];
}
