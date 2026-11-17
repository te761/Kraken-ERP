/**
 * Mindestabstand zwischen zwei Mahnstufen. Jedes Schreiben setzt eine Zahlungsfrist (7 Tage); die nächste Stufe
 * kommt erst, wenn diese Frist abgelaufen ist – sonst ließen sich Erinnerung, Mahnung und letzte Mahnung am selben
 * Tag erzeugen und die Mahngebühren verlangen, bevor die Frist der Vorstufe um ist.
 * Einstellbar mit DUNNING_GAP_DAYS (Standard 7, 0 = keine Sperre).
 */

export const dunningGapDays = (env: NodeJS.ProcessEnv = process.env) => {
  const n = Number(env.DUNNING_GAP_DAYS ?? 7);
  return Number.isInteger(n) && n >= 0 && n <= 90 ? n : 7;
};

const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** Frühester Tag der nächsten Mahnstufe; null = sofort möglich (noch nie gemahnt oder keine Sperre) */
export function nextDunningOn(dunnedAt: string | null | undefined, gapDays = dunningGapDays()): string | null {
  if (!dunnedAt || gapDays <= 0) return null;
  return addDays(dunnedAt.slice(0, 10), gapDays);
}

/** Meldung, wenn die nächste Stufe noch nicht erlaubt ist, sonst null */
export function dunningTooSoon(dunnedAt: string | null | undefined, today: string, gapDays = dunningGapDays()): string | null {
  const on = nextDunningOn(dunnedAt, gapDays);
  if (!on || today >= on) return null;
  const [y, m, d] = on.split('-');
  return `Die Frist des letzten Schreibens läuft noch – die nächste Mahnstufe ist ab dem ${d}.${m}.${y} möglich (Abstand ${gapDays} Tage)`;
}
