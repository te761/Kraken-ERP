/**
 * Benachrichtigungen an Kraken-Benutzer senden – für POST /api/notifications (Anbindungen) und die Automatisierungen.
 * Empfänger: Benutzer, Mitarbeiter (deren Benutzerkonto), Logins, Rollen (Name oder Nummer). Benachrichtigt werden nur
 * aktive Benutzer, die eines der Unternehmen des Absenders sehen; jeder so, wie er es eingestellt hat (App und/oder E-Mail).
 */
import { eq, inArray, or, sql } from 'drizzle-orm';
import type { UserContext } from '../core/model';
import { db } from '../db/client';
import { employees, roles, userRoles, users } from '../db/schema';

export interface NotifyInput {
  title: string;
  body?: string | null;
  /** Weg innerhalb von Kraken, z. B. /m/invoice/12 */
  url?: string | null;
  users?: number[];
  employees?: number[];
  logins?: string[];
  roles?: string[];
  roleIds?: number[];
  /** Thema (z. B. „automation.work“: auch an die Vertretung bei Abwesenheit) */
  topic?: string;
  model?: string | null;
  recordId?: number | null;
}

/** Zahlenliste als Postgres-Array-Literal (drizzle würde ein JS-Array in einzelne Parameter auflösen) */
export const intArray = (ids: number[]) => `{${ids.filter((n) => Number.isInteger(n)).join(',')}}`;

/** Benachrichtigen; Rückgabe: Anzahl Empfänger */
export async function sendNotification(user: UserContext, n: NotifyInput): Promise<number> {
  const ids = new Set<number>(n.users ?? []);
  if (n.logins?.length) {
    for (const u of await db.select({ id: users.id }).from(users).where(inArray(sql`lower(${users.login})`, n.logins.map((l) => l.toLowerCase())))) ids.add(u.id);
  }
  if (n.employees?.length) {
    for (const e of await db.select({ id: employees.userId }).from(employees).where(inArray(employees.id, n.employees))) if (e.id) ids.add(e.id);
  }
  if (n.roles?.length || n.roleIds?.length) {
    const rows = await db
      .select({ id: userRoles.userId })
      .from(userRoles)
      .innerJoin(roles, eq(roles.id, userRoles.roleId))
      .where(or(n.roles?.length ? inArray(roles.name, n.roles) : undefined, n.roleIds?.length ? inArray(roles.id, n.roleIds) : undefined));
    for (const u of rows) ids.add(u.id);
  }
  // nur Benutzer, die eines der Unternehmen des Absenders sehen dürfen
  const allowed = ids.size
    ? (
        await db.execute(sql`
          SELECT u.id FROM users u WHERE u.id = ANY(${intArray([...ids])}::int[]) AND u.active
            AND (u.company_id = ANY(${intArray(user.companyIds)}::int[])
                 OR EXISTS (SELECT 1 FROM user_companies uc WHERE uc.user_id = u.id AND uc.company_id = ANY(${intArray(user.companyIds)}::int[])))`)
      ).rows.map((x) => (x as { id: number }).id)
    : [];
  const res = await db.execute(sql`
    SELECT kraken_notify(${intArray(allowed)}::int[], ${n.title}, ${n.body ?? null}, ${n.url ?? null},
                         ${n.topic ?? 'custom'}, ${n.model ?? null}, ${n.recordId ?? null}) AS n`);
  return (res.rows[0] as { n: number }).n;
}
