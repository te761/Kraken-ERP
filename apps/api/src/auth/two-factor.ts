/**
 * Zwei-Faktor-Anmeldung: Einrichten, Prüfen, Wiederherstellungscodes, Pflicht je Rolle.
 *
 * Gilt für die Anmeldung mit Passwort (Kraken-Passwort oder Verzeichnisdienst/LDAP). Bei Microsoft & Co. (OIDC) prüft der Anbieter
 * den zweiten Faktor – dort lässt sich hier nichts einrichten. API-Schlüssel (Node-RED-Dienst) sind nicht betroffen.
 *
 * Einrichten: neues Geheimnis als „in Einrichtung“ speichern, die App liest es per QR-Code, der erste richtige Code schaltet es
 * scharf (ein bisheriges Gerät gilt bis dahin weiter) und erzeugt 10 Wiederherstellungscodes. Jeder Code gilt nur einmal
 * (`totp_last_step`), Wiederherstellungscodes werden beim Benutzen gelöscht – beides atomar in der Datenbank.
 */
import { and, eq, sql } from 'drizzle-orm';
import { UserError } from '../core/errors';
import { decryptSecret, encryptSecret } from '../core/secrets';
import { db } from '../db/client';
import { companies, roles, userRoles, users } from '../db/schema';
import { hashRecovery, matchStep, newRecoveryCodes, newSecret, normalizeRecovery, otpauthUri, totpInput } from './totp';

type User = typeof users.$inferSelect;

/** Verlangt eine aktive Rolle des Benutzers den zweiten Faktor? */
export async function twoFactorRequired(userId: number): Promise<boolean> {
  const [r] = await db
    .select({ id: roles.id })
    .from(userRoles)
    .innerJoin(roles, eq(roles.id, userRoles.roleId))
    .where(and(eq(userRoles.userId, userId), eq(roles.active, true), eq(roles.requireTwoFactor, true)))
    .limit(1);
  return !!r;
}

/** Name in der Authenticator-App: „Kraken (Firma)“ und der Login */
async function issuerOf(u: User) {
  const [c] = await db.select({ name: companies.name }).from(companies).where(eq(companies.id, u.companyId));
  return c?.name ? `Kraken (${c.name})` : 'Kraken';
}

/**
 * Gerät einrichten: neues Geheimnis „in Einrichtung“. `reuse`: ein schon angefangenes weiterverwenden (Anmeldung mit Pflicht –
 * die Seite darf neu laden, ohne dass der gescannte QR-Code ungültig wird).
 */
export async function startSetup(u: User, reuse = false) {
  let secret = reuse && u.totpPendingEnc ? safeDecrypt(u.totpPendingEnc) : null;
  if (!secret) {
    secret = newSecret();
    await db.update(users).set({ totpPendingEnc: encryptSecret(secret) }).where(eq(users.id, u.id));
  }
  const issuer = await issuerOf(u);
  return { secret, uri: otpauthUri(issuer, u.login, secret), issuer, account: u.login };
}

function safeDecrypt(enc: string | null): string | null {
  try {
    return decryptSecret(enc);
  } catch {
    return null; // Schlüssel geändert: neu einrichten lassen
  }
}

/** Einrichtung abschließen: Code passt zum neuen Geheimnis → scharf schalten, neue Wiederherstellungscodes. null = Code falsch. */
export async function finishSetup(u: User, code: string): Promise<{ recoveryCodes: string[] } | null> {
  const secret = safeDecrypt(u.totpPendingEnc);
  if (!secret) throw new UserError('Keine Einrichtung begonnen – bitte neu starten', 409);
  const c = totpInput(code);
  const step = c ? matchStep(secret, c) : null;
  if (step == null) return null;
  const { codes, hashes } = newRecoveryCodes();
  const [done] = await db
    .update(users)
    .set({ totpSecretEnc: u.totpPendingEnc, totpPendingEnc: null, totpEnabledAt: new Date(), totpLastStep: step, totpRecovery: hashes })
    // nur, wenn inzwischen niemand ein anderes Gerät angefangen hat
    .where(and(eq(users.id, u.id), eq(users.totpPendingEnc, u.totpPendingEnc!)))
    .returning({ id: users.id });
  if (!done) throw new UserError('Die Einrichtung wurde inzwischen neu gestartet – bitte den neuen QR-Code verwenden', 409);
  return { recoveryCodes: codes };
}

/**
 * Code bei der Anmeldung (oder für Änderungen am zweiten Faktor) prüfen: sechsstelliger Code aus der App oder ein
 * Wiederherstellungscode. Benutzte Codes gelten danach nicht mehr. null = falsch.
 */
