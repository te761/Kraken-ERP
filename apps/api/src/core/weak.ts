/**
 * Zugangsdaten aus der Beispieldatei oder zu kurz: In Produktion startet Kraken damit nicht.
 * `.env.example` enthält absichtlich „bitte-aendern“, damit niemand vergisst, Werte zu setzen – bisher blieb das
 * folgenlos, außer bei JWT_SECRET. Mit ALLOW_WEAK_SECRETS=1 lässt sich das für einen Test ausdrücklich abschalten.
 */

const PLACEHOLDER = /bitte-?aendern|bitte-?ändern|change-?me|changeit|dev-secret|admin-?1234|admin-?123\b|^(password|passwort|erp|admin|root|test|secret|geheim|kraken)\d*$/i;

/** Problem mit einem Wert, sonst null */
export function weakSecretProblem(value: string | undefined | null, min: number): string | null {
  const v = value ?? '';
  if (!v) return 'ist leer';
  if (PLACEHOLDER.test(v)) return 'ist der Beispielwert aus .env.example (oder ein bekanntes Standardpasswort)';
  if (v.length < min) return `ist zu kurz (mindestens ${min} Zeichen)`;
  if (new Set(v).size < 5) return 'besteht fast nur aus gleichen Zeichen';
  return null;
}

export const weakAllowed = (env: NodeJS.ProcessEnv = process.env) => env.ALLOW_WEAK_SECRETS === '1';

/** Passwort aus einer Datenbank-URL (postgres://nutzer:passwort@host/db) */
export function passwordOfUrl(url: string): string | null {
  try {
    return decodeURIComponent(new URL(url).password) || null;
  } catch {
    return null;
  }
}

/**
 * Probleme der Umgebung. `jwt`: wird bei jedem Start geprüft (das galt schon immer). `stored`: Schlüssel und Datenbank-Passwort –
 * ein Wechsel bei laufendem Betrieb ist aufwendig (gespeicherte Geheimnisse müssten neu eingegeben werden), deshalb bricht
 * Kraken nur beim ersten Start einer leeren Datenbank ab und warnt sonst im Protokoll.
 */
export function productionSecretProblems(env: NodeJS.ProcessEnv): { jwt: string[]; stored: string[] } {
  const jwt: string[] = [];
  const stored: string[] = [];
  const check = (into: string[], name: string, value: string | undefined, min: number, optional = false) => {
    if (optional && !value) return;
    const p = weakSecretProblem(value, min);
    if (p) into.push(`${name} ${p}`);
  };
  check(jwt, 'JWT_SECRET', env.JWT_SECRET, 32);
  check(stored, 'SECRET_KEY', env.SECRET_KEY, 32, true);
  const dbPw = passwordOfUrl(env.DATABASE_URL ?? '');
  if (dbPw !== null) check(stored, 'Das Datenbank-Passwort (POSTGRES_PASSWORD)', dbPw, 12);
  return { jwt, stored };
}
