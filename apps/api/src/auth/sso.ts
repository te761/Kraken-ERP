/**
 * Anmeldung über Verzeichnisdienste.
 *  - OIDC (openid-client, MIT, OpenID-zertifiziert): Microsoft Entra ID, Keycloak, Authentik, Google Workspace …
 *    Ablauf „Authorization Code + PKCE“; Kraken prüft id_token, Aussteller, nonce und state.
 *  - LDAP (ldapts, MIT): Active Directory oder OpenLDAP. Suche mit Dienstkonto, dann Anmeldung als gefundene/r
 *    Benutzer/in mit dem eingegebenen Passwort; Gruppen aus memberOf (AD: auch verschachtelt).
 * Danach wie bei jeder Anmeldung: Kraken-Benutzer finden (Verzeichnis-Kennung, sonst E-Mail bei Benutzern ohne
 * eigenes Passwort) oder anlegen, Rollen und Unternehmen aus den Gruppen setzen, Mitarbeiter über die dienstliche
 * E-Mail verknüpfen. Lokale Benutzer mit Kraken-Passwort (z. B. der Administrator) bleiben unberührt – Notzugang.
 */
import { Logger } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import * as oidc from 'openid-client';
import { Client as LdapClient } from 'ldapts';
import { db, type Tx } from '../db/client';
import { authGroupRoles, authProviders, employees, userCompanies, userRoles, users } from '../db/schema';
import { decryptSecret } from '../core/secrets';
import { UserError } from '../core/errors';

export type Provider = typeof authProviders.$inferSelect;

/** Was ein Verzeichnis über die Person sagt */
export interface Identity {
  externalId: string;
  login: string | null;
  email: string | null;
  name: string | null;
  groups: string[];
}

export const appUrl = () => (process.env.APP_URL || '').replace(/\/$/, '');

const log = new Logger('Anmeldung');

/**
 * Text für die Anmeldeseite (ohne Anmeldung sichtbar): Meldungen, die für Benutzer gedacht sind (UserError), unverändert; alles andere
 * – Fehler der Verzeichnisse und Anbieter mit internen Adressen, Ports, DNs – nur ins Protokoll, dem Benutzer die Ersatzmeldung.
 */
export function publicMessage(e: unknown, fallback: string): string {
  if (e instanceof UserError) return (e.getResponse() as { message?: string }).message ?? fallback;
  log.warn(`${fallback} – ${(e as Error)?.message ?? String(e)}`);
  return fallback;
}

/**
 * E-Mail der Person aus den Ansprüchen. Meldet der Anbieter die Adresse ausdrücklich als ungeprüft (email_verified = false), wird weder
 * „email“ noch der Anmeldename (preferred_username, oft dieselbe Adresse) als E-Mail genommen – nur „upn“ (Entra, vom Verzeichnis vergeben).
 * Die E-Mail verknüpft sonst Konten und prüft die erlaubte Domain.
 */
export function identityEmail(c: Record<string, unknown>, preferredUsername: string | null): string | null {
  const unverified = c.email_verified === false || c.email_verified === 'false';
  const upn = (c.upn as string | undefined) ?? null;
  const e = unverified ? upn : ((c.email as string | undefined) ?? upn ?? (preferredUsername?.includes('@') ? preferredUsername : null));
  return e?.toLowerCase() ?? null;
}

/* ───────────── LDAP ───────────── */

/** RFC 4515: Sonderzeichen im Suchfilter maskieren (kein Einschleusen von Filtern über den Anmeldenamen) */
export const ldapEscape = (v: string) => v.replace(/[\\*()\0]/g, (c) => `\\${c.charCodeAt(0).toString(16).padStart(2, '0')}`);

const AD_FILTER = '(&(objectCategory=person)(objectClass=user)(!(userAccountControl:1.2.840.113556.1.4.803:=2))(|(sAMAccountName={{login}})(userPrincipalName={{login}})(mail={{login}})))';
const OPENLDAP_FILTER = '(&(|(objectClass=inetOrgPerson)(objectClass=person))(|(uid={{login}})(mail={{login}})))';
export const defaultFilter = (p: Pick<Provider, 'directory'>) => (p.directory === 'openldap' ? OPENLDAP_FILTER : AD_FILTER);

