import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import type { Response } from 'express';
import { ZodError } from 'zod';
import { fieldErrors } from './validation';

/** Fachlicher Fehler mit Meldung für den Benutzer. */
export class UserError extends HttpException {
  constructor(message: string, status = 400, fields?: Record<string, string>) {
    super({ message, fields }, status);
  }
}

const PG_MESSAGES: Record<string, [number, string]> = {
  '23505': [409, 'Dieser Wert ist bereits vergeben'],
  '23503': [409, 'Der Datensatz wird noch verwendet oder ein verknüpfter Datensatz existiert nicht. Archivieren statt Löschen?'],
  '23502': [400, 'Ein Pflichtfeld fehlt'],
  '22001': [400, 'Ein Text ist zu lang'],
  '23514': [400, 'Ein Wert passt nicht zu den Regeln (z. B. Datum vor Beginn oder negativer Betrag)'],
  '23P01': [409, 'Die Zeiten überschneiden sich mit einem anderen Eintrag'],
};

/** Ungültige Eingabe, die erst die Datenbank bemerkt (z. B. Filter `f.datum=abc`, Zahl zu groß, Nullzeichen im Text): 400 statt 500 */
const PG_BAD_INPUT = new Set(['22P02', '22007', '22008', '22003', '22021', '22023']);

const known_ = (code?: string) => !!code && code in PG_MESSAGES;

/** Genauere Meldung für bestimmte Bedingungen (Name der Bedingung in der Datenbank) */
const CONSTRAINT_MESSAGES: Record<string, [string, string?]> = {
  leaves_no_overlap: ['In diesem Zeitraum ist schon eine Abwesenheit beantragt oder genehmigt', 'dateFrom'],
  attendances_no_overlap: ['Die Zeiten überschneiden sich mit einer anderen Anwesenheit', 'checkIn'],
  employees_deputy_not_self_ck: ['Niemand kann sich selbst vertreten', 'deputyId'],
};

/** Wandelt Validierungs- und Datenbankfehler in verständliche Antworten um. */
@Catch()
export class ErrorFilter implements ExceptionFilter {
  private readonly log = new Logger('Fehler');

  catch(err: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    if (err instanceof HttpException) {
      const body = err.getResponse();
      res.status(err.getStatus()).json(typeof body === 'string' ? { message: body } : body);
      return;
    }
    if (err instanceof ZodError) {
      res.status(400).json({ message: 'Bitte die markierten Felder prüfen', fields: fieldErrors(err) });
      return;
    }
    // drizzle verpackt den pg-Fehler in `cause`
    const pg = (err as { cause?: { code?: string; detail?: string; constraint?: string } })?.cause ?? (err as { code?: string });
    // Geschäftsregeln aus Datenbank-Triggern (SQLSTATE KR409 = gesperrt, KR400 = ungültig): Meldung direkt anzeigen
    const code = pg && 'code' in pg ? pg.code : undefined;
    if (code === 'KR409' || code === 'KR400') {
      const msg = (pg as { message?: string }).message ?? (err as Error).message;
      // HINT = betroffenes Feld, damit die Oberfläche es markiert
      const hint = (pg as { hint?: string }).hint;
      res.status(code === 'KR409' ? 409 : 400).json({ message: msg, ...(hint && /^([a-zA-Z.]+|x_[a-z0-9_]+)$/.test(hint) ? { fields: { [hint]: msg } } : {}) });
      return;
    }
    const constraint = (pg as { constraint?: string }).constraint;
    const special = constraint ? CONSTRAINT_MESSAGES[constraint] : undefined;
    if (known_(code) && special) {
      res.status(PG_MESSAGES[code!][0]).json({ message: special[0], ...(special[1] ? { fields: { [special[1]]: special[0] } } : {}) });
      return;
    }
    const known = code ? PG_MESSAGES[code] : undefined;
    if (known) {
      const detail = (pg as { detail?: string }).detail;
      res.status(known[0]).json({ message: known[1], detail });
      return;
    }
    if (code && PG_BAD_INPUT.has(code)) {
      res.status(400).json({ message: 'Ein Wert hat ein ungültiges Format oder liegt außerhalb des erlaubten Bereichs' });
      return;
    }
    this.log.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    res.status(500).json({ message: 'Interner Fehler' });
  }
}
