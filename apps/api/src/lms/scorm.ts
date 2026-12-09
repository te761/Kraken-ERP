/**
 * SCORM 1.2 und 2004: Paket (ZIP) einlesen, Dateien abgeschottet ausliefern, Ergebnisse auswerten.
 *
 * Sicherheit: Fremde Kursinhalte laufen nie mit der Herkunft von Kraken. Jede Datei kommt mit
 * `Content-Security-Policy: sandbox …` (ohne allow-same-origin) – der Browser gibt ihr eine eigene,
 * leere Herkunft, auch wenn jemand die Adresse direkt öffnet. Sie kommt damit weder an die Anmeldung
 * noch an die API. Die SCORM-Schnittstelle (scorm-again, MIT) läuft im Kraken-Fenster; im Kurs steckt
 * nur ein Vermittler (CrossFrameAPI), der per postMessage fragt. Die Adressen enthalten ein signiertes,
 * befristetes Zeichen statt der Anmeldung.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { XMLParser } from 'fast-xml-parser';
import { config } from '../config';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import type { Tx } from '../db/client';
import { employees, lmsAttempts, lmsCompletions, lmsCourses, lmsScormFiles, lmsScormPackages } from '../db/schema';
import { minMinutesOf, today } from './lms';
import { TooManyEntries, ZipError, ZipFile, type ZipEntry } from './zipfile';

export type ScormVersion = '1.2' | '2004';
export interface Sco {
  id: string;
  title: string;
  href: string;
  masteryScore: number | null;
  launchData: string | null;
}
type Flat = Record<string, string>;

const MAX_UNPACKED = 2 * 1024 ** 3;
const MAX_FILES = 20_000;
/** größte einzelne Datei: wird beim Einlesen ganz im Speicher gehalten (gepackt und entpackt) und als ein Wert gespeichert */
const MAX_FILE = 256 * 1024 ** 2;
/** Zip-Bomben: winziges Archiv, riesiger Inhalt. Videos und Bilder sind kaum komprimierbar (Faktor ≈ 1), Texte etwa 5–20. */
const MAX_RATIO = 50;
/** erst ab dieser Größe wird das Verhältnis geprüft (kleine Dateien sind harmlos) */
const RATIO_FROM = 64 * 1024 ** 2;
/* ───────────── Paket einlesen ───────────── */

