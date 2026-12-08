import {
  Body,
  CanActivate,
  Controller,
  createParamDecorator,
  ExecutionContext,
  Get,
  HttpCode,
  Injectable,
  Param,
  ParseIntPipe,
  Post,
  Req,
  Res,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/client';
import { apiKeys, authVersion, companies, employees, revokedTokens, roles, userCompanies, userRoles, users } from '../db/schema';
import { createHash } from 'node:crypto';
import { UserError } from '../core/errors';
import { UserContext } from '../core/model';
import { hashPassword, needsRehash, verifyDecoy, verifyPassword } from './password';
import { issueToken, verifyClaims, type TokenClaims } from './token';
import { isModuleOn, moduleCodes } from '../core/modules';
import type { Request, Response } from 'express';
import { authProviders } from '../db/schema';
import { appUrl, endSessionUrl, ldapLogin, listLoginProviders, oidcFinish, oidcStart, provisionUser, publicMessage } from './sso';

export const PUBLIC = 'isPublic';
/** Route ohne Anmeldung erreichbar. */
export const Public = () => SetMetadata(PUBLIC, true);

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext): UserContext => {
  return ctx.switchToHttp().getRequest().user;
});

/* ───────────── Zwischenspeicher für Anmeldung und Rechte ─────────────
 * Früher las jede Anfrage Benutzer, gesperrte Sitzungen, Unternehmen und Rollen (4 Abfragen, mit API-Schlüssel 5).
 * Jetzt nur noch den Zähler auth_version (Migration 0149): Auslöser erhöhen ihn in derselben Transaktion wie jede Änderung an
 * Benutzern, Rollen, Zuordnungen, gesperrten Sitzungen und API-Schlüsseln. Weicht er vom gespeicherten Stand ab, wird neu geladen –
 * Rechteänderungen, Abmelden und Archivieren wirken weiterhin bei der nächsten Anfrage, auch über mehrere API-Prozesse hinweg.
 * Den Zähler VOR den Daten lesen: Ändert sich dazwischen etwas, ist der gespeicherte Stand älter als der Zähler und wird beim
 * nächsten Mal verworfen (umgekehrt könnten alte Daten mit neuem Zähler hängen bleiben).
 */
const MAX_CACHED = 10_000;
const contexts = new Map<string, { v: number; ctx: UserContext | null }>();
const keyOwners = new Map<string, { v: number; id: number; userId: number }>();

/** aktueller Stand von Anmeldung und Rechten (eine Zeile, Primärschlüssel) */
export async function authVersionNow(): Promise<number> {
  const [r] = await db.select({ v: authVersion.v }).from(authVersion).where(eq(authVersion.id, 1));
  return r ? Number(r.v) : NaN; // NaN ist mit nichts gleich: ohne Zähler wird nichts aus dem Speicher genommen
}

const remember = <T>(map: Map<string, T>, key: string, value: T) => {
  if (map.size >= MAX_CACHED) map.clear();
  map.set(key, value);
};

/** Kopie: der AuthGuard passt Unternehmen und Herkunft je Anfrage an */
const copyContext = (c: UserContext): UserContext => ({ ...c, companyIds: [...c.companyIds], permissions: new Set(c.permissions) });

/**
 * Benutzer, Unternehmen und Rechte – Rechteänderungen wirken sofort (siehe Zwischenspeicher oben).
 * Mit `session` (Anmeldetoken): abgelehnt, wenn die Sitzung vor „Sitzungen gültig ab“ begann oder abgemeldet wurde.
 * `version`: bereits gelesener Stand von auth_version (spart die Abfrage, wenn der Aufrufer ihn schon hat).
 */
export async function loadUserContext(userId: number, session?: TokenClaims, version?: number): Promise<UserContext | null> {
  const v = version ?? (await authVersionNow());
  const key = `${userId}|${session ? (session.jti ?? `ims:${session.ims}`) : '-'}`;
  const hit = contexts.get(key);
  let ctx: UserContext | null;
  if (hit && hit.v === v) ctx = hit.ctx;
  else {
    ctx = await queryUserContext(userId, session);
    if (Number.isFinite(v)) remember(contexts, key, { v, ctx });
  }
  return ctx && copyContext(ctx);
}