export async function checkSecondFactor(u: User, raw: string): Promise<{ kind: 'totp' | 'recovery'; recoveryLeft: number } | null> {
  if (!u.totpEnabledAt) return null;
  if (totpInput(raw)) return checkAppCode(u, raw);
  if (!normalizeRecovery(raw)) return null;
  const h = hashRecovery(raw);
  const [ok] = await db
    .update(users)
    .set({ totpRecovery: sql`array_remove(${users.totpRecovery}, ${h})` })
    .where(and(eq(users.id, u.id), sql`${h} = ANY (${users.totpRecovery})`))
    .returning({ left: sql<number>`coalesce(cardinality(${users.totpRecovery}), 0)` });
  return ok ? { kind: 'recovery', recoveryLeft: Number(ok.left) } : null;
}

/**
 * Nur der sechsstellige Code aus der App, nie ein Wiederherstellungscode – z. B. hinten am Passwort beim Prozess-Editor
 * („Passwort123456“): was aus dem Passwortfeld kommt, wird so nie wie ein Wiederherstellungscode gehasht.
 */
export async function checkAppCode(u: User, raw: string): Promise<{ kind: 'totp'; recoveryLeft: number } | null> {
  if (!u.totpEnabledAt) return null;
  const code = totpInput(raw);
  if (code) {
    const secret = safeDecrypt(u.totpSecretEnc);
    if (!secret) throw new UserError('Der zweite Faktor lässt sich nicht lesen (Schlüssel des Servers geändert?) – bitte einen Wiederherstellungscode verwenden oder die Verwaltung bitten, ihn zurückzusetzen', 409);
    const step = matchStep(secret, code, Date.now(), u.totpLastStep);
    if (step == null) return null;
    // gleichzeitige Anmeldungen mit demselben Code: nur eine gewinnt
    const [ok] = await db
      .update(users)
      .set({ totpLastStep: step })
      .where(and(eq(users.id, u.id), sql`(${users.totpLastStep} IS NULL OR ${users.totpLastStep} < ${step})`))
      .returning({ left: sql<number>`coalesce(cardinality(${users.totpRecovery}), 0)` });
    return ok ? { kind: 'totp', recoveryLeft: Number(ok.left) } : null;
  }
  return null;
}

/** neue Wiederherstellungscodes (die alten gelten nicht mehr) */
export async function renewRecovery(userId: number): Promise<string[]> {
  const { codes, hashes } = newRecoveryCodes();
  await db.update(users).set({ totpRecovery: hashes }).where(eq(users.id, userId));
  return codes;
}

/** zweiten Faktor ausschalten bzw. zurücksetzen (Verwaltung bei verlorenem Handy) */
export async function clearTwoFactor(q: Pick<typeof db, 'update'>, userId: number) {
  await q
    .update(users)
    .set({ totpSecretEnc: null, totpEnabledAt: null, totpPendingEnc: null, totpLastStep: null, totpRecovery: null })
    .where(eq(users.id, userId));
}

/**
 * Hinweis an die Person selbst: Passwort stimmte, Code nicht – wer das nicht war, kennt jetzt jemand das Passwort.
 * Höchstens einer je Viertelstunde (Ratversuche sollen die Glocke nicht fluten); geht nie an eine Vertretung.
 */
export async function warnWrongCode(userId: number) {
  await db.execute(sql`
    SELECT kraken_notify(ARRAY[${userId}::int], 'Falscher Code bei der Anmeldung',
      'Bei einer Anmeldung mit Ihrem Konto stimmte das Passwort, aber nicht der Code aus der Authenticator-App. Waren Sie das nicht, kennt jemand Ihr Passwort: bitte sofort ändern und unter „Anmeldung & Sicherheit“ überall abmelden.',
      '/sicherheit', 'security.code_failed', NULL, NULL)
    WHERE NOT EXISTS (SELECT 1 FROM notifications WHERE user_id = ${userId} AND topic = 'security.code_failed' AND created_at > now() - interval '15 minutes')`);
}

export async function noteRecoveryUsed(userId: number, left: number) {
  await db.execute(sql`
    SELECT kraken_notify(ARRAY[${userId}::int], 'Wiederherstellungscode benutzt',
      ${`Sie haben sich mit einem Wiederherstellungscode angemeldet, es ${left === 1 ? 'ist noch einer' : `sind noch ${left}`} übrig. ${left <= 3 ? 'Bitte unter „Anmeldung & Sicherheit“ neue erzeugen oder die App neu einrichten.' : 'Ist das Handy verloren, bitte die App unter „Anmeldung & Sicherheit“ neu einrichten.'}`},
      '/sicherheit', 'security.recovery_used', NULL, NULL)`);
}
