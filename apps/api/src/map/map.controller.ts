/**
 * Karte: Projekte und Aufträge mit Standort.
 *  GET  /api/map/points?projectId=   Punkte mit Koordinaten, Zahl der noch nicht berechneten Adressen, Kartenkonfiguration
 *  POST /api/map/geocode             berechnet für einige Datensätze ohne Koordinaten diese aus der Adresse { retryFailed? }
 *
 * Adressdienst (Standard: Nominatim von OpenStreetMap, frei nutzbar, höchstens eine Anfrage je Sekunde) und Kartenkacheln
 * sind einstellbar: MAP_GEOCODER_URL, MAP_GEOCODER_CONTACT (Pflicht laut Nutzungsrichtlinie, E-Mail oder Webseite des Betreibers),
 * MAP_GEOCODER_COUNTRIES (Standard de), MAP_TILE_URL, MAP_TILE_ATTRIBUTION. Jede Adresse wird nur einmal angefragt (geocode_cache).
 */
import { Body, Controller, ForbiddenException, Get, HttpCode, Post, Query } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import { requireModule } from '../core/modules';
import { db } from '../db/client';

type Row = Record<string, string | number | boolean | null>;
const BATCH = 12;
const has = (u: UserContext, p: string) => u.permissions.has('*') || u.permissions.has(p);
const GEOCODE = z.object({ retryFailed: z.boolean().nullish() });
/** nächster freier Zeitpunkt für eine Anfrage an den Adressdienst (höchstens eine je 1,1 s, auch bei parallelen Anfragen) */
let nextSlot = 0;

/**
 * Reserviert den nächsten freien Zeitpunkt und wartet bis dahin. Die Reservierung geschieht ohne `await` dazwischen –
 * so bekommen zwei gleichzeitige Anfragen verschiedene Zeitpunkte (vorher konnten beide denselben alten Stand lesen
 * und zusammen losgehen, was Nominatim mit einer Sperre beantwortet).
 */
export function geocoderSlot(now = Date.now()): number {
  const slot = Math.max(now, nextSlot);
  nextSlot = slot + 1100;
  return slot - now;
}

export const mapConfig = () => ({
  tileUrl: process.env.MAP_TILE_URL || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
  attribution: process.env.MAP_TILE_ATTRIBUTION || '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap-Mitwirkende</a>',
});