function ldapClient(p: Provider) {
  // ldapts baut mit tlsOptions immer TLS auf – also nur bei ldaps:// (ldap:// + STARTTLS: startTLS unten)
  const tls = p.url!.startsWith('ldaps://') ? { tlsOptions: { rejectUnauthorized: p.tlsVerify } } : {};
  return new LdapClient({ url: p.url!, timeout: 8000, connectTimeout: 5000, ...tls });
}

async function open(p: Provider) {
  const warn = ldapTransportWarnings(p);
  if (warn.length && !warnedPlain.has(p.id)) {
    warnedPlain.add(p.id);
    log.warn(`LDAP-Dienst „${p.name}“: ${warn[0]}`);
  }
  const c = ldapClient(p);
  if (p.startTls) await c.startTLS({ rejectUnauthorized: p.tlsVerify });
  if (p.bindDn) await c.bind(p.bindDn, decryptSecret(p.bindPasswordEnc) ?? '');
  return c;
}

const first = (v: unknown): string | null => {
  const x = Array.isArray(v) ? v[0] : v;
  if (x == null) return null;
  return Buffer.isBuffer(x) ? x.toString('utf8') : String(x);
};
const all = (v: unknown): string[] => (v == null ? [] : (Array.isArray(v) ? v : [v]).map((x) => (Buffer.isBuffer(x) ? x.toString('utf8') : String(x))));

/** AD objectGUID (Bytes) → übliche Schreibweise */
function guid(b: Buffer) {
  const h = b.toString('hex');
  const r = (s: string) => s.match(/../g)!.reverse().join('');
  return `${r(h.slice(0, 8))}-${r(h.slice(8, 12))}-${r(h.slice(12, 16))}-${h.slice(16, 20)}-${h.slice(20)}`;
}

async function findLdapUser(c: LdapClient, p: Provider, login: string) {
  const filter = (p.userFilter || defaultFilter(p)).replaceAll('{{login}}', ldapEscape(login));
  const { searchEntries } = await c.search(p.baseDn!, {
    scope: 'sub',
    filter,
    sizeLimit: 2,
    attributes: ['dn', 'objectGUID', 'entryUUID', 'sAMAccountName', 'uid', 'userPrincipalName', 'mail', 'displayName', 'cn', 'givenName', 'sn', 'memberOf'],
    explicitBufferAttributes: ['objectGUID'],
  });
  return searchEntries;
}

/** Anmeldung prüfen. null = Person unbekannt oder Passwort falsch (ohne zu verraten, was davon). */
export async function ldapAuthenticate(p: Provider, login: string, password: string): Promise<Identity | null> {
  // leeres Passwort wäre bei LDAP eine „anonyme“ Anmeldung, die immer gelingt
  if (!password || !login) return null;
  const c = await open(p);
  try {
    const found = await findLdapUser(c, p, login);
    if (found.length !== 1) return null;
    // Attributnamen ohne Groß/Klein (Server liefern sie unterschiedlich)
    const e = Object.fromEntries(Object.entries(found[0]).map(([k, v]) => [k.toLowerCase(), v])) as Record<string, unknown> & { dn: string };
    const userClient = ldapClient(p);
    try {
      if (p.startTls) await userClient.startTLS({ rejectUnauthorized: p.tlsVerify });
      await userClient.bind(e.dn, password);
    } catch {
      return null;
    } finally {
      await userClient.unbind().catch(() => undefined);
    }
    let groups = all(e.memberof);
    if (p.directory === 'ad' && p.nestedGroups) {
      // AD: alle Gruppen einschließlich verschachtelter (LDAP_MATCHING_RULE_IN_CHAIN)
      const { searchEntries } = await c.search(p.baseDn!, { scope: 'sub', filter: `(member:1.2.840.113556.1.4.1941:=${ldapEscape(e.dn)})`, attributes: ['dn'], sizeLimit: 1000 });
      groups = [...new Set([...groups, ...searchEntries.map((g) => g.dn)])];
    }
    const g = e.objectguid;
    const id = Buffer.isBuffer(g) && g.length === 16 ? guid(g) : first(e.entryuuid) ?? e.dn;
    const name = first(e.displayname) ?? ([first(e.givenname), first(e.sn)].filter(Boolean).join(' ') || first(e.cn));
    return { externalId: id, login: first(e.samaccountname) ?? first(e.uid), email: first(e.mail)?.toLowerCase() ?? first(e.userprincipalname)?.toLowerCase() ?? null, name, groups };
  } finally {
    await c.unbind().catch(() => undefined);
  }
}

