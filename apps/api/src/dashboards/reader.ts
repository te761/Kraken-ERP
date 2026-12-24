/**
 * Nur-Lese-Zugang für SQL-Panels der Dashboards (wie in Grafana, aber sicher):
 * eigene Datenbank-Anmeldung <datenbank>_reader, bei jedem Start mit neuem Zufallspasswort, nur SELECT,
 * jede Transaktion nur lesend, Zeitlimit. Lesbar sind nur die Tabellen aus access.ts (READABLE_TABLES) und dort nur die Spalten,
 * die nicht in HIDDEN_COLUMNS stehen – was nicht eingeordnet ist (z. B. eine neue Tabelle), bleibt gesperrt.
 * Eine Abfrage kann deshalb nicht auf den Hauptbenutzer umschalten (anders als SET ROLE in derselben Verbindung).
 * Statt der automatischen Anmeldung lässt sich READONLY_DATABASE_URL setzen (z. B. bei verwalteten Datenbanken).
 *
 * Außerdem: Beschriftungen aus Kraken als Kommentare in PostgreSQL (COMMENT ON …) – sichtbar in jedem DB-Werkzeug.
 */
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { getTableColumns, sql } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { Pool } from 'pg';
import { config } from '../config';
import { allModels, tableOf } from '../core/registry';
import { db, DB_SESSION_OPTIONS, Tx } from '../db/client';
import { HIDDEN_COLUMNS, isClassified, isReadableTable, READABLE_TABLES } from './access';
import { errText } from '../core/logsafe';

export { HIDDEN_COLUMNS, HIDDEN_TABLES, READABLE_TABLES } from './access';

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** Nur-Lese-Anmeldung, sobald eingerichtet (für Tabellen, die zur Laufzeit entstehen: eigene Bereiche) */
let readerRole = '';

/** Neue Tabelle eines eigenen Bereichs für SQL-Panels freigeben (in der Transaktion, die sie anlegt) */
export async function grantReader(tx: Tx, table: string) {
  if (!readerRole || !isReadableTable(table)) return;
  // klappt die Freigabe nicht (z. B. Anmeldung inzwischen gelöscht), bleibt der Bereich trotzdem nutzbar
  await tx.transaction((sp) => sp.execute(sql.raw(`GRANT SELECT ON ${ident(table)} TO ${ident(readerRole)}`))).catch(() => undefined);
}