async function queryUserContext(userId: number, session?: TokenClaims): Promise<UserContext | null> {
  const [u] = await db.select().from(users).where(and(eq(users.id, userId), eq(users.active, true)));
  if (!u) return null;
  if (session) {
    if (u.sessionsValidFrom && session.ims < u.sessionsValidFrom.getTime()) return null;
    if (session.jti) {
      const [r] = await db.select({ jti: revokedTokens.jti }).from(revokedTokens).where(eq(revokedTokens.jti, session.jti));
      if (r) return null;
    }
  }
  const comp = await db.select({ id: userCompanies.companyId }).from(userCompanies).where(eq(userCompanies.userId, u.id));
  const roleRows = await db
    .select({ permissions: roles.permissions })
    .from(userRoles)
    .innerJoin(roles, eq(roles.id, userRoles.roleId))
    .where(and(eq(userRoles.userId, u.id), eq(roles.active, true)));
  return {
    id: u.id,
    name: u.name,
    login: u.login,
    companyId: u.companyId,
    companyIds: [...new Set([u.companyId, ...comp.map((c) => c.id)])],
    permissions: new Set(roleRows.flatMap((r) => r.permissions)),
  };
}

/**
 * Unternehmen umschalten (Oberfläche): „X-Kraken-Company“ = aktives Unternehmen (neue Datensätze, DATEV, Briefkopf),
 * „X-Kraken-Companies“ = angezeigte Unternehmen. Beides nur innerhalb der freigeschalteten Unternehmen.
 */
function narrowCompanies(user: UserContext, active: unknown, visible: unknown) {
  const ids = (v: unknown) =>
    String(v ?? '')
      .split(',')
      .map((x) => Number(x.trim()))
      .filter((n) => Number.isInteger(n) && user.companyIds.includes(n));
  user.allCompanyIds = [...user.companyIds];
  const shown = ids(visible);
  if (shown.length) user.companyIds = shown;
  const [act] = ids(active);
  if (act && user.companyIds.includes(act)) user.companyId = act;
  else if (!user.companyIds.includes(user.companyId)) user.companyId = user.companyIds[0];
}

/** „X-Kraken-Source“ (URL-kodiert): lesbar, ohne Steuerzeichen, höchstens 120 Zeichen; sonst null */
export function sourceHeader(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw) return null;
  let s: string;
  try {
    s = decodeURIComponent(raw);
  } catch {
    s = raw;
  }
  s = s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, 120) : null;
}

/** Dienstzugänge (z. B. Node-RED): „Bearer kr_…“; gespeichert ist nur der SHA-256-Wert. */
export const API_KEY_PREFIX = 'kr_';
export const hashApiKey = (key: string) => createHash('sha256').update(key).digest('hex');
const lastUse = new Map<number, number>();

export async function userOfApiKey(key: string, version?: number): Promise<number | null> {
  const v = version ?? (await authVersionNow());
  const hash = hashApiKey(key);
  const hit = keyOwners.get(hash);
  let k: { id: number; userId: number } | undefined = hit && hit.v === v ? hit : undefined;
  if (!k) {
    [k] = await db
      .select({ id: apiKeys.id, userId: apiKeys.userId })
      .from(apiKeys)
      .where(and(eq(apiKeys.keyHash, hash), eq(apiKeys.active, true)));
    // nur gültige Schlüssel merken – sonst füllten erfundene Schlüssel den Speicher
    if (k && Number.isFinite(v)) remember(keyOwners, hash, { v, id: k.id, userId: k.userId });
  }
  if (!k) return null;
  // „Zuletzt benutzt“ höchstens alle fünf Minuten schreiben
  if ((lastUse.get(k.id) ?? 0) < Date.now() - 5 * 60_000) {
    lastUse.set(k.id, Date.now());
    await db.update(apiKeys).set({ lastUsedAt: new Date() }).where(eq(apiKeys.id, k.id));
  }
  return k.userId;
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(PUBLIC, [ctx.getHandler(), ctx.getClass()]);
    if (isPublic) return true;
    const req = ctx.switchToHttp().getRequest();
    const header: string = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    let user: UserContext | null = null;
    // eine Abfrage je Anfrage (Stand von Anmeldung und Rechten), der Rest kommt aus dem Zwischenspeicher
    const version = token ? await authVersionNow() : NaN;
    if (token.startsWith(API_KEY_PREFIX)) {
      const userId = await userOfApiKey(token, version);
      user = userId ? await loadUserContext(userId, undefined, version) : null;
      // Herkunft (Node-RED-Ablauf) nur bei Dienstzugängen übernehmen – angemeldete Personen sind selbst die Herkunft
      if (user) user.source = sourceHeader(req.headers['x-kraken-source']);
    } else if (token) {
      const claims = verifyClaims(token);
      user = claims ? await loadUserContext(claims.sub, claims, version) : null;
      if (user) req.session = claims;
    }
    if (!user) throw new UnauthorizedException({ message: 'Bitte anmelden' });
    narrowCompanies(user, req.headers['x-kraken-company'], req.headers['x-kraken-companies']);
    req.user = user;
    return true;
  }
}

