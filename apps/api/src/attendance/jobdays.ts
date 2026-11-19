/** Reine Datumsrechnung der regelmäßigen Aufgaben (ohne Datenbank, testbar). */
const MAX_BACKFILL_DAYS = 31;

/** Tage für „keine Anwesenheit“: ab dem Tag des letzten Laufs (höchstens 31 zurück) bis gestern. */
export function missingDays(lastDay: string | null, today: string): string[] {
  const t = new Date(`${today}T12:00:00Z`);
  const add = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000).toISOString().slice(0, 10);
  const yesterday = add(t, -1);
  const earliest = add(t, -MAX_BACKFILL_DAYS);
  // Der letzte Lauf hat „gestern“ von damals markiert – heute von damals kann noch offen gewesen sein
  let from = lastDay ? lastDay : yesterday;
  if (from < earliest) from = earliest;
  const out: string[] = [];
  for (let d = new Date(`${from}T12:00:00Z`); d.toISOString().slice(0, 10) <= yesterday; d = new Date(d.getTime() + 86_400_000)) out.push(d.toISOString().slice(0, 10));
  return out;
}
