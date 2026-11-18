import { productionSecretProblems, weakAllowed } from './core/weak';

function env(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v === undefined || v === '') {
    if (fallback === undefined) throw new Error(`Umgebungsvariable ${name} fehlt`);
    return fallback;
  }
  return v;
}

const DEV_SECRET = 'dev-secret-bitte-in-produktion-aendern';

export const config = {
  port: Number(env('PORT', '3000')),
  databaseUrl: env('DATABASE_URL', 'postgres://erp:erp@localhost:5432/erp'),
  jwtSecret: env('JWT_SECRET', DEV_SECRET),
  /** Gültigkeit eines Logins in Stunden. */
  sessionHours: Number(env('SESSION_HOURS', '12')),
  migrateOnStart: env('MIGRATE_ON_START', 'true') === 'true',
  seed: {
    companyName: env('COMPANY_NAME', 'Mein Unternehmen GmbH'),
    adminLogin: env('ADMIN_LOGIN', 'admin@example.com'),
    adminPassword: env('ADMIN_PASSWORD', 'admin1234'),
  },
  isProduction: env('NODE_ENV', 'development') === 'production',
};

if (config.isProduction) {
  // JWT_SECRET wird bei jedem Start geprüft; Schlüssel und Datenbank-Passwort beim ersten Start (siehe db/seed.ts)
  const { jwt } = productionSecretProblems(process.env);
  if (jwt.length && !weakAllowed()) {
    throw new Error(`Unsichere Zugangsdaten in Produktion – bitte in .env setzen (siehe .env.example):\n- ${jwt.join('\n- ')}\n(Nur für einen Test: ALLOW_WEAK_SECRETS=1)`);
  }
  if (jwt.length) console.warn(`[Kraken] ALLOW_WEAK_SECRETS=1: unsichere Zugangsdaten werden akzeptiert (${jwt.join('; ')})`);
}
