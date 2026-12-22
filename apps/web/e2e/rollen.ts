import { devices } from '@playwright/test';

// iPhone-Maße mit Chromium (der Browser selbst lässt sich je Gruppe nicht wechseln)
const { defaultBrowserType: _browser, ...phone } = devices['iPhone 13'];

/** Demo-Benutzer (apps/api/src/demo/showcase.ts) mit ihren echten Rollen; Büro am Rechner, Baustelle am Handy */
export const ROLES = {
  monteur: { login: 'mehmet.yilmaz@demo.kraken', phone: true },
  kolonnenfuehrung: { login: 'andreas.kowalski@demo.kraken', phone: true },
  disposition: { login: 'tobias.schulte@demo.kraken', phone: false },
  lager: { login: 'werner.krause@demo.kraken', phone: false },
  personal: { login: 'petra.wagner@demo.kraken', phone: false },
} as const;
export type Role = keyof typeof ROLES;

/** Einstellungen des Browsers für diese Person, angemeldet (login.setup.ts legt die Anmeldung ab) */
export const as = (role: Role) => ({ ...(ROLES[role].phone ? phone : {}), storageState: `e2e/.auth/${role}.json` });