/** Alle Sitzungen eines Benutzers beenden (Token, die vorher ausgestellt wurden, gelten nicht mehr) */
export async function endSessions(userId: number, q: Pick<typeof db, 'update'> = db) {
  await q.update(users).set({ sessionsValidFrom: new Date() }).where(eq(users.id, userId));
}

/** Einfacher Schutz gegen Passwort-Raten: max. 10 Fehlversuche pro Login in 15 Minuten. */
const failures = new Map<string, { count: number; until: number }>();
const WINDOW_MS = 15 * 60 * 1000;
const MAX_PER_LOGIN = 10;
const MAX_PER_IP = 40;

/** abgelaufene Einträge entfernen, damit die Liste bei Angriffen mit vielen Namen nicht wächst */
function prune() {
  if (failures.size < 500) return;
  const now = Date.now();
  for (const [k, v] of failures) if (v.until <= now) failures.delete(k);
  // Notbremse: zu viele aktive Einträge – die ältesten verwerfen
  if (failures.size > 20000) for (const k of [...failures.keys()].slice(0, failures.size - 20000)) failures.delete(k);
}
const blocked = (key: string, max: number) => {
  const f = failures.get(key);
  return !!f && f.until > Date.now() && f.count >= max;
};
const bump = (key: string) => {
  const f = failures.get(key);
  const cur = f && f.until > Date.now() ? f : { count: 0, until: Date.now() + WINDOW_MS };
  failures.set(key, { count: cur.count + 1, until: cur.until });
};

const loginSchema = z.object({ login: z.string().trim().toLowerCase().min(1), password: z.string().min(1) });