/** Verbindung und Dienstkonto prüfen; optional eine Person nachschlagen (ohne Passwort) */
/** Hinweise zur Transportsicherheit (Issue #12): Passwörter der Benutzer gehen beim Anmelden an den Verzeichnisdienst */
export function ldapTransportWarnings(p: Pick<Provider, 'url' | 'startTls' | 'tlsVerify'>): string[] {
  const out: string[] = [];
  const plain = !!p.url && p.url.trim().toLowerCase().startsWith('ldap://') && !p.startTls;
  if (plain) out.push('Unverschlüsselte Verbindung: ldap:// ohne STARTTLS überträgt die Passwörter der Benutzer im Klartext – ldaps:// oder STARTTLS verwenden');
  else if (!p.tlsVerify) out.push('Das Zertifikat des Servers wird nicht geprüft – Passwörter könnten an einen falschen Server gehen (nur zum Testen ausschalten)');
  return out;
}
const warnedPlain = new Set<number>();

export async function ldapTest(p: Provider, login?: string) {
  const c = await open(p);
  try {
    if (!login) {
      const { searchEntries } = await c.search(p.baseDn!, { scope: 'sub', filter: (p.userFilter || defaultFilter(p)).replaceAll('{{login}}', '*'), attributes: ['dn'], sizeLimit: 5 }).catch((e: Error) => {
        // Größenbeschränkung erreicht = es gibt Personen
        if (/size ?limit/i.test(e.message)) return { searchEntries: [{}, {}, {}, {}, {}] };
        throw e;
      });
      return `Verbindung und Dienstkonto in Ordnung – ${searchEntries.length >= 5 ? 'mindestens 5' : searchEntries.length} Personen gefunden`;
    }
    const found = await findLdapUser(c, p, login);
    if (!found.length) return `Verbindung in Ordnung, aber „${login}“ nicht gefunden (Suchfilter prüfen)`;
    if (found.length > 1) return `„${login}“ ist nicht eindeutig – Suchfilter enger fassen`;
    const mo = Object.entries(found[0]).find(([k]) => k.toLowerCase() === 'memberof')?.[1];
    return `Gefunden: ${found[0].dn}; Gruppen: ${all(mo).join('; ') || 'keine direkten'}`;
  } finally {
    await c.unbind().catch(() => undefined);
  }
}

/* ───────────── OIDC ───────────── */

const configs = new Map<number, { at: number; config: oidc.Configuration; key: string }>();
const insecure = (issuer: string) => /^http:\/\/(localhost|127\.0\.0\.1)(:|\/)/.test(issuer);

async function oidcConfig(p: Provider) {
  const key = `${p.issuer}|${p.clientId}|${p.clientSecretEnc}|${p.updatedAt?.toISOString()}`;
  const c = configs.get(p.id);
  if (c && c.key === key && c.at > Date.now() - 3600_000) return c.config;
  const secret = decryptSecret(p.clientSecretEnc);
  const config = await oidc.discovery(
    new URL(p.issuer!),
    p.clientId!,
    secret ? { client_secret: secret } : { token_endpoint_auth_method: 'none' },
    secret ? oidc.ClientSecretPost(secret) : oidc.None(),
    insecure(p.issuer!) ? { execute: [oidc.allowInsecureRequests] } : undefined,
  );
  configs.set(p.id, { at: Date.now(), config, key });
  return config;
}

/** offene Anmeldungen (state → PKCE und nonce), 10 Minuten gültig */
type Pending = { providerId: number; verifier: string; nonce: string; until: number };
const pending = new Map<string, Pending>();
/** Die Adresse zum Start der Anmeldung ist öffentlich: ohne Obergrenze könnte jeder den Speicher füllen */
export const MAX_PENDING_LOGINS = 5000;

/** offene Anmeldung merken; abgelaufene entfernen, bei Überschreitung der Obergrenze die ältesten */
export function rememberPending(map: Map<string, Pending>, state: string, entry: Pending, max = MAX_PENDING_LOGINS, now = Date.now()) {
  for (const [k, v] of map) if (v.until < now) map.delete(k);
  while (map.size >= max) map.delete(map.keys().next().value as string);
  map.set(state, entry);
}
export const callbackUrl = () => `${appUrl()}/api/auth/oidc/callback`;