const MIME: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  xhtml: 'application/xhtml+xml',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json',
  xml: 'application/xml',
  xsd: 'application/xml',
  txt: 'text/plain; charset=utf-8',
  vtt: 'text/vtt',
  srt: 'text/plain; charset=utf-8',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  ogv: 'video/ogg',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  eot: 'application/vnd.ms-fontobject',
  pdf: 'application/pdf',
  swf: 'application/x-shockwave-flash',
  wasm: 'application/wasm',
};
export const mimeOf = (p: string) => MIME[p.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream';

/** Pfad im Paket: vorwärts, ohne ./, ohne .. – sonst null */
export function cleanPath(p: string): string | null {
  const parts: string[] = [];
  for (const seg of p.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') return null;
    parts.push(seg);
  }
  return parts.length ? parts.join('/') : null;
}

const asArray = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const text = (v: unknown): string => {
  if (v === undefined || v === null) return '';
  if (typeof v === 'object') return text((v as Record<string, unknown>)['#text']);
  return String(v).trim();
};
const joinHref = (...parts: (string | undefined)[]) => parts.filter(Boolean).join('');

type Node = Record<string, unknown>;

/** imsmanifest.xml lesen: Version, Titel, Lerneinheiten in Reihenfolge der Gliederung */
export function parseManifest(xml: string): { version: ScormVersion; title: string; scos: Sco[] } {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@',
    removeNSPrefix: true,
    parseTagValue: false,
    parseAttributeValue: false,
    isArray: (name) => ['organization', 'item', 'resource', 'file', 'dependency'].includes(name),
  });
  let doc: Node;
  try {
    doc = parser.parse(xml) as Node;
  } catch {
    throw new UserError('imsmanifest.xml ist kein gültiges XML', 400);
  }
  const m = doc.manifest as Node | undefined;
  if (!m) throw new UserError('imsmanifest.xml enthält kein <manifest>', 400);
  const schemaVersion = text((m.metadata as Node | undefined)?.schemaversion);
  const version: ScormVersion | null = /2004|CAM 1\.3/i.test(schemaVersion)
    ? '2004'
    : schemaVersion === '1.2'
      ? '1.2'
      : /adlcp_v1p3/.test(xml)
        ? '2004'
        : /adlcp_rootv1p2/.test(xml)
          ? '1.2'
          : null;
  if (!version) throw new UserError('Kein SCORM-Paket (1.2 oder 2004) – Version im Manifest nicht erkannt', 400);

  const resourcesNode = (m.resources as Node | undefined) ?? {};
  const baseAll = text(resourcesNode['@base']);
  const resources = new Map<string, Node>();
  for (const r of asArray(resourcesNode.resource as Node[] | undefined)) resources.set(text(r['@identifier']), r);

  const orgs = (m.organizations as Node | undefined) ?? {};
  const list = asArray(orgs.organization as Node[] | undefined);
  const org = list.find((o) => text(o['@identifier']) === text(orgs['@default'])) ?? list[0];

  const scos: Sco[] = [];
  const walk = (items: Node[]) => {
    for (const it of items) {
      const ref = text(it['@identifierref']);
      const r = ref ? resources.get(ref) : undefined;
      const type = text(r?.['@scormtype'] ?? r?.['@scormType']).toLowerCase();
      if (r && text(r['@href']) && type !== 'asset') {
        let href = joinHref(baseAll, text(r['@base']), text(r['@href']));
        const params = text(it['@parameters']);
        if (params) href += params.startsWith('?') || params.startsWith('#') ? (params.startsWith('?') && href.includes('?') ? `&${params.slice(1)}` : params) : `${href.includes('?') ? '&' : '?'}${params}`;
        // 1.2: adlcp:masteryscore (0–100); 2004: Mindestwert des Hauptlernziels (−1…1)
        let mastery: number | null = null;
        const ms = text(it.masteryscore);
        if (ms && Number.isFinite(Number(ms))) mastery = Number(ms);
        const prim = ((it.sequencing as Node | undefined)?.objectives as Node | undefined)?.primaryObjective as Node | undefined;
        if (prim && text(prim['@satisfiedByMeasure']) === 'true') {
          const mm = text(prim.minNormalizedMeasure ?? '1.0');
          if (Number.isFinite(Number(mm))) mastery = Math.round(Number(mm) * 100);
        }
        scos.push({
          id: text(it['@identifier']) || ref,
          title: text(it.title) || text(org?.title) || 'Lerneinheit',
          href,
          masteryScore: mastery,
          launchData: text(it.datafromlms ?? it.dataFromLMS) || null,
        });
      }
      walk(asArray(it.item as Node[] | undefined));
    }
  };
  walk(asArray(org?.item as Node[] | undefined));
  // ohne Gliederung (selten): erste startbare Ressource
  if (!scos.length) {
    const r = [...resources.values()].find((x) => text(x['@href']));
    if (r) scos.push({ id: text(r['@identifier']), title: text(org?.title) || 'Lerneinheit', href: joinHref(baseAll, text(r['@base']), text(r['@href'])), masteryScore: null, launchData: null });
  }
  if (!scos.length) throw new UserError('Im Paket ist keine startbare Lerneinheit (SCO) beschrieben', 400);
  const title = text(org?.title) || scos[0].title;
  return { version, title, scos };
}

/** ZIP prüfen, entpacken und als neues Paket des Kurses speichern (das alte bleibt für Nachweise erhalten) */
/** Hochgeladenes Paket: liegt als Datei auf der Platte (nicht im Speicher), mit Größe und SHA-256. */
export interface UploadedZip {
  path: string;
  size: number;
  sha256: string;
}

const TOO_BIG = 'Das Paket ist entpackt zu groß (höchstens 2 GB und 20 000 Dateien)';

