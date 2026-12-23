/**
 * Schlechte Verbindung: Der Server hat gespeichert, die Antwort ging aber verloren. Schickt die Oberfläche dieselbe Anfrage noch
 * einmal, darf daraus kein zweiter Bericht, kein zweites Foto und keine zweite Stempelung werden.
 *
 * Schreibende Anfragen tragen dafür eine einmalige Nummer (Kopfzeile x-kraken-request-id). Kommt sie zum zweiten Mal, wird nichts
 * ausgeführt, sondern das erste Ergebnis geliefert. Abgelehnte Anfragen geben ihre Nummer wieder frei.
 *
 * Gemerkt wird nur, was in `kindOf` steht: von Datensätzen allein die Nummer (gelesen wird mit den aktuellen Rechten neu), sonst die
 * kurze Antwort. Antworten mit Zugangsdaten (Anmeldung, API-Schlüssel) gehören nicht dazu. Nach KEEP_DAYS räumt ein Job auf.
 */
import { CallHandler, Controller, ExecutionContext, Get, HttpException, Injectable, NestInterceptor, Param } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { firstValueFrom, from, type Observable } from 'rxjs';
import { CurrentUser } from '../auth/auth';
import { db, type Tx } from '../db/client';
import { modelFor } from './access';
import { UserError } from './errors';
import type { UserContext } from './model';
import { RecordsService } from './records.service';

export const KEEP_DAYS = 14;
/** so lange gilt eine angefangene Anfrage als laufend; danach (Absturz mittendrin) darf sie neu ausgeführt werden */
const RUNNING_SECONDS = 120;
/** so lange wartet die Wiederholung auf das Ende der ersten */
const WAIT_MS = 10_000;
const REQUEST_ID = /^[0-9a-f-]{16,64}$/i;

type Kind = 'record' | 'action' | 'plain';

export function kindOf(method: string, path: string): Kind | null {
  if (method === 'PATCH') return /^\/models\/\w+\/\d+$/.test(path) ? 'record' : null;
  if (method !== 'POST') return null;
  if (/^\/models\/\w+$/.test(path)) return 'record';
  if (/^\/models\/(work_report|form_entry)\/\d+\/actions\/\w+$/.test(path)) return 'action';
  if (/^\/models\/\w+\/\d+\/attachments$/.test(path)) return 'plain';
  if (/^\/attendance\/self(\/project)?$/.test(path)) return 'plain';
  if (/^\/(leave\/self|expenses\/(self|trips|advances))(\/\d+(\/\w+)?)?$/.test(path)) return 'plain';
  if (/^\/fleet\/self\/(odometer|fueling(\/\d+(\/attachments)?)?)$/.test(path)) return 'plain';
  return null;
}

type Entry = { path: string; done: boolean; result: unknown; stale: boolean };

@Injectable()
export class RequestOnceInterceptor implements NestInterceptor {
  constructor(private readonly records: RecordsService) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = ctx.switchToHttp().getRequest();
    const id = req.headers['x-kraken-request-id'];
    const user = req.user as UserContext | undefined;
    const path = String(req.path).replace(/^\/api(?=\/)/, '');
    const kind = user && typeof id === 'string' ? kindOf(req.method, path) : null;
    if (!kind) return next.handle();
    if (!REQUEST_ID.test(id)) throw new UserError('Ungültige Anfragenummer', 400);
    return from(this.once(user!, id, `${req.method} ${path}`, kind, () => firstValueFrom(next.handle())));
  }

  private async once(user: UserContext, id: string, path: string, kind: Kind, run: () => Promise<unknown>): Promise<unknown> {
    const until = Date.now() + WAIT_MS;
    for (;;) {
      const mine = await db.execute(sql`
        INSERT INTO request_results (user_id, request_id, path) VALUES (${user.id}, ${id}, ${path})
        ON CONFLICT (user_id, request_id) DO UPDATE SET created_at = now()
          WHERE NOT request_results.done AND request_results.path = EXCLUDED.path
            AND request_results.created_at < now() - make_interval(secs => ${RUNNING_SECONDS})
        RETURNING 1`);
      if (mine.rows.length) break;
      const [e] = (await db.execute(sql`SELECT path, done, result FROM request_results WHERE user_id = ${user.id} AND request_id = ${id}`)).rows as Entry[];
      if (e && e.path !== path) throw new UserError('Diese Anfragenummer gehört zu einer anderen Anfrage', 400);
      if (e?.done) return this.replay(user, path, kind, e.result);
      if (Date.now() > until) throw new HttpException({ message: 'Die Anfrage wird noch bearbeitet – bitte gleich noch einmal versuchen' }, 503);
      // läuft noch, oder die erste wurde gerade abgelehnt und hat die Nummer freigegeben
      await new Promise((r) => setTimeout(r, 200));
    }
    let out: unknown;
    try {
      out = await run();
    } catch (err) {
      await db.execute(sql`DELETE FROM request_results WHERE user_id = ${user.id} AND request_id = ${id}`).catch(() => undefined);
      throw err;
    }
    const { record, ...rest } = (out ?? {}) as Record<string, unknown>;
    const keep = kind === 'record' ? { id: (out as { id?: number } | null)?.id } : kind === 'action' ? { ...rest, hadRecord: !!record } : (out ?? null);
    await db.execute(sql`UPDATE request_results SET done = true, result = ${JSON.stringify(keep)}::jsonb WHERE user_id = ${user.id} AND request_id = ${id}`);
    return out;
  }

  /** Ergebnis der ersten Anfrage; Datensätze frisch und mit den Rechten von jetzt */
  private async replay(user: UserContext, path: string, kind: Kind, result: unknown): Promise<unknown> {
    if (kind === 'plain') return result;
    const [, , model, recordId] = path.split(' ')[1].split('/');
    const def = modelFor(model, user, 'read');
    if (kind === 'record') return this.records.read(def, user, (result as { id: number }).id);
    const { hadRecord, ...rest } = result as Record<string, unknown>;
    return { ...rest, record: hadRecord ? await this.records.read(def, user, Number(recordId)) : null };
  }
}

export const cleanRequestResults = (tx: Tx) => tx.execute(sql`DELETE FROM request_results WHERE created_at < now() - make_interval(days => ${KEEP_DAYS})`);

/** Kam eine frühere Anfrage an? Für Formulare, die nach verlorener Antwort weiter ausgefüllt wurden: nicht mit neuem Inhalt doppelt senden */
@Controller('requests')
export class RequestsController {
  @Get(':id')
  async one(@CurrentUser() user: UserContext, @Param('id') id: string) {
    if (!REQUEST_ID.test(id)) throw new UserError('Ungültige Anfragenummer', 400);
    const [e] = (await db.execute(sql`SELECT done, result->>'message' AS message FROM request_results WHERE user_id = ${user.id} AND request_id = ${id}`)).rows as { done: boolean; message: string | null }[];
    return { state: e ? (e.done ? 'done' : 'running') : 'unknown', message: e?.message ?? null };
  }
}