export async function oidcStart(p: Provider) {
  if (!appUrl()) throw new UserError('APP_URL ist nicht gesetzt – die Rückkehr-Adresse für die Anmeldung fehlt', 500);
  const config = await oidcConfig(p);
  const verifier = oidc.randomPKCECodeVerifier();
  const state = randomBytes(24).toString('base64url');
  const nonce = randomBytes(24).toString('base64url');
  rememberPending(pending, state, { providerId: p.id, verifier, nonce, until: Date.now() + 600_000 });
  return oidc
    .buildAuthorizationUrl(config, {
      redirect_uri: callbackUrl(),
      scope: p.scopes,
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      code_challenge_method: 'S256',
      state,
      nonce,
    })
    .toString();
}

export async function oidcFinish(currentUrl: URL): Promise<{ provider: Provider; identity: Identity }> {
  const state = currentUrl.searchParams.get('state') ?? '';
  const err = currentUrl.searchParams.get('error_description') ?? currentUrl.searchParams.get('error');
  if (err) throw new UserError(`Anmeldung abgelehnt: ${err}`, 401);
  const st = pending.get(state);
  pending.delete(state);
  if (!st || st.until < Date.now()) throw new UserError('Die Anmeldung ist abgelaufen – bitte noch einmal', 401);
  const [p] = await db.select().from(authProviders).where(and(eq(authProviders.id, st.providerId), eq(authProviders.active, true)));
  if (!p) throw new UserError('Anmeldedienst nicht mehr aktiv', 401);
  const config = await oidcConfig(p);
  // Rückkehr-Adresse muss genau der registrierten entsprechen (hinter dem Proxy sieht Kraken nur den Pfad)
  const url = new URL(callbackUrl());
  url.search = currentUrl.search;
  const tokens = await oidc.authorizationCodeGrant(config, url, { pkceCodeVerifier: st.verifier, expectedState: state, expectedNonce: st.nonce, idTokenExpected: true });
  const claims = tokens.claims()!;
  let info: Record<string, unknown> = {};
  if (!claims.email || !claims.name) info = (await oidc.fetchUserInfo(config, tokens.access_token, claims.sub).catch(() => ({}))) as Record<string, unknown>;
  const c = { ...info, ...claims } as Record<string, unknown>;
  const raw = c[p.groupsClaim];
  let groups = Array.isArray(raw) ? raw.map(String) : typeof raw === 'string' ? [raw] : [];
  const pu = typeof c.preferred_username === 'string' ? c.preferred_username : null;
  if (p.vendor === 'entra') {
    // zu viele Gruppen für das Token („overage“): Microsoft lässt groups weg und verweist auf Graph
    const overage = !!(c._claim_names as Record<string, unknown> | undefined)?.groups || c.hasgroups === true || c.hasgroups === 'true';
    if (p.graphGroupNames) groups = await graphGroupsWithNames(tokens.access_token);
    else if (overage) groups = await graphGroupIds(tokens.access_token);
  }
  return {
    provider: p,
    identity: {
      // Entra: Objekt-ID (oid) – gleich in allen Anwendungen, damit lässt sich die Person später in Graph nachschlagen
      externalId: String(p.vendor === 'entra' && c.oid ? c.oid : claims.sub),
      login: pu,
      // Entra liefert die E-Mail nur als optionalen Anspruch; sonst ist der Anmeldename (UPN) die Adresse
      email: identityEmail(c, pu),
      name: (c.name as string) ?? ([c.given_name, c.family_name].filter(Boolean).join(' ') || null),
      groups,
    },
  };
}

/* ───────────── Microsoft Graph (Entra ID) ───────────── */

const graph = () => (process.env.GRAPH_URL || 'https://graph.microsoft.com').replace(/\/$/, '');