/** Prüft, ob ein Kurs für ein SCORM-Paket bereit ist (vor dem Hochladen und noch einmal beim Einlesen). */
export function checkCourse(course: { kind: string } | undefined) {
  if (!course) throw new UserError('Kurs nicht gefunden', 404);
  if (course.kind !== 'scorm') throw new UserError('Bitte zuerst die Art des Kurses auf „SCORM-Paket“ stellen', 400);
}

/**
 * Liest ein Paket ein: Inhaltsverzeichnis prüfen (Größe, Anzahl, Zip-Bomben), Manifest lesen, dann Datei für Datei
 * entpacken und in Blöcken speichern. Im Speicher liegt höchstens ein Block (16 MB) bzw. eine große Datei.
 */
export async function importPackage(tx: Tx, user: UserContext, courseId: number, zip: UploadedZip, fileName: string) {
  const [course] = await tx.select().from(lmsCourses).where(eq(lmsCourses.id, courseId)).for('update');
  checkCourse(course);
  let archive: ZipFile;
  try {
    archive = await ZipFile.open(zip.path, MAX_FILES * 2);
  } catch (err) {
    if (err instanceof TooManyEntries) throw new UserError(TOO_BIG, 400);
    if (err instanceof ZipError) throw new UserError('Das ZIP-Archiv lässt sich nicht entpacken', 400);
    throw err;
  }
  try {
    return await importFrom(tx, user, courseId, archive, zip, fileName);
  } catch (err) {
    if (err instanceof ZipError) throw new UserError('Das ZIP-Archiv lässt sich nicht entpacken', 400);
    throw err;
  } finally {
    await archive.close();
  }
}