@Controller('auth')
export class AuthController {
  @Public()
  @Post('login')
  @HttpCode(200)
  async login(@Body() body: unknown, @Req() req: Request) {
    const { login, password } = loginSchema.parse(body);
    const ipKey = `ip:${req.ip ?? 'unbekannt'}`;
    prune();
    if (blocked(login, MAX_PER_LOGIN) || blocked(ipKey, MAX_PER_IP)) {
      throw new UserError('Zu viele Fehlversuche. Bitte in 15 Minuten erneut versuchen.', 429);
    }
    const fail = () => {
      bump(login);
      bump(ipKey);
      return new UserError('Anmeldename oder Passwort falsch', 401);
    };
    const [u] = await db.select().from(users).where(and(eq(users.login, login), eq(users.active, true)));
    let userId: number | null = null;
    if (u && !u.authProviderId && u.passwordHash) {
      // lokaler Benutzer mit Kraken-Passwort (z. B. Administrator als Notzugang)
      if (await verifyPassword(password, u.passwordHash)) {
        userId = u.id;
        if (needsRehash(u.passwordHash)) await db.update(users).set({ passwordHash: await hashPassword(password) }).where(eq(users.id, u.id));
      }
    } else {
      if (u?.authProviderId) {
        const [p] = await db.select({ kind: authProviders.kind, name: authProviders.name, label: authProviders.buttonLabel }).from(authProviders).where(eq(authProviders.id, u.authProviderId));
        if (p?.kind === 'oidc') throw new UserError(`Bitte über „${p.label || p.name}“ anmelden`, 400);
      }
      // Verzeichnisdienst (Active Directory / LDAP); unbekannte Anmeldenamen ebenso (z. B. Windows-Anmeldename)
      userId = await ldapLogin(login, password, u?.authProviderId ? u : undefined);
      // nichts Kostspieliges geprüft (kein Kraken-Passwort, kein Verzeichnisdienst): gleich lange warten wie bei einem echten Konto
      if (!userId && !u?.authProviderId) await verifyDecoy(password);
    }
    if (!userId) throw fail();
    failures.delete(login);
    await db.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, userId));
    return { token: issueToken(userId), user: await this.describe(userId) };
  }

  /**
   * Abmelden: diese Sitzung gilt ab sofort nicht mehr (auch wenn jemand das Token kopiert hat).
   * `{ everywhere: true }` beendet alle Sitzungen des Benutzers (alle Geräte).
   */
  @Post('logout')
  @HttpCode(200)
  async logout(@CurrentUser() user: UserContext, @Req() req: Request & { session?: TokenClaims }, @Body() body: unknown) {
    const everywhere = !!(body && typeof body === 'object' && (body as { everywhere?: unknown }).everywhere === true);
    const s = req.session;
    if (everywhere) {
      await endSessions(user.id);
    } else if (s?.jti) {
      await db.insert(revokedTokens).values({ jti: s.jti, userId: user.id, expiresAt: new Date(s.exp * 1000) }).onConflictDoNothing();
    } else if (s) {
      // altes Token ohne Kennung: lässt sich nur mit allen Sitzungen beenden
      await endSessions(user.id);
    }
    // abgelaufene Einträge aufräumen (sie gelten ohnehin nicht mehr)
    await db.delete(revokedTokens).where(lt(revokedTokens.expiresAt, new Date()));
    return { ok: true, everywhere };
  }

  /** Abmelden: Adresse, um sich auch beim Anbieter abzumelden (null = nur Kraken) */
  @Get('logout-url')
  async logoutUrl(@CurrentUser() user: UserContext) {
    return { url: await endSessionUrl(user.id) };
  }

  /** Anmeldedienste für die Anmeldeseite (Schaltflächen „Mit Microsoft anmelden“ …) */
  @Public()
  @Get('providers')
  async providers() {
    return (await listLoginProviders()).map((p) => ({ id: p.id, kind: p.kind, label: p.buttonLabel || (p.kind === 'oidc' ? `Mit ${p.name} anmelden` : p.name) }));
  }

  @Public()
  @Get('oidc/:id/start')
  async oidcStart(@Param('id', ParseIntPipe) id: number, @Res() res: Response) {
    const [p] = await db.select().from(authProviders).where(and(eq(authProviders.id, id), eq(authProviders.kind, 'oidc'), eq(authProviders.active, true)));
    if (!p) return res.redirect(`${appUrl()}/#ssoerror=${encodeURIComponent('Anmeldedienst nicht gefunden')}`);
    try {
      res.redirect(await oidcStart(p));
    } catch (e) {
      res.redirect(`${appUrl()}/#ssoerror=${encodeURIComponent(publicMessage(e, 'Anmeldedienst nicht erreichbar – bitte später noch einmal versuchen oder die IT fragen'))}`);
    }
  }

  /** Rückkehr vom Anmeldedienst: Kraken-Sitzung im Adress-Fragment (wird nicht an Server übertragen) */
  @Public()
  @Get('oidc/callback')
  async oidcCallback(@Req() req: Request, @Res() res: Response) {
    try {
      const { provider, identity } = await oidcFinish(new URL(req.originalUrl, 'http://kraken.invalid'));
      const userId = await provisionUser(provider, identity);
      res.redirect(`${appUrl()}/#sso=${issueToken(userId)}`);
    } catch (e) {
      res.redirect(`${appUrl()}/#ssoerror=${encodeURIComponent(publicMessage(e, 'Anmeldung nicht möglich – bitte noch einmal versuchen oder die IT fragen'))}`);
    }
  }

  @Get('me')
  async me(@CurrentUser() user: UserContext) {
    return this.describe(user.id);
  }

  private async describe(userId: number) {
    const ctx = (await loadUserContext(userId))!;
    const comps = await db
      .select({ id: companies.id, name: companies.name })
      .from(companies)
      .where(inArray(companies.id, ctx.companyIds));
    const [emp] = await db.select({ id: employees.id }).from(employees).where(and(eq(employees.userId, ctx.id), eq(employees.active, true))).limit(1);
    return {
      id: ctx.id,
      name: ctx.name,
      login: ctx.login,
      employeeId: emp?.id ?? null,
      companyId: ctx.companyId,
      companies: comps,
      permissions: [...ctx.permissions],
      // eingeschaltete optionale Module (für Seiten ohne eigenes Modell, z. B. Kommen/Gehen in „Mein Tag“)
      modules: moduleCodes().filter(isModuleOn),
    };
  }
}