async function graphCall<T>(token: string, path: string, init: { method?: string; body?: unknown } = {}, need = ''): Promise<{ status: number; data: T }> {
  const r = await fetch(`${graph()}/v1.0${path}`, {
    method: init.method ?? 'GET',
    headers: { authorization: `Bearer ${token}`, ...(init.body ? { 'content-type': 'application/json' } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  if (r.status === 401 || r.status === 403)
    throw new UserError(`Microsoft Graph verweigert den Zugriff${need ? ` – in der App-Registrierung fehlt die Berechtigung ${need} (mit Administratorzustimmung)` : ''}`, 403);
  return { status: r.status, data: r.status === 204 ? (null as T) : ((await r.json().catch(() => null)) as T) };
}

/** alle Gruppen-IDs der Person, auch verschachtelt (delegiert, User.Read genügt) */
async function graphGroupIds(token: string) {
  const r = await graphCall<{ value: string[] }>(token, '/me/getMemberObjects', { method: 'POST', body: { securityEnabledOnly: false } }, 'User.Read');
  return r.data?.value ?? [];
}

/** Gruppen mit ID und Anzeigename (GroupMember.Read.All), damit man in Kraken Namen zuordnen kann */
async function graphGroupsWithNames(token: string) {
  const out: string[] = [];
  let next: string | null = '/me/transitiveMemberOf/microsoft.graph.group?$select=id,displayName&$top=999';
  for (let i = 0; next && i < 20; i++) {
    const r: { status: number; data: { value: { id: string; displayName?: string }[]; '@odata.nextLink'?: string } } = await graphCall(token, next, {}, 'GroupMember.Read.All');
    for (const g of r.data?.value ?? []) out.push(g.id, ...(g.displayName ? [g.displayName] : []));
    const link = r.data?.['@odata.nextLink'];
    next = link ? link.slice(link.indexOf('/v1.0') + 5) : null;
  }
  return out;
}

/**
 * Abgleich mit Entra ID (App-Berechtigung User.Read.All): verknüpfte Benutzer, die im Verzeichnis deaktiviert oder
 * gelöscht sind, in Kraken sperren. q = laufende Transaktion (Aktion am Datensatz hält dessen Zeile gesperrt). Gesperrt wird nur bei eindeutiger Antwort (404 oder accountEnabled = false).
 */
export async function syncEntraUsers(p: Provider, q: Tx = db) {
  if (p.kind !== 'oidc' || p.vendor !== 'entra') throw new UserError('Abgleich gibt es nur für Microsoft Entra ID', 400);
  const config = await oidcConfig(p);
  let token: string;
  try {
    token = (await oidc.clientCredentialsGrant(config, { scope: `${graph()}/.default` })).access_token;
  } catch (e) {
    throw new UserError(`Kein Zugriff auf Microsoft Graph: ${(e as Error).message} – Client-Geheimnis und App-Berechtigung User.Read.All prüfen`, 400);
  }
  const linked = await q
    .select({ id: users.id, name: users.name, oid: users.externalId })
    .from(users)
    .where(and(eq(users.authProviderId, p.id), eq(users.active, true), sql`${users.externalId} IS NOT NULL`));
  const locked: string[] = [];
  for (const u of linked) {
    const r = await graphCall<{ accountEnabled?: boolean }>(token, `/users/${encodeURIComponent(u.oid!)}?$select=id,accountEnabled`, {}, 'User.Read.All (Anwendung)');
    if (r.status === 404 || (r.status === 200 && r.data?.accountEnabled === false)) {
      await q.update(users).set({ active: false, updatedAt: new Date() }).where(eq(users.id, u.id));
      locked.push(u.name);
    }
  }
  if (locked.length)
    await q.execute(sql`SELECT kraken_notify(kraken_users_with('user.write', ${p.companyId ?? 1}::int), ${`${locked.length} Zugang/Zugänge gesperrt (${p.name})`},
      ${`Im Verzeichnis deaktiviert oder gelöscht: ${locked.join(', ')}`}, '/m/user', 'user_sync', 'auth_provider', ${p.id})`);
  const result = `${linked.length} Benutzer geprüft, ${locked.length} gesperrt${locked.length ? `: ${locked.join(', ')}` : ''}`;
  await q.update(authProviders).set({ lastSyncAt: new Date(), lastSyncResult: result }).where(eq(authProviders.id, p.id));
  return result;
}

/** täglich: alle Entra-Dienste mit eingeschaltetem Abgleich */
export async function syncAllDirectories() {
  const list = await db.select().from(authProviders).where(and(eq(authProviders.active, true), eq(authProviders.syncUsers, true), eq(authProviders.vendor, 'entra')));
  for (const p of list)
    await syncEntraUsers(p).catch(async (e: Error) => {
      await db.update(authProviders).set({ lastSyncAt: new Date(), lastSyncResult: `Fehler: ${e.message}` }).where(eq(authProviders.id, p.id));
    });
}

/** Abmelden auch beim Anbieter (falls eingestellt und vom Anbieter angeboten) */
export async function endSessionUrl(userId: number) {
  const [row] = await db
    .select({ p: authProviders })
    .from(users)
    .innerJoin(authProviders, eq(authProviders.id, users.authProviderId))
    .where(and(eq(users.id, userId), eq(authProviders.kind, 'oidc'), eq(authProviders.singleLogout, true), eq(authProviders.active, true)));
  if (!row) return null;
  const config = await oidcConfig(row.p).catch(() => null);
  if (!config?.serverMetadata().end_session_endpoint) return null;
  return oidc.buildEndSessionUrl(config, { post_logout_redirect_uri: `${appUrl()}/`, client_id: row.p.clientId! }).toString();
}

export async function oidcTest(p: Provider) {
  configs.delete(p.id);
  const c = await oidcConfig(p);
  const m = c.serverMetadata();
  return `Verbindung in Ordnung – Aussteller ${m.issuer}. Rückkehr-Adresse beim Anbieter eintragen: ${callbackUrl()}`;
}

/* ───────────── Kraken-Benutzer ───────────── */

/** passt eine Verzeichnis-Gruppe zur Zuordnung? DN, CN, Name oder ID, ohne Groß/Klein; „*“ = alle */
export function groupMatches(pattern: string, groups: string[]) {
  const p = pattern.trim().toLowerCase();
  if (p === '*') return true;
  return groups.some((g) => {
    const x = g.toLowerCase();
    return x === p || /^cn=([^,]+)/.exec(x)?.[1] === p;
  });
}

const domainOk = (p: Provider, id: Identity) => {
  if (!p.emailDomains) return true;
  const d = (id.email ?? '').split('@')[1];
  return !!d && p.emailDomains.split(',').includes(d);
};

/**
 * Kraken-Benutzer zur Identität: über die Kennung, sonst über die E-Mail (nur Benutzer ohne eigenes Passwort und
 * noch ohne Verzeichnis), sonst neu anlegen. Rollen/Unternehmen aus den Gruppen.
 */
export async function provisionUser(p: Provider, id: Identity): Promise<number> {
  if (!domainOk(p, id)) throw new UserError(`Anmeldung nur mit E-Mail-Adressen von ${p.emailDomains}`, 403);
  const maps = await db.select().from(authGroupRoles).where(eq(authGroupRoles.providerId, p.id));
  const hit = maps.filter((m) => groupMatches(m.group, id.groups));
  if (p.requireGroup && !hit.some((m) => m.group.trim() !== '*')) throw new UserError('Kein Zugang zu Kraken: Sie sind in keiner freigegebenen Gruppe. Bitte an die IT wenden.', 403);
  return db.transaction(async (tx) => {
    let [u] = await tx.select().from(users).where(and(eq(users.authProviderId, p.id), eq(users.externalId, id.externalId)));
    const email = id.email?.toLowerCase() ?? null;
    if (!u && email) {
      const [byMail] = await tx.select().from(users).where(eq(users.login, email));
      if (byMail) {
        if (byMail.authProviderId && byMail.authProviderId !== p.id) throw new UserError(`${email} meldet sich über einen anderen Anmeldedienst an`, 409);
        if (byMail.passwordHash)
          throw new UserError(`Für ${email} gibt es schon einen Kraken-Benutzer mit eigenem Passwort. Die Verwaltung kann ihn unter Einstellungen › Benutzer auf „${p.name}“ umstellen.`, 409);
        [u] = await tx.update(users).set({ authProviderId: p.id, externalId: id.externalId, updatedAt: new Date() }).where(eq(users.id, byMail.id)).returning();
      }
    }
    if (u && !u.active) throw new UserError('Ihr Kraken-Zugang ist gesperrt', 403);
    if (!u) {
      if (!p.createUsers) throw new UserError('Für Sie gibt es noch keinen Kraken-Zugang. Bitte an die Verwaltung wenden.', 403);
      const login = email ?? `${(id.login ?? id.externalId).toLowerCase().replace(/[^a-z0-9._-]+/g, '.')}@${p.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.local`;
      const companyId = p.companyId ?? hit.find((m) => m.companyId)?.companyId ?? 1;
      [u] = await tx
        .insert(users)
        .values({ login, name: id.name || id.login || login, companyId, authProviderId: p.id, externalId: id.externalId })
        .returning();
    } else if (id.name && id.name !== u.name) {
      await tx.update(users).set({ name: id.name, updatedAt: new Date() }).where(eq(users.id, u.id));
    }
    // Rollen und Unternehmen aus den Gruppen (nur wenn es Zuordnungen gibt – sonst pflegt die Verwaltung von Hand)
    if (p.syncRoles && maps.length) {
      const roleIds = [...new Set(hit.map((m) => m.roleId).filter((x): x is number => !!x))];
      await tx.delete(userRoles).where(eq(userRoles.userId, u.id));
      if (roleIds.length) await tx.insert(userRoles).values(roleIds.map((roleId) => ({ userId: u.id, roleId })));
      const comps = [...new Set(hit.map((m) => m.companyId).filter((x): x is number => !!x))];
      if (comps.length) {
        await tx.delete(userCompanies).where(eq(userCompanies.userId, u.id));
        await tx.insert(userCompanies).values(comps.map((companyId) => ({ userId: u.id, companyId })));
        if (!comps.includes(u.companyId)) await tx.update(users).set({ companyId: comps[0] }).where(eq(users.id, u.id));
      }
    }
    // Mitarbeiter mit dieser dienstlichen E-Mail und noch ohne Zugang verknüpfen
    if (email)
      await tx
        .update(employees)
        .set({ userId: u.id })
        .where(and(isNull(employees.userId), sql`lower(${employees.workEmail}) = ${email}`, eq(employees.active, true)));
    await tx.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, u.id));
    return u.id;
  });
}

/** Anmeldung mit Passwort über LDAP: zuerst der Dienst des Benutzers, sonst alle aktiven LDAP-Dienste (Domain passend) */
export async function ldapLogin(login: string, password: string, known?: typeof users.$inferSelect): Promise<number | null> {
  const list = await db.select().from(authProviders).where(and(eq(authProviders.kind, 'ldap'), eq(authProviders.active, true))).orderBy(asc(authProviders.sequence), asc(authProviders.id));
  const domain = login.includes('@') ? login.split('@')[1] : null;
  const domains = (p: Provider) => (p.emailDomains ?? '').split(',').map((d) => d.trim().toLowerCase()).filter(Boolean);
  // Passwörter nur an den Verzeichnisdienst, zu dem die Person gehört (Issue #12): bei mehreren Diensten nur der mit
  // passender E-Mail-Domain; ein Windows-Anmeldename ohne Domain geht nur an den ersten Dienst (Reihenfolge)
  const tryList = known?.authProviderId
    ? list.filter((p) => p.id === known.authProviderId)
    : list.length <= 1
      ? list.filter((p) => !domain || !domains(p).length || domains(p).includes(domain.toLowerCase()))
      : domain
        ? list.filter((p) => domains(p).includes(domain.toLowerCase()))
        : list.slice(0, 1);
  // eingegebener Login ist die E-Mail eines verknüpften Benutzers: im Verzeichnis mit der Kennung suchen
  for (const p of tryList) {
    let id: Identity | null;
    try {
      id = await ldapAuthenticate(p, login, password);
    } catch (e) {
      // Einzelheiten (Adresse, Port, Fehlertext des Servers) nur ins Protokoll – die Meldung sieht auch, wer nicht angemeldet ist
      log.warn(`LDAP-Dienst „${p.name}“ nicht erreichbar: ${(e as Error).message}`);
      throw new UserError(`Anmeldedienst „${p.name}“ ist gerade nicht erreichbar – bitte später noch einmal versuchen oder die IT fragen`, 503);
    }
    if (!id) continue;
    if (known?.authProviderId && known.externalId && known.externalId !== id.externalId) continue;
    return provisionUser(p, id);
  }
  return null;
}

export async function listLoginProviders() {
  return db
    .select({ id: authProviders.id, name: authProviders.name, kind: authProviders.kind, buttonLabel: authProviders.buttonLabel })
    .from(authProviders)
    .where(eq(authProviders.active, true))
    .orderBy(asc(authProviders.sequence), asc(authProviders.id));
}