@Injectable()
export class ReaderService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Dashboards');
  private pool: Pool | null = null;
  /** Grund, falls SQL-Panels nicht gehen (z. B. keine Rechte zum Anlegen der Anmeldung) */
  unavailable: string | null = 'Wird eingerichtet';
  role = '';

  async onModuleInit() {
    await this.comment().catch((e) => this.log.warn(`Kommentare im Datenmodell: ${errText(e)}`));
    try {
      await this.setup();
      this.unavailable = null;
    } catch (e) {
      this.unavailable = `SQL-Abfragen sind nicht eingerichtet: ${String((e as Error).message ?? e)}`;
      this.log.warn(this.unavailable);
    }
  }

  async onModuleDestroy() {
    await this.pool?.end().catch(() => undefined);
  }

  private async setup() {
    const explicit = process.env.READONLY_DATABASE_URL;
    const dbName = String((await db.execute(sql`SELECT current_database() AS d`)).rows[0].d);
    this.role = explicit ? new URL(explicit).username : `${dbName}_reader`.slice(0, 63);
    const r = ident(this.role);
    let url = explicit;
    await db.execute(sql`SELECT pg_advisory_lock(hashtext('kraken_reader'))`);
    try {
      if (!explicit) {
        const password = randomBytes(24).toString('base64url');
        const exists = (await db.execute(sql`SELECT 1 FROM pg_roles WHERE rolname = ${this.role}`)).rows.length > 0;
        await db.execute(sql.raw(`${exists ? 'ALTER' : 'CREATE'} ROLE ${r} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD ${lit(password)}`));
        await db.execute(sql.raw(`ALTER ROLE ${r} SET default_transaction_read_only = on`));
        await db.execute(sql.raw(`ALTER ROLE ${r} SET statement_timeout = '15s'`));
        await db.execute(sql.raw(`ALTER ROLE ${r} SET idle_in_transaction_session_timeout = '30s'`));
        await db.execute(sql.raw(`ALTER ROLE ${r} SET search_path = public`));
        const u = new URL(config.databaseUrl);
        u.username = this.role;
        u.password = password;
        url = u.toString();
      }
      // Rechte jedes Mal neu aus access.ts: neue, noch nicht eingeordnete Tabellen bleiben gesperrt
      await db.execute(sql.raw(`GRANT CONNECT ON DATABASE ${ident(dbName)} TO ${r}`));
      await db.execute(sql.raw(`GRANT USAGE ON SCHEMA public TO ${r}`));
      await db.execute(sql.raw(`REVOKE CREATE ON SCHEMA public FROM ${r}`));
      await db.execute(sql.raw(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${r}`));
      const tables = new Set(
        ((await db.execute(sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`)).rows as { tablename: string }[]).map((t) => t.tablename),
      );
      // nur die eingeordneten Tabellen freigeben; alles andere (auch neue Tabellen) bleibt gesperrt
      const readable = [...tables].filter(isReadableTable).sort();
      if (readable.length) await db.execute(sql.raw(`GRANT SELECT ON ${readable.map(ident).join(', ')} TO ${r}`));
      const unclassified = [...tables].filter((t) => !isClassified(t));
      if (unclassified.length) this.log.warn(`Tabellen ohne Einstufung (für SQL-Panels gesperrt, bitte in dashboards/access.ts eintragen): ${unclassified.join(', ')}`);
      for (const [t, hidden] of Object.entries(HIDDEN_COLUMNS)) {
        if (!tables.has(t) || !READABLE_TABLES.includes(t)) continue;
        const cols = ((await db.execute(sql`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ${t}`)).rows as {
          column_name: string;
        }[])
          .map((c) => c.column_name)
          .filter((c) => !hidden.includes(c));
        await db.execute(sql.raw(`REVOKE ALL ON ${ident(t)} FROM ${r}`));
        await db.execute(sql.raw(`GRANT SELECT (${cols.map(ident).join(', ')}) ON ${ident(t)} TO ${r}`));
      }
    } finally {
      await db.execute(sql`SELECT pg_advisory_unlock(hashtext('kraken_reader'))`);
    }
    await this.pool?.end().catch(() => undefined);
    this.pool = new Pool({ connectionString: url, max: 4, application_name: 'kraken-dashboards', options: DB_SESSION_OPTIONS });
    this.pool.on('connect', (client) => void client.on('error', () => undefined));
    this.pool.on('error', (e) => this.log.warn(`Lese-Verbindung: ${e.message}`));
    await this.pool.query('SELECT 1');
    readerRole = this.role;
    this.log.log(`SQL-Abfragen über die Anmeldung ${this.role} (nur lesend)`);
  }

  /** Abfrage über die Nur-Lese-Anmeldung, Ergebnis als Spalten + Zeilen */
  async query(text: string, params: unknown[]) {
    if (!this.pool || this.unavailable) throw new Error(this.unavailable ?? 'SQL-Abfragen sind nicht eingerichtet');
    const c = await this.pool.connect();
    let broken = false;
    try {
      await c.query('BEGIN READ ONLY');
      return await c.query({ text, values: params, rowMode: 'array' });
    } finally {
      // Auch eine einzelne lesende Anweisung kann Zustand hinterlassen, den ROLLBACK nicht zurücknimmt – vor allem
      // Sperren auf Sitzungsebene (SELECT pg_advisory_lock(…)), die sonst mit der Verbindung im Pool bleiben und Abläufe
      // von Kraken blockieren, die dieselbe Sperre nehmen. DISCARD ALL setzt die Sitzung auf den Stand nach der Anmeldung
      // zurück; klappt das nicht, wird die Verbindung verworfen statt wiederverwendet.
      try {
        await c.query('ROLLBACK');
        await c.query('DISCARD ALL');
      } catch {
        broken = true;
      }
      c.release(broken);
    }
  }

  /** Beschriftungen der Modelle und Felder als Kommentare an Tabellen und Spalten */
  private async comment() {
    const stmts: string[] = [];
    for (const def of allModels()) {
      const table = tableOf(def);
      stmts.push(`COMMENT ON TABLE ${ident(table)} IS ${lit(`${def.labelPlural} (Kraken: ${def.app} › ${def.labelPlural}, Modell ${def.name})`)}`);
      const cols = getTableColumns(def.table) as Record<string, PgColumn>;
      for (const [key, f] of Object.entries(def.fields)) {
        const col = cols[key];
        if (!col || f.custom) continue;
        const extra = f.options && Array.isArray(f.options) ? ` – Werte: ${(f.options as [string, string][]).map(([k, l]) => `${k} = ${l}`).join(', ')}` : '';
        const rel = f.relation ? ` – verweist auf ${f.relation}` : '';
        stmts.push(`COMMENT ON COLUMN ${ident(table)}.${ident(col.name)} IS ${lit(`${f.label}${rel}${extra}`.slice(0, 1000))}`);
      }
    }
    // in Blöcken, damit eine fehlerhafte Zeile nicht alles verhindert
    for (let i = 0; i < stmts.length; i += 200) await db.execute(sql.raw(stmts.slice(i, i + 200).join(';\n')));
  }
}