/** Adresse → Koordinaten über den Dienst; null = nicht gefunden; wirft bei Netzfehlern */
export async function lookup(query: string): Promise<{ lat: number; lng: number } | null> {
  const [hit] = (await db.execute(sql`SELECT found, lat::float AS lat, lng::float AS lng FROM geocode_cache WHERE query = ${query}`)).rows as Row[];
  if (hit) return hit.found ? { lat: Number(hit.lat), lng: Number(hit.lng) } : null;
  const wait = geocoderSlot();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  const base = process.env.MAP_GEOCODER_URL || 'https://nominatim.openstreetmap.org/search';
  // Nominatim verlangt eine Kontaktangabe; ohne droht die Sperre des Servers
  if (!process.env.MAP_GEOCODER_URL && !process.env.MAP_GEOCODER_CONTACT)
    throw new UserError('Für den Adressdienst von OpenStreetMap fehlt MAP_GEOCODER_CONTACT (E-Mail oder Webseite des Betreibers) – bitte in der Server-Konfiguration eintragen', 400);
  const url = new URL(base);
  url.searchParams.set('format', 'jsonv2');
  url.searchParams.set('limit', '1');
  url.searchParams.set('countrycodes', process.env.MAP_GEOCODER_COUNTRIES || 'de');
  url.searchParams.set('q', query);
  let list: { lat: string; lon: string }[];
  try {
    const res = await fetch(url, { headers: { 'User-Agent': `Kraken-ERP/1.0 (${process.env.MAP_GEOCODER_CONTACT || 'kein Kontakt eingestellt'})`, Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    list = (await res.json()) as typeof list;
  } catch {
    throw new UserError('Der Adressdienst ist gerade nicht erreichbar – bitte später noch einmal versuchen', 503);
  }
  const first = list[0];
  const lat = first ? Number(first.lat) : NaN;
  const lng = first ? Number(first.lon) : NaN;
  const ok = Number.isFinite(lat) && Number.isFinite(lng);
  await db.execute(sql`INSERT INTO geocode_cache (query, lat, lng, found) VALUES (${query}, ${ok ? lat.toFixed(6) : null}, ${ok ? lng.toFixed(6) : null}, ${ok}) ON CONFLICT (query) DO NOTHING`);
  return ok ? { lat, lng } : null;
}

@Controller('map')
export class MapController {
  @Get('points')
  async points(@CurrentUser() user: UserContext, @Query('projectId') projectParam?: string) {
    requireModule('map');
    const mayProjects = has(user, 'project.read');
    const mayOrders = has(user, 'work_order.read');
    if (!mayProjects && !mayOrders) throw new ForbiddenException('Keine Berechtigung');
    const companies = sql.raw(`ARRAY[${user.companyIds.map(Number).join(',')}]::int[]`);
    const project = Number(projectParam) || null;
    const projects = mayProjects
      ? ((await db.execute(sql`
          SELECT p.id, p.name, p.code, p.state, p.lat::float AS lat, p.lng::float AS lng, pa.name AS partner,
                 concat_ws(', ', nullif(p.street, ''), nullif(concat_ws(' ', p.zip, p.city), '')) AS address,
                 (SELECT count(*) FROM work_orders o WHERE o.project_id = p.id AND o.active AND o.state = 'open')::int AS "ordersOpen",
                 (SELECT count(*) FROM work_orders o WHERE o.project_id = p.id AND o.active AND o.state = 'assigned')::int AS "ordersAssigned",
                 (SELECT count(*) FROM work_orders o WHERE o.project_id = p.id AND o.active AND o.state = 'done')::int AS "ordersDone"
          FROM projects p LEFT JOIN partners pa ON pa.id = p.partner_id
          WHERE p.active AND p.lat IS NOT NULL AND coalesce(p.company_id, ${user.companyId}) = ANY (${companies}) AND (${project}::int IS NULL OR p.id = ${project})
          ORDER BY p.name LIMIT 2000`)).rows as Row[])
      : [];
    const orders = mayOrders
      ? ((await db.execute(sql`
          SELECT o.id, o.name, o.reference, o.state, o.lat::float AS lat, o.lng::float AS lng, o.project_id AS "projectId", p.name AS project,
                 o.employee_id AS "employeeId", e.full_name AS employee, o.planned_day::text AS "plannedDay", o.not_done_reason AS "notDoneReason"
          FROM work_orders o JOIN projects p ON p.id = o.project_id LEFT JOIN employees e ON e.id = o.employee_id
          WHERE o.active AND o.lat IS NOT NULL AND coalesce(o.company_id, ${user.companyId}) = ANY (${companies}) AND (${project}::int IS NULL OR o.project_id = ${project})
          ORDER BY o.id LIMIT 5000`)).rows as Row[])
      : [];
    const missing = await this.missing(user, mayProjects, mayOrders, project);
    const employees = mayOrders && has(user, 'work_order.write')
      ? (await db.execute(sql`SELECT id, full_name AS name FROM employees WHERE active AND coalesce(company_id, ${user.companyId}) = ANY (${companies}) ORDER BY full_name`)).rows
      : [];
    const projectList = mayProjects ? (await db.execute(sql`SELECT id, name FROM projects WHERE active AND coalesce(company_id, ${user.companyId}) = ANY (${companies}) ORDER BY name`)).rows : [];
    return { config: mapConfig(), projects, orders, missing, employees, projectList, mayAssign: mayOrders && has(user, 'work_order.write'), mayGeocode: has(user, 'project.write') || has(user, 'work_order.write') };
  }

  private async missing(user: UserContext, mayProjects: boolean, mayOrders: boolean, project: number | null) {
    const companies = sql.raw(`ARRAY[${user.companyIds.map(Number).join(',')}]::int[]`);
    const [p] = mayProjects
      ? ((await db.execute(sql`
          SELECT count(*) FILTER (WHERE p.geo_state IS NULL AND ${HAS_ADDRESS_P})::int AS todo, count(*) FILTER (WHERE p.geo_state = 'failed')::int AS failed,
                 count(*) FILTER (WHERE p.geo_state IS NULL AND NOT ${HAS_ADDRESS_P})::int AS "noAddress"
          FROM projects p LEFT JOIN partners pa ON pa.id = p.partner_id
          WHERE p.active AND p.lat IS NULL AND coalesce(p.company_id, ${user.companyId}) = ANY (${companies}) AND (${project}::int IS NULL OR p.id = ${project})`)).rows as Row[])
      : [{ todo: 0, failed: 0, noAddress: 0 }];
    const [o] = mayOrders
      ? ((await db.execute(sql`
          SELECT count(*) FILTER (WHERE o.geo_state IS NULL AND (coalesce(o.street, '') <> '' OR coalesce(o.city, '') <> ''))::int AS todo, count(*) FILTER (WHERE o.geo_state = 'failed')::int AS failed,
                 count(*) FILTER (WHERE o.geo_state IS NULL AND coalesce(o.street, '') = '' AND coalesce(o.city, '') = '')::int AS "noAddress"
          FROM work_orders o WHERE o.active AND o.lat IS NULL AND coalesce(o.company_id, ${user.companyId}) = ANY (${companies}) AND (${project}::int IS NULL OR o.project_id = ${project})`)).rows as Row[])
      : [{ todo: 0, failed: 0, noAddress: 0 }];
    return { projects: p, orders: o };
  }

  @Post('geocode')
  @HttpCode(200)
  async geocode(@CurrentUser() user: UserContext, @Body() body: unknown) {
    requireModule('map');
    const mayProjects = has(user, 'project.write');
    const mayOrders = has(user, 'work_order.write');
    if (!mayProjects && !mayOrders) throw new ForbiddenException('Keine Berechtigung');
    const r = GEOCODE.safeParse(body ?? {});
    const retry = r.success && !!r.data.retryFailed;
    const companies = sql.raw(`ARRAY[${user.companyIds.map(Number).join(',')}]::int[]`);
    if (retry) {
      if (mayProjects) await db.execute(sql`UPDATE projects SET geo_state = NULL WHERE geo_state = 'failed' AND coalesce(company_id, ${user.companyId}) = ANY (${companies})`);
      if (mayOrders) await db.execute(sql`UPDATE work_orders SET geo_state = NULL WHERE geo_state = 'failed' AND coalesce(company_id, ${user.companyId}) = ANY (${companies})`);
    }
    let ok = 0;
    let failed = 0;
    let left = BATCH;
    const work: { table: 'projects' | 'work_orders'; id: number; query: string }[] = [];
    if (mayProjects) {
      const rows = (await db.execute(sql`
        SELECT p.id, concat_ws(', ', nullif(coalesce(nullif(p.street, ''), CASE WHEN coalesce(p.city, '') = '' THEN pa.street END), ''), nullif(concat_ws(' ', coalesce(nullif(p.zip, ''), CASE WHEN coalesce(p.city, '') = '' THEN pa.zip END), coalesce(nullif(p.city, ''), pa.city)), '')) AS q
        FROM projects p LEFT JOIN partners pa ON pa.id = p.partner_id
        WHERE p.active AND p.lat IS NULL AND p.geo_state IS NULL AND ${HAS_ADDRESS_P} AND coalesce(p.company_id, ${user.companyId}) = ANY (${companies}) ORDER BY p.id LIMIT ${left}`)).rows as Row[];
      for (const x of rows) work.push({ table: 'projects', id: Number(x.id), query: String(x.q) });
      left -= rows.length;
    }
    if (mayOrders && left > 0) {
      const rows = (await db.execute(sql`
        SELECT o.id, concat_ws(', ', nullif(o.street, ''), nullif(concat_ws(' ', o.zip, o.city), '')) AS q FROM work_orders o
        WHERE o.active AND o.lat IS NULL AND o.geo_state IS NULL AND (coalesce(o.street, '') <> '' OR coalesce(o.city, '') <> '') AND coalesce(o.company_id, ${user.companyId}) = ANY (${companies}) ORDER BY o.id LIMIT ${left}`)).rows as Row[];
      for (const x of rows) work.push({ table: 'work_orders', id: Number(x.id), query: String(x.q) });
    }
    for (const w of work) {
      const hit = await lookup(w.query);
      const t = sql.raw(w.table);
      if (hit) {
        await db.execute(sql`UPDATE ${t} SET lat = ${hit.lat.toFixed(6)}, lng = ${hit.lng.toFixed(6)}, geo_state = 'ok' WHERE id = ${w.id}`);
        ok++;
      } else {
        await db.execute(sql`UPDATE ${t} SET geo_state = 'failed' WHERE id = ${w.id}`);
        failed++;
      }
    }
    const missing = await this.missing(user, mayProjects, mayOrders, null);
    const remaining = Number((missing.projects as Row).todo) + Number((missing.orders as Row).todo);
    return { ok, failed, remaining, message: `${ok} Adressen gefunden${failed ? `, ${failed} nicht gefunden` : ''}${remaining ? ` – noch ${remaining} offen` : ''}` };
  }
}

/** Projekt hat eine Adresse: eigene oder die des Auftraggebers */
const HAS_ADDRESS_P = sql`(coalesce(p.street, '') <> '' OR coalesce(p.city, '') <> '' OR coalesce(pa.street, '') <> '' OR coalesce(pa.city, '') <> '')`;