async function importFrom(tx: Tx, user: UserContext, courseId: number, archive: ZipFile, zip: UploadedZip, fileName: string) {
  // 1. nur das Inhaltsverzeichnis prüfen – es wird nichts entpackt
  const byName = new Map<string, ZipEntry>();
  let total = 0;
  for (const f of archive.entries) {
    if (f.name.endsWith('/') || f.name.startsWith('__MACOSX/')) continue;
    if (Math.max(f.size, f.originalSize) > MAX_FILE) throw new UserError(`Die Datei ${f.name} ist zu groß (höchstens ${MAX_FILE / 1024 ** 2} MB je Datei)`, 400);
    if (!byName.has(f.name)) total += f.originalSize;
    else total += f.originalSize - byName.get(f.name)!.originalSize;
    byName.set(f.name, f); // doppelte Namen: der letzte gilt
    if (total > MAX_UNPACKED || byName.size > MAX_FILES) throw new UserError(TOO_BIG, 400);
    if (f.originalSize >= RATIO_FROM && f.originalSize > f.size * MAX_RATIO) throw new UserError(`Das Paket enthält eine Datei mit ungewöhnlich hoher Komprimierung (${f.name}) und wird abgelehnt`, 400);
  }
  if (total >= RATIO_FROM && total > zip.size * MAX_RATIO) throw new UserError('Das Paket ist im Verhältnis zur Dateigröße ungewöhnlich groß entpackt und wird abgelehnt', 400);

  // Manifest im Wurzelverzeichnis oder in einem Unterordner (manche Werkzeuge packen einen Ordner ein)
  const manifestName = [...byName.keys()].filter((n) => /(^|\/)imsmanifest\.xml$/i.test(n)).sort((a, b) => a.length - b.length)[0];
  if (!manifestName) throw new UserError('Kein SCORM-Paket: imsmanifest.xml fehlt', 400);
  const prefix = manifestName.slice(0, manifestName.length - 'imsmanifest.xml'.length);
  const parsed = parseManifest((await archive.read(byName.get(manifestName)!)).toString('utf8'));

  const entries: { path: string; entry: ZipEntry }[] = [];
  const paths = new Set<string>();
  for (const [name, entry] of byName) {
    if (!name.startsWith(prefix)) continue;
    const p = cleanPath(name.slice(prefix.length));
    if (!p) throw new UserError(`Unzulässiger Pfad im Archiv: ${name}`, 400);
    if (paths.has(p)) continue;
    paths.add(p);
    entries.push({ path: p, entry });
  }
  for (const s of parsed.scos) {
    const start = cleanPath(decodeURIComponent(s.href.split(/[?#]/)[0]));
    if (!start || !paths.has(start)) throw new UserError(`Startdatei ${s.href} fehlt im Paket`, 400);
  }
  const [pkg] = await tx
    .insert(lmsScormPackages)
    .values({
      courseId,
      version: parsed.version,
      title: parsed.title.slice(0, 300),
      fileName: fileName.slice(0, 300) || 'paket.zip',
      scos: parsed.scos,
      fileCount: entries.length,
      size: total,
      sha256: zip.sha256,
      createdBy: user.id,
      updatedBy: user.id,
    })
    .returning();
  // 2. Datei für Datei entpacken, in Blöcken schreiben (große Videos einzeln)
  let batch: { path: string; data: Buffer }[] = [];
  let bytes = 0;
  const flush = async () => {
    if (!batch.length) return;
    await tx.insert(lmsScormFiles).values(batch.map((e) => ({ packageId: pkg.id, path: e.path, mimeType: mimeOf(e.path), data: e.data })));
    batch = [];
    bytes = 0;
  };
  for (const e of entries) {
    if (bytes && bytes + e.entry.originalSize > 16 * 1024 ** 2) await flush();
    const data = await archive.read(e.entry);
    batch.push({ path: e.path, data });
    bytes += data.length;
    if (batch.length >= 200 || bytes > 16 * 1024 ** 2) await flush();
  }
  await flush();
  return { id: pkg.id, version: pkg.version, title: pkg.title, scos: pkg.scos, fileCount: pkg.fileCount, size: pkg.size };
}

export async function activePackage(tx: Tx, courseId: number) {
  const [p] = await tx
    .select()
    .from(lmsScormPackages)
    .where(and(eq(lmsScormPackages.courseId, courseId), eq(lmsScormPackages.active, true)))
    .orderBy(desc(lmsScormPackages.id))
    .limit(1);
  return p ?? null;
}

/* ───────────── Zeichen für die Auslieferung ───────────── */

/** a<Durchgang> oder p<Paket> (Vorschau), Lerneinheit, Ablauf, Signatur */
export interface RunToken {
  kind: 'a' | 'p';
  id: number;
  sco: number;
}
const sign = (data: string) => createHmac('sha256', config.jwtSecret).update(`scorm:${data}`).digest('base64url').slice(0, 32);

export function runToken(t: RunToken, hours = 12) {
  const exp = Math.floor(Date.now() / 1000 + hours * 3600).toString(36);
  const data = `${t.kind}${t.id}-${t.sco}-${exp}`;
  return `${data}-${sign(data)}`;
}

export function readRunToken(token: string): RunToken | null {
  const m = /^([ap])(\d+)-(\d+)-([0-9a-z]+)-([A-Za-z0-9_-]{32})$/.exec(token);
  if (!m) return null;
  const data = `${m[1]}${m[2]}-${m[3]}-${m[4]}`;
  const a = Buffer.from(sign(data));
  const b = Buffer.from(m[5]);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  if (parseInt(m[4], 36) < Date.now() / 1000) return null;
  return { kind: m[1] as 'a' | 'p', id: Number(m[2]), sco: Number(m[3]) };
}

/* ───────────── Startdaten und Auswertung ───────────── */

/** Daten, mit denen die Lerneinheit startet: letzter Stand, Name, Bestehensgrenze, Wiedereinstieg */
export function startData(version: ScormVersion, sco: Sco, stored: Flat | undefined, learner: { id: number; name: string } | null, preview = false): Flat {
  const out: Flat = {};
  const prev = stored ?? {};
  for (const [k, v] of Object.entries(prev)) {
    // Sitzungswerte gehören zur letzten Sitzung, Lesewerte setzt Kraken neu
    if (/^cmi\.(core\.)?(session_time|exit|entry|credit|lesson_mode|mode|student_id|student_name|learner_id|learner_name|launch_data|student_data\.mastery_score|scaled_passing_score|_version)$/.test(k)) continue;
    if (/\._(children|count)$/.test(k)) continue;
    out[k] = v;
  }
  const resumed = prev['cmi.core.exit'] === 'suspend' || prev['cmi.exit'] === 'suspend';
  const name = learner?.name ?? 'Vorschau';
  if (version === '1.2') {
    out['cmi.core.student_id'] = learner ? String(learner.id) : 'vorschau';
    out['cmi.core.student_name'] = name;
    out['cmi.core.entry'] = resumed ? 'resume' : stored ? '' : 'ab-initio';
    out['cmi.core.credit'] = preview ? 'no-credit' : 'credit';
    out['cmi.core.lesson_mode'] = preview ? 'browse' : 'normal';
    if (sco.masteryScore !== null) out['cmi.student_data.mastery_score'] = String(sco.masteryScore);
  } else {
    out['cmi.learner_id'] = learner ? String(learner.id) : 'vorschau';
    out['cmi.learner_name'] = name;
    out['cmi.entry'] = resumed ? 'resume' : stored ? '' : 'ab-initio';
    out['cmi.credit'] = preview ? 'no-credit' : 'credit';
    out['cmi.mode'] = preview ? 'browse' : 'normal';
    if (sco.masteryScore !== null) out['cmi.scaled_passing_score'] = String(sco.masteryScore / 100);
  }
  if (sco.launchData) out['cmi.launch_data'] = sco.launchData;
  return out;
}

const num = (v: string | undefined) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);

/** Ergebnis einer Lerneinheit aus ihren Daten */
export function evaluateSco(version: ScormVersion, flat: Flat | undefined, passPercent: number) {
  const f = flat ?? {};
  let done = false;
  let passed = false;
  let failed = false;
  let score: number | null = null;
  const pct = (raw: number | null, min: number | null, max: number | null) => {
    if (raw === null) return null;
    const lo = min ?? 0;
    const hi = max ?? 100;
    return hi > lo ? Math.round(((raw - lo) / (hi - lo)) * 100) : Math.round(raw);
  };
  if (version === '1.2') {
    const st = f['cmi.core.lesson_status'] ?? '';
    done = st === 'passed' || st === 'completed';
    passed = st === 'passed';
    failed = st === 'failed';
    score = pct(num(f['cmi.core.score.raw']), num(f['cmi.core.score.min']), num(f['cmi.core.score.max']));
  } else {
    const c = f['cmi.completion_status'] ?? '';
    const s = f['cmi.success_status'] ?? '';
    done = c === 'completed' || s === 'passed';
    passed = s === 'passed';
    failed = s === 'failed';
    const scaled = num(f['cmi.score.scaled']);
    score = scaled !== null ? Math.round(scaled * 100) : pct(num(f['cmi.score.raw']), num(f['cmi.score.min']), num(f['cmi.score.max']));
  }
  if (score !== null) score = Math.max(0, Math.min(100, score));
  // bestanden laut Inhalt zählt; „abgeschlossen“ mit Punkten muss die Grenze des Kurses erreichen
  const satisfied = !failed && (passed || (done && (score === null || score >= passPercent)));
  return { done, passed, failed, score, satisfied };
}

/** größte Datenmenge einer Lerneinheit je Speichern (Zeichen) */
export const MAX_CMI_CHARS = 1024 * 1024;

/** Daten einer Lerneinheit prüfen: nur cmi.*-Schlüssel mit einfachen Werten, in begrenzter Menge */
export function cleanCmi(body: unknown): Flat {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new UserError('Ungültige SCORM-Daten', 400);
  const out: Flat = {};
  let n = 0;
  let chars = 0;
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    if (!/^cmi\.[A-Za-z0-9_.]{1,250}$/.test(k)) continue;
    if (v !== null && typeof v === 'object') continue;
    if (++n > 10_000) throw new UserError('Zu viele SCORM-Daten', 400);
    out[k] = v === null || v === undefined ? '' : String(v).slice(0, 70_000);
    // Gesamtgröße je Lerneinheit: SCORM sieht höchstens ~64 000 Zeichen Zwischenstand vor, übliche Pakete bleiben weit darunter –
    // ohne Grenze könnte ein Lernender je Aufruf bis zum Anfragelimit (25 MB) in die Datenbank schreiben
    chars += k.length + out[k].length;
    if (chars > MAX_CMI_CHARS) throw new UserError('Zu viele SCORM-Daten (höchstens 1 MB je Lerneinheit)', 413);
  }
  return out;
}

async function learnerOf(tx: Tx, employeeId: number) {
  const [e] = await tx.select({ id: employees.id, firstName: employees.firstName, lastName: employees.lastName }).from(employees).where(eq(employees.id, employeeId));
  // SCORM erwartet „Nachname, Vorname“
  return e ? { id: e.id, name: `${e.lastName}, ${e.firstName}` } : null;
}

/**
 * Darf ein SCORM-Durchgang als bestanden zählen, obwohl der Browser „bestanden“ meldet? (Issue #2) SCORM meldet den Fortschritt
 * grundsätzlich vom Browser aus; der Server prüft deshalb nur, was er selbst weiß:
 *  - Kraken hat für diesen Durchgang eine Seite des Kurses ausgeliefert (sonst wurde der Inhalt nie geöffnet)
 *  - seit Start des Durchgangs (Serveruhr, über Unterbrechungen hinweg) ist die Mindestdauer des Kurses vergangen
 * Gibt den Grund zurück, warum noch nicht, sonst null.
 */
export function completionHold(a: { contentServedAt: Date | null; startedAt: Date }, minMinutes: number | null, now = new Date()): string | null {
  if (!a.contentServedAt) return 'Der Kursinhalt wurde für diesen Durchgang nicht geöffnet – bitte den Kurs in Kraken bearbeiten';
  if (minMinutes) {
    const left = Math.ceil(minMinutes - (now.getTime() - a.startedAt.getTime()) / 60_000);
    if (left > 0) {
      return `Der Kurs ist auf mindestens ${minMinutes} Minuten angelegt – der Abschluss zählt erst in ${left} Minute${left === 1 ? '' : 'n'}. Bitte den Inhalt in Ruhe durcharbeiten; der Stand ist gespeichert.`;
    }
  }
  return null;
}

/** Start eines SCORM-Durchgangs: Lerneinheiten mit Adresse und Startdaten */
export async function scormSession(tx: Tx, attemptId: number, employeeId: number) {
  const [a] = await tx.select().from(lmsAttempts).where(eq(lmsAttempts.id, attemptId));
  if (!a || a.employeeId !== employeeId) throw new UserError('Durchgang nicht gefunden', 404);
  if (!a.scormPackageId) throw new UserError('Dieser Durchgang hat kein SCORM-Paket', 400);
  const [pkg] = await tx.select().from(lmsScormPackages).where(eq(lmsScormPackages.id, a.scormPackageId));
  const [course] = await tx.select({ passPercent: lmsCourses.passPercent, minMinutes: lmsCourses.minMinutes, durationMinutes: lmsCourses.durationMinutes }).from(lmsCourses).where(eq(lmsCourses.id, a.courseId));
  const learner = await learnerOf(tx, a.employeeId);
  const cmi = (a.cmi ?? {}) as Record<string, Flat>;
  const version = pkg.version as ScormVersion;
  const [done] = a.state === 'passed' ? await tx.select({ id: lmsCompletions.id }).from(lmsCompletions).where(eq(lmsCompletions.attemptId, a.id)) : [];
  const allDone = pkg.scos.every((s) => evaluateSco(version, cmi[s.id], course.passPercent).satisfied);
  return {
    attemptId: a.id,
    state: a.state,
    score: a.score,
    completionId: done?.id ?? null,
    /** alles erledigt, aber der Abschluss zählt noch nicht (Mindestdauer, Inhalt nicht geöffnet) */
    hold: a.state === 'running' && allDone ? completionHold(a, minMinutesOf(course)) : null,
    version,
    title: pkg.title,
    scos: pkg.scos.map((s, i) => {
      const ev = evaluateSco(version, cmi[s.id], course.passPercent);
      return {
        id: s.id,
        title: s.title,
        url: `/api/lms/run/${runToken({ kind: 'a', id: a.id, sco: i })}/${s.href}`,
        cmi: startData(version, s, cmi[s.id], learner),
        done: ev.satisfied,
        score: ev.score,
      };
    }),
  };
}

/** Vorschau für die Schulungsverwaltung: läuft wie echt, speichert nichts */
export async function scormPreview(tx: Tx, courseId: number) {
  const pkg = await activePackage(tx, courseId);
  if (!pkg) return null;
  const version = pkg.version as ScormVersion;
  return {
    id: pkg.id,
    version,
    title: pkg.title,
    fileName: pkg.fileName,
    fileCount: pkg.fileCount,
    size: pkg.size,
    createdAt: pkg.createdAt,
    scos: pkg.scos.map((s, i) => ({
      id: s.id,
      title: s.title,
      href: s.href,
      masteryScore: s.masteryScore,
      url: `/api/lms/run/${runToken({ kind: 'p', id: pkg.id, sco: i })}/${s.href}`,
      cmi: startData(version, s, undefined, null, true),
    })),
  };
}

/**
 * Speichern (LMSCommit/Commit, automatisch und beim Beenden). Sind alle Lerneinheiten bestanden bzw.
 * abgeschlossen, entsteht der Nachweis. Antwort im Format, das scorm-again erwartet.
 */
export async function scormCommit(tx: Tx, user: UserContext, attemptId: number, employeeId: number, scoId: string, body: unknown, final: boolean) {
  const flat = cleanCmi(body);
  const [a] = await tx.select().from(lmsAttempts).where(eq(lmsAttempts.id, attemptId)).for('update');
  if (!a || a.employeeId !== employeeId) throw new UserError('Durchgang nicht gefunden', 404);
  // abgeschlossene oder ersetzte Durchgänge nehmen nichts mehr an – der Kurs soll trotzdem weiterlaufen
  if (a.state !== 'running' || !a.scormPackageId) return { result: true, errorCode: 0, state: a.state };
  const [pkg] = await tx.select().from(lmsScormPackages).where(eq(lmsScormPackages.id, a.scormPackageId));
  if (!pkg.scos.some((s) => s.id === scoId)) throw new UserError('Lerneinheit gehört nicht zu diesem Paket', 400);
  const [course] = await tx.select({ passPercent: lmsCourses.passPercent, minMinutes: lmsCourses.minMinutes, durationMinutes: lmsCourses.durationMinutes }).from(lmsCourses).where(eq(lmsCourses.id, a.courseId));
  const version = pkg.version as ScormVersion;
  const cmi = { ...((a.cmi ?? {}) as Record<string, Flat>), [scoId]: flat };
  const results = pkg.scos.map((s) => evaluateSco(version, cmi[s.id], course.passPercent));
  const all = results.every((r) => r.satisfied);
  const scores = results.map((r) => r.score).filter((x): x is number => x !== null);
  const score = scores.length ? Math.round(scores.reduce((x, y) => x + y, 0) / scores.length) : null;
  const thisFailed = results[pkg.scos.findIndex((s) => s.id === scoId)].failed;
  // „bestanden“ vom Browser zählt erst, wenn der Server es für plausibel hält; bis dahin läuft der Durchgang weiter (Stand gespeichert)
  const hold = all ? completionHold(a, minMinutesOf(course)) : null;
  const state = all && !hold ? 'passed' : final && thisFailed ? 'failed' : 'running';
  await tx
    .update(lmsAttempts)
    .set({ cmi, score, state, ...(state !== 'running' ? { finishedAt: new Date() } : {}) })
    .where(eq(lmsAttempts.id, a.id));
  let completionId: number | null = null;
  if (state === 'passed') {
    const [c] = await tx
      .insert(lmsCompletions)
      .values({ employeeId: a.employeeId, courseId: a.courseId, completedOn: today(), method: 'scorm', score, attemptId: a.id, createdBy: user.id, updatedBy: user.id })
      .returning({ id: lmsCompletions.id });
    completionId = c.id;
  }
  return { result: true, errorCode: 0, state, score, completionId, hold };
}

/* ───────────── Auslieferung ───────────── */

/** Vermittler im Kurs: CrossFrameAPI (scorm-again) mit dem letzten Stand als Vorbelegung */
let crossFrameApi: string | null = null;
export function bridgeScript(seed: Flat) {
  crossFrameApi ??= readFileSync(path.join(path.dirname(require.resolve('scorm-again')), '..', 'cross-frame-api.min.js'), 'utf8').replace(/\/\/# sourceMappingURL=.*$/m, '');
  const json = JSON.stringify(seed).replace(/</g, '\\u003c');
  return `${crossFrameApi}
;(function () {
  // '*': der Kurs hat absichtlich keine eigene Herkunft (sandbox); Kraken prüft den absendenden Rahmen
  var warn = console.warn; console.warn = function () {};
  var api;
  try { api = new CrossFrameAPI('*', window.top, { timeout: 15000 }); } finally { console.warn = warn; }
  var seed = ${json};
  for (var k in seed) if (Object.prototype.hasOwnProperty.call(seed, k)) api._cache.set(k, String(seed[k]));
  window.API = api;
  window.API_1484_11 = api;
})();
`;
}

/** Skript für den Vermittler in jede HTML-Seite des Pakets einsetzen (so früh wie möglich) */
export function injectBridge(html: string, src: string) {
  const tag = `<script src="${src}"></script>`;
  const head = /<head(\s[^>]*)?>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + tag + html.slice(head.index + head[0].length);
  const htmlTag = /<html(\s[^>]*)?>/i.exec(html);
  if (htmlTag) return html.slice(0, htmlTag.index + htmlTag[0].length) + tag + html.slice(htmlTag.index + htmlTag[0].length);
  return tag + html;
}

/** Abschottung: eigene leere Herkunft, keine Einbettung in fremde Seiten nötig */
export const SANDBOX_CSP = 'sandbox allow-scripts allow-forms allow-popups allow-modals allow-pointer-lock allow-downloads';

/** Datei zum Zeichen: Paket ermitteln, Startdaten für den Vermittler */
export async function runFile(tx: Tx, token: RunToken, filePath: string) {
  let packageId: number;
  let seed: Flat = {};
  if (token.kind === 'p') {
    packageId = token.id;
  } else {
    const [a] = await tx.select().from(lmsAttempts).where(eq(lmsAttempts.id, token.id));
    if (!a?.scormPackageId) return null;
    packageId = a.scormPackageId;
    if (filePath === '__kraken__/bridge.js') {
      const [pkg] = await tx.select().from(lmsScormPackages).where(eq(lmsScormPackages.id, packageId));
      const sco = pkg.scos[token.sco];
      if (sco) seed = startData(pkg.version as ScormVersion, sco, ((a.cmi ?? {}) as Record<string, Flat>)[sco.id], await learnerOf(tx, a.employeeId), false);
    }
  }
  if (filePath === '__kraken__/bridge.js') {
    if (token.kind === 'p') {
      const [pkg] = await tx.select().from(lmsScormPackages).where(eq(lmsScormPackages.id, packageId));
      const sco = pkg?.scos[token.sco];
      if (sco) seed = startData(pkg.version as ScormVersion, sco, undefined, null, true);
    }
    return { mimeType: 'text/javascript; charset=utf-8', data: Buffer.from(bridgeScript(seed)), bridge: true };
  }
  const [f] = await tx
    .select({ mimeType: lmsScormFiles.mimeType, data: lmsScormFiles.data })
    .from(lmsScormFiles)
    .where(and(eq(lmsScormFiles.packageId, packageId), eq(lmsScormFiles.path, filePath)));
  // erste ausgelieferte Seite des Kurses für diesen Durchgang festhalten (Nachweis „Inhalt geöffnet“, Issue #2)
  if (f && token.kind === 'a' && /^(text\/html|application\/xhtml)/.test(f.mimeType)) {
    await tx.update(lmsAttempts).set({ contentServedAt: new Date() }).where(and(eq(lmsAttempts.id, token.id), isNull(lmsAttempts.contentServedAt)));
  }
  return f ? { ...f, bridge: false } : null;
}
