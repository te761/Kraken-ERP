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

if (config.isProduction && (config.jwtSecret === DEV_SECRET || config.jwtSecret.startsWith('bitte-aendern') || config.jwtSecret.length < 32)) {
  throw new Error('JWT_SECRET muss in Produktion gesetzt sein (mindestens 32 Zeichen, nicht der Beispielwert)');
}
