import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import type { Response } from 'express';
import { ZodError } from 'zod';
import { randomBytes } from 'node:crypto';
import { errText } from './logsafe';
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
  driver_licenses_employee_uq: ['Für diesen Mitarbeiter ist schon ein Führerschein erfasst – bitte den vorhandenen ändern (oder archivieren)', 'employeeId'],
};

/**
 * Feld (camelCase) aus „Key (company_id, debitor_number)=(…) already exists.“ – ohne den Wert. Bei mehreren Spalten das
 * fachliche Feld (nicht Unternehmen/Mandant). Nur einfache Spaltennamen; alles andere (Ausdrücke wie lower(login)) → kein Feld.
 */
export function uniqueField(detail: string | undefined): string | undefined {
  const m = /^Key \(([^)]*)\)=/.exec(detail ?? '');
  if (!m) {
    const expr = /^Key \((?:lower|upper)\(\(?([a-z0-9_]+)\)?(?:::text)?\)\)=/.exec(detail ?? '');
    return expr ? camel(expr[1]) : undefined;
  }
  const cols = m[1].split(',').map((c) => c.trim());
  if (!cols.every((c) => /^[a-z][a-z0-9_]*$/.test(c))) return undefined;
  const pick = cols.filter((c) => c !== 'company_id').at(-1);
  return pick ? camel(pick) : undefined;
}
const camel = (c: string) => c.replace(/_([a-z0-9])/g, (_, x: string) => x.toUpperCase());

/** Meldung einer Geschäftsregel aus einem Datenbank-Trigger (SQLSTATE KR409/KR400), sonst undefined */
export function ruleMessage(err: unknown): string | undefined {
  const pg = (err as { cause?: { code?: string; message?: string } })?.cause ?? (err as { code?: string; message?: string });
  return pg?.code === 'KR409' || pg?.code === 'KR400' ? pg.message : undefined;
}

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
      // Die Datenbank-Details („Key (login)=(max@firma.de) already exists“, „Failing row contains (…)“) gehen nie an den
      // Aufrufer: Sie enthalten Werte fremder Datensätze, auch aus anderen Unternehmen (Issue #7). Nur das betroffene Feld
      // wird genannt, damit das Formular es markiert – ohne Wert, Tabelle oder Name der Bedingung.
      const field = code === '23505' ? uniqueField((pg as { detail?: string }).detail) : undefined;
      res.status(known[0]).json({ message: known[1], ...(field ? { fields: { [field]: known[1] } } : {}) });
      return;
    }
    if (code && PG_BAD_INPUT.has(code)) {
      res.status(400).json({ message: 'Ein Wert hat ein ungültiges Format oder liegt außerhalb des erlaubten Bereichs' });
      return;
    }
    // ohne SQL-Parameter und Datenwerte (Issue #12); die Kennung steht in Antwort und Protokoll, damit sich beides zuordnen lässt
    const ref = randomBytes(4).toString('hex');
    this.log.error(`[${ref}] ${errText(err)}`);
    res.status(500).json({ message: 'Interner Fehler', ref });
  }
}
