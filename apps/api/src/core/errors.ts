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
  qm_doc_types_prefix_chk: ['Das Kürzel besteht aus 1 bis 10 Großbuchstaben und Ziffern, ohne Leer- und Sonderzeichen', 'prefix'],
  qm_doc_types_review_chk: ['Bitte 1 bis 120 Monate angeben', 'reviewMonths'],
  stock_moves_locations_ck: ['Von und nach dürfen nicht derselbe Lagerplatz sein', 'toLocationId'],
  leave_adjustments_ck: ['Bitte ein Jahr ab 2000 und zwischen −365 und 365 Tage (nicht 0) angeben'],
  leaves_no_overlap: ['In diesem Zeitraum ist schon eine Abwesenheit beantragt oder genehmigt', 'dateFrom'],
  attendances_no_overlap: ['Die Zeiten überschneiden sich mit einer anderen Anwesenheit', 'checkIn'],
  employees_deputy_not_self_ck: ['Niemand kann sich selbst vertreten', 'deputyId'],
  approval_requests_rule_id_fkey: ['Zu dieser Regel gibt es schon Freigaben – bitte ausschalten statt löschen', 'active'],
  print_documents_name_uq: ['Ein Dokument mit diesem Namen gibt es in diesem Bereich schon', 'name'],
  print_layouts_company_uq: ['Für dieses Unternehmen gibt es schon eine Druckvorlage – bitte die vorhandene ändern (oder archivieren)', 'companyId'],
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

const RULE_STATUS: Record<string, number> = { KR400: 400, KR403: 403, KR409: 409 };

/** Meldung einer Geschäftsregel aus einem Datenbank-Trigger (SQLSTATE KR409/KR400/KR403), sonst undefined */
export function ruleMessage(err: unknown): string | undefined {
  const pg = (err as { cause?: { code?: string; message?: string } })?.cause ?? (err as { code?: string; message?: string });
  return pg?.code && RULE_STATUS[pg.code] ? pg.message : undefined;
}

export interface ErrorBody {
  message: string;
  fields?: Record<string, string>;
  ref?: string;
}

/**
 * Validierungs- und Datenbankfehler als verständliche Antwort (Status und Meldung) – für die API und die Automatisierungen
 * (Protokoll der Läufe, Antwort des Webformulars). Unbekannte Fehler: „Interner Fehler“ mit Kennung, Einzelheiten nur im Protokoll.
 */
export function errorBody(err: unknown, log: Logger): { status: number; body: ErrorBody } {
  if (err instanceof HttpException) {
    const body = err.getResponse();
    // ParseIntPipe von Nest: /models/project/abc
    if (/^Validation failed \(numeric string/.test(err.message)) return { status: err.getStatus(), body: { message: 'Diese Adresse ist ungültig' } };
    return { status: err.getStatus(), body: typeof body === 'string' ? { message: body } : (body as ErrorBody) };
  }
  if (err instanceof ZodError) return { status: 400, body: { message: 'Bitte die markierten Felder prüfen', fields: fieldErrors(err) } };
  // drizzle verpackt den pg-Fehler in `cause`
  const pg = (err as { cause?: { code?: string; detail?: string; constraint?: string } })?.cause ?? (err as { code?: string });
  // Geschäftsregeln aus Datenbank-Triggern (SQLSTATE KR409 = gesperrt, KR400 = ungültig, KR403 = nicht erlaubt): Meldung direkt anzeigen
  const code = pg && 'code' in pg ? pg.code : undefined;
  if (code && RULE_STATUS[code]) {
    const msg = (pg as { message?: string }).message ?? (err as Error).message;
    // HINT = betroffenes Feld, damit die Oberfläche es markiert
    const hint = (pg as { hint?: string }).hint;
    return { status: RULE_STATUS[code], body: { message: msg, ...(hint && /^([a-zA-Z.]+|x_[a-z0-9_]+)$/.test(hint) ? { fields: { [hint]: msg } } : {}) } };
  }
  const constraint = (pg as { constraint?: string }).constraint;
  const special = constraint ? CONSTRAINT_MESSAGES[constraint] : undefined;
  if (known_(code) && special) {
    return { status: PG_MESSAGES[code!][0], body: { message: special[0], ...(special[1] ? { fields: { [special[1]]: special[0] } } : {}) } };
  }
  const known = code ? PG_MESSAGES[code] : undefined;
  if (known) {
    // Die Datenbank-Details („Key (login)=(max@firma.de) already exists“, „Failing row contains (…)“) gehen nie an den
    // Aufrufer: Sie enthalten Werte fremder Datensätze, auch aus anderen Unternehmen (Issue #7). Nur das betroffene Feld
    // wird genannt, damit das Formular es markiert – ohne Wert, Tabelle oder Name der Bedingung.
    const field = code === '23505' ? uniqueField((pg as { detail?: string }).detail) : undefined;
    return { status: known[0], body: { message: known[1], ...(field ? { fields: { [field]: known[1] } } : {}) } };
  }
  if (code && PG_BAD_INPUT.has(code)) return { status: 400, body: { message: 'Ein Wert hat ein ungültiges Format oder liegt außerhalb des erlaubten Bereichs' } };
  // ohne SQL-Parameter und Datenwerte (Issue #12); die Kennung steht in Antwort und Protokoll, damit sich beides zuordnen lässt
  const ref = randomBytes(4).toString('hex');
  log.error(`[${ref}] ${errText(err)}`);
  return { status: 500, body: { message: 'Interner Fehler', ref } };
}

/** Wandelt Validierungs- und Datenbankfehler in verständliche Antworten um. */
@Catch()
export class ErrorFilter implements ExceptionFilter {
  private readonly log = new Logger('Fehler');

  catch(err: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    const { status, body } = errorBody(err, this.log);
    res.status(status).json(body);
  }
}
