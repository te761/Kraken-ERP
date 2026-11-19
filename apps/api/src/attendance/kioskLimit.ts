/**
 * Schutz des Stempel-Kiosks (Issue #4): Der Kiosk-Schlüssel steht auf einem Gerät am Eingang. Wer ihn ausliest, soll
 * weder Ausweisnummern durchprobieren (Namen herausfinden) noch massenhaft Zeiten buchen können.
 *  - unbekannte Ausweise: höchstens `KIOSK_UNKNOWN_PER_MIN` je Minute (Standard 10) je Schlüssel und je Adresse,
 *    danach 5 Minuten gesperrt (429), Warnung im Protokoll, Hinweis an die Administratoren
 *  - alle Buchungen: höchstens `KIOSK_SCANS_PER_MIN` je Minute (Standard 120) – reicht für Schichtwechsel und das
 *    Nachsenden gemerkter Buchungen (der Kiosk versucht es nach einer Minute weiter)
 * Gezählt wird im Speicher der API (eine Instanz); ein Neustart setzt die Zähler zurück.
 */
const WINDOW_MS = 60_000;
export const LOCK_MS = 5 * 60_000;

export function kioskLimits(env: Record<string, string | undefined> = process.env) {
  const read = (v: string | undefined, d: number) => {
    const n = Number(v);
    return v !== undefined && v.trim() !== '' && Number.isInteger(n) && n > 0 ? n : d;
  };
  return { unknownPerMin: read(env.KIOSK_UNKNOWN_PER_MIN, 10), scansPerMin: read(env.KIOSK_SCANS_PER_MIN, 120) };
}

/** Wie weit Stempelungen zurückliegen dürfen (Nachsenden ohne Netz): `ATTENDANCE_BACKDATE_HOURS`, Standard 72, höchstens 168 */
export function backdateHours(env: Record<string, string | undefined> = process.env) {
  const n = Number(env.ATTENDANCE_BACKDATE_HOURS);
  return env.ATTENDANCE_BACKDATE_HOURS && Number.isInteger(n) && n > 0 ? Math.min(n, 168) : 72;
}

export class KioskLimiter {
  private hits = new Map<string, number[]>();
  private unknown = new Map<string, number[]>();
  private locked = new Map<string, number>();

  constructor(private readonly limits = kioskLimits(), private readonly now: () => number = Date.now) {}

  private recent(map: Map<string, number[]>, key: string) {
    const t = this.now();
    const list = (map.get(key) ?? []).filter((x) => x > t - WINDOW_MS);
    map.set(key, list);
    return list;
  }

  /** vor dem Buchen: null = erlaubt, sonst Grund (429) */
  check(keys: string[]): { reason: 'locked' | 'rate'; until?: number } | null {
    const t = this.now();
    for (const k of keys) {
      const until = this.locked.get(k);
      if (until && until > t) return { reason: 'locked', until };
      if (until) this.locked.delete(k);
    }
    for (const k of keys) {
      const list = this.recent(this.hits, k);
      if (list.length >= this.limits.scansPerMin) return { reason: 'rate' };
    }
    for (const k of keys) this.recent(this.hits, k).push(t);
    this.prune();
    return null;
  }

  /** nach einem unbekannten Ausweis: true = Grenze überschritten, Schlüssel bzw. Adresse jetzt gesperrt */
  unknownBadge(keys: string[]): boolean {
    const t = this.now();
    let lockedNow = false;
    for (const k of keys) {
      const list = this.recent(this.unknown, k);
      list.push(t);
      if (list.length > this.limits.unknownPerMin) {
        this.locked.set(k, t + LOCK_MS);
        this.unknown.delete(k);
        lockedNow = true;
      }
    }
    return lockedNow;
  }

  /** Speicher begrenzen (viele Adressen bei einem Angriff) */
  private prune() {
    if (this.hits.size + this.unknown.size < 5000) return;
    const t = this.now();
    for (const m of [this.hits, this.unknown]) for (const [k, v] of m) if (!v.some((x) => x > t - WINDOW_MS)) m.delete(k);
    for (const [k, v] of this.locked) if (v <= t) this.locked.delete(k);
  }
}
