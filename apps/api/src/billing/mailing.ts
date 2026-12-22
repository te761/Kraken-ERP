/**
 * Rechnungen und Mahnungen per E-Mail: Text aus der Vorlage des Unternehmens, Anhänge aus dem Archiv
 * (ZUGFeRD-PDF, auf Wunsch zusätzlich die XRechnung als XML), Versand über den Postausgang (src/notify/mailer.ts).
 */
import { Logger } from '@nestjs/common';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db, type Tx } from '../db/client';
import { attachments, mailOutbox } from '../db/schema';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import { formatDate, money } from '../core/pdf';
import { mailConfigured } from '../notify/mailer';
import { invoiceTitle, loadInvoice, splitEmails } from './invoicing';

const EMAIL = /^[^@\s]+@([^@.\s]+\.)+[^@.\s]+$/;

export const DEFAULT_INVOICE_MAIL = `Sehr geehrte Damen und Herren,

anbei erhalten Sie unsere {art} {nummer} über {betrag}, zahlbar bis {faellig}.

Die Rechnung ist eine E-Rechnung (ZUGFeRD): Das PDF enthält die Rechnungsdaten im XRechnung-Format zum Einlesen.

Mit freundlichen Grüßen
{unternehmen}`;

export const DEFAULT_DUNNING_MAIL = `Sehr geehrte Damen und Herren,

zu unserer Rechnung {nummer} vom {datum} konnten wir noch keinen vollständigen Zahlungseingang feststellen. Offen sind {offen}.
Im Anhang finden Sie unsere {stufe} und die Rechnung.

Sollten Sie inzwischen gezahlt haben, betrachten Sie diese E-Mail bitte als gegenstandslos.

Mit freundlichen Grüßen
{unternehmen}`;

export function fillTemplate(t: string, values: Record<string, string>) {
  return t.replace(/\{(\w+)\}/g, (m, k: string) => values[k] ?? m);
}

type Loaded = Awaited<ReturnType<typeof loadInvoice>>;

function values(d: Loaded, extra: Record<string, string> = {}) {
  const title = invoiceTitle(d.inv);
  return {
    art: d.inv.kind === 'credit_note' ? 'Gutschrift' : title,
    nummer: d.inv.number ?? '',
    kunde: d.partner.name,
    betrag: money.format(Number(d.inv.amountTotal)),
    faellig: d.inv.dueDate ? formatDate(d.inv.dueDate) : 'sofort',
    datum: d.inv.invoiceDate ? formatDate(d.inv.invoiceDate) : '',
    // ohne laufenden Sicherheitseinbehalt (noch nicht fällig)
    offen: money.format(Number(d.inv.amountDue ?? d.inv.amountResidual)),
    unternehmen: d.company?.name ?? '',
    ...extra,
  };
}

/** Empfänger: Rechnungsadresse des Kunden, sonst seine E-Mail */
export const recipientsOf = (d: Loaded) => splitEmails(d.partner.invoiceEmail).join(', ') || d.partner.email || '';

export async function invoiceMailDefaults(tx: Tx, id: number) {
  const d = await loadInvoice(tx, id);
  const v = values(d);
  return {
    to: recipientsOf(d),
    subject: `${v.art} ${v.nummer} – ${v.unternehmen}`,
    message: fillTemplate(d.company?.invoiceMailText || DEFAULT_INVOICE_MAIL, v),
    // öffentliche Auftraggeber (Leitweg-ID) erwarten die reine XRechnung
    attachXml: !!d.partner.buyerReference,
  };
}

export async function dunningMailDefaults(tx: Tx, id: number, title: string, open: number) {
  const d = await loadInvoice(tx, id);
  const v = values(d, { stufe: title, offen: money.format(open) });
  return { to: recipientsOf(d), subject: `${title} zur Rechnung ${v.nummer} – ${v.unternehmen}`, message: fillTemplate(d.company?.dunningMailText || DEFAULT_DUNNING_MAIL, v) };
}

export function checkRecipients(list: string) {
  const all = splitEmails(list);
  if (!all.length) throw new UserError('Keine E-Mail-Adresse – beim Kunden „Rechnungen an (E-Mail)“ eintragen', 400, { to: 'Pflicht' });
  const bad = all.filter((a) => !EMAIL.test(a));
  if (bad.length) throw new UserError(`Ungültige E-Mail-Adresse: ${bad.join(', ')}`, 400, { to: 'Ungültig' });
  if (all.length > 5) throw new UserError('Höchstens 5 Empfänger', 400, { to: 'Zu viele' });
  return all;
}

/**
 * Mengengrenze für den Postausgang je Absender (Benutzer bzw. Dienstzugang): Empfänger je Stunde und je Tag
 * (`MAIL_LIMIT_HOUR`, Standard 200; `MAIL_LIMIT_DAY`, Standard 1000; 0 = keine Grenze). Gezählt werden Empfänger, nicht
 * Mails – eine Mail an 5 Adressen zählt 5. Schützt die Absenderadresse der Firma, wenn ein Schlüssel oder ein
 * Ablauf mit mail.send missbraucht wird.
 */
export function mailLimits(env: Record<string, string | undefined> = process.env) {
  const read = (v: string | undefined, d: number) => {
    if (v === undefined || v.trim() === '') return d;
    const n = Number(v);
    return Number.isInteger(n) && n >= 0 ? n : d;
  };
  return { hour: read(env.MAIL_LIMIT_HOUR, 200), day: read(env.MAIL_LIMIT_DAY, 1000) };
}

const quotaLog = new Logger('Postausgang');

/** Grenze prüfen (unter Sperre je Absender, damit gleichzeitige Aufträge nicht gemeinsam darüber kommen) */
async function checkMailQuota(tx: Tx, user: UserContext, adding: number) {
  const { hour, day } = mailLimits();
  if (!hour && !day) return;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('kraken_mail_quota'), ${user.id})`);
  const res = await tx.execute(sql`
    SELECT coalesce(sum(cardinality(string_to_array(recipients, ', '))) FILTER (WHERE created_at > now() - interval '1 hour'), 0)::int AS h,
           coalesce(sum(cardinality(string_to_array(recipients, ', '))), 0)::int AS d
    FROM mail_outbox WHERE created_by = ${user.id} AND created_at > now() - interval '1 day'`);
  const { h, d } = res.rows[0] as { h: number; d: number };
  const over = hour && h + adding > hour ? { limit: hour, used: h, window: 'Stunde' } : day && d + adding > day ? { limit: day, used: d, window: '24 Stunden' } : null;
  if (!over) return;
  quotaLog.warn(`Mengengrenze erreicht: Benutzer ${user.id} (${user.login}) – ${over.used} Empfänger in der letzten ${over.window}, Grenze ${over.limit}, abgelehnt: ${adding}`);
  // Administratoren einmal je Stunde und Absender benachrichtigen (außerhalb dieser Transaktion, die gleich zurückrollt)
  await notifyQuota(user, over);
  throw new UserError(
    `Versandgrenze erreicht: höchstens ${over.limit} Empfänger je ${over.window} (bisher ${over.used}). Bitte später erneut versuchen oder die Grenze (MAIL_LIMIT_HOUR / MAIL_LIMIT_DAY) anpassen lassen.`,
    429,
  );
}

async function notifyQuota(user: UserContext, over: { limit: number; used: number; window: string }) {
  try {
    await db.execute(sql`
      SELECT kraken_notify(kraken_users_with('*', NULL), ${`Versandgrenze erreicht: ${user.name}`},
        ${`${user.name} (${user.login}) wollte mehr als ${over.limit} Empfänger je ${over.window} anschreiben – weitere Mails werden abgelehnt. Missbrauch eines Schlüssels oder Ablaufs? Sonst MAIL_LIMIT_HOUR / MAIL_LIMIT_DAY anpassen.`},
        ${`/m/user/${user.id}`}, 'mail.quota', 'user', ${user.id})
      WHERE NOT EXISTS (SELECT 1 FROM notifications WHERE topic = 'mail.quota' AND model = 'user' AND record_id = ${user.id} AND created_at > now() - interval '1 hour')`);
  } catch (e) {
    quotaLog.error(`Benachrichtigung zur Versandgrenze fehlgeschlagen: ${(e as Error).message}`);
  }
}

/**
 * Freie Empfänger (Automatisierungen, `POST /api/mail`) einschränken: `MAIL_RECIPIENTS=known` erlaubt nur Adressen, die in Kraken
 * bekannt sind – Kontakte (E-Mail, Rechnungsadresse) und Mitarbeitende (dienstlich) der eigenen Unternehmen, Benutzer –
 * sowie alle Adressen der Domains in `MAIL_ALLOWED_DOMAINS` (z. B. „firma.de, partner.de“). Standard `any`: wie bisher.
 */
export function recipientPolicy(env: Record<string, string | undefined> = process.env) {
  const mode = (env.MAIL_RECIPIENTS ?? 'any').trim().toLowerCase() === 'known' ? 'known' : 'any';
  const domains = (env.MAIL_ALLOWED_DOMAINS ?? '')
    .split(/[,;\s]+/)
    .map((d) => d.trim().toLowerCase().replace(/^@/, ''))
    .filter((d) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d));
  return { mode, domains } as const;
}

export async function checkKnownRecipients(tx: Tx, user: UserContext, recipients: string[]) {
  const { mode, domains } = recipientPolicy();
  if (mode !== 'known') return;
  const list = [...new Set(recipients.map((a) => a.trim().toLowerCase()))];
  const rest = list.filter((a) => !domains.includes(a.split('@')[1] ?? ''));
  if (!rest.length) return;
  // als Postgres-Array-Literal übergeben (drizzle würde ein JS-Array in eine Werteliste auflösen); Adressen sind geprüft
  const comp = `{${user.companyIds.map((n) => Number(n)).join(',')}}`;
  const addrs = `{${rest.map((a) => `"${a.replace(/["\\]/g, '')}"`).join(',')}}`;
  const res = await tx.execute(sql`
    SELECT a FROM unnest(${addrs}::text[]) AS a
    WHERE NOT EXISTS (SELECT 1 FROM partners p WHERE p.active AND (p.company_id IS NULL OR p.company_id = ANY(${comp}::int[]))
                        AND (lower(p.email) = a OR a = ANY (regexp_split_to_array(lower(coalesce(p.invoice_email, '')), '[,;[:space:]]+'))))
      AND NOT EXISTS (SELECT 1 FROM employees e WHERE e.active AND (e.company_id IS NULL OR e.company_id = ANY(${comp}::int[])) AND lower(e.work_email) = a)
      AND NOT EXISTS (SELECT 1 FROM users u WHERE u.active AND lower(u.login) = a)`);
  const unknown = (res.rows as { a: string }[]).map((r) => r.a);
  if (unknown.length) {
    quotaLog.warn(`Unbekannte Empfänger abgelehnt (MAIL_RECIPIENTS=known): Benutzer ${user.id} (${user.login}) → ${unknown.join(', ')}`);
    throw new UserError(
      `Nur bekannte Empfänger erlaubt: ${unknown.join(', ')} ist weder Kontakt noch Mitarbeiter oder Benutzer${domains.length ? ` und gehört nicht zu ${domains.join(', ')}` : ''}. Adresse beim Kontakt eintragen oder MAIL_ALLOWED_DOMAINS ergänzen lassen.`,
      400,
      { to: 'Unbekannter Empfänger' },
    );
  }
}

/** E-Mail mit Anhängen in den Postausgang legen (mit Versandgrenze je Absender). */
export async function queueMail(
  tx: Tx,
  user: UserContext,
  m: { to: string; subject: string; message: string; attachmentIds: number[]; model: string; recordId: number; purpose: string; companyId: number | null; replyTo: string | null },
) {
  if (!mailConfigured()) throw new UserError('Der E-Mail-Versand ist nicht eingerichtet (MAIL_SMTP_HOST in der .env)', 409);
  const to = checkRecipients(m.to);
  await checkMailQuota(tx, user, to.length);
  const [row] = await tx
    .insert(mailOutbox)
    .values({
      recipients: to.join(', '),
      replyTo: m.replyTo,
      subject: m.subject.slice(0, 300),
      body: m.message,
      attachmentIds: m.attachmentIds,
      model: m.model,
      recordId: m.recordId,
      purpose: m.purpose,
      companyId: m.companyId,
      createdBy: user.id,
      updatedBy: user.id,
    })
    .returning({ id: mailOutbox.id });
  return { id: row.id, to };
}

/** Rechnung (archiviertes ZUGFeRD-PDF, optional XRechnung-XML) versenden */
export async function sendInvoiceMail(tx: Tx, user: UserContext, id: number, input: { to: string; subject: string; message: string; attachXml?: boolean }) {
  const d = await loadInvoice(tx, id);
  if (d.inv.state === 'draft') throw new UserError('Entwürfe werden nicht versendet – bitte zuerst buchen', 409);
  const files = await tx
    .select({ id: attachments.id, purpose: attachments.purpose })
    .from(attachments)
    .where(and(eq(attachments.model, 'invoice'), eq(attachments.recordId, id), inArray(attachments.purpose, ['invoice_pdf', 'xrechnung'])));
  const pdf = files.find((f) => f.purpose === 'invoice_pdf');
  if (!pdf) throw new UserError('Archiviertes PDF fehlt', 409);
  const xml = input.attachXml ? files.find((f) => f.purpose === 'xrechnung') : undefined;
  return queueMail(tx, user, {
    to: input.to,
    subject: input.subject,
    message: input.message,
    attachmentIds: [pdf.id, ...(xml ? [xml.id] : [])],
    model: 'invoice',
    recordId: id,
    purpose: 'invoice',
    companyId: d.inv.companyId,
    replyTo: d.company?.email ?? null,
  });
}

/** Mahnschreiben plus Rechnung versenden */
export async function sendDunningMail(tx: Tx, user: UserContext, id: number, letterId: number, input: { to: string; subject: string; message: string }) {
  const d = await loadInvoice(tx, id);
  const [pdf] = await tx
    .select({ id: attachments.id })
    .from(attachments)
    .where(and(eq(attachments.model, 'invoice'), eq(attachments.recordId, id), eq(attachments.purpose, 'invoice_pdf')));
  return queueMail(tx, user, {
    to: input.to,
    subject: input.subject,
    message: input.message,
    attachmentIds: [letterId, ...(pdf ? [pdf.id] : [])],
    model: 'invoice',
    recordId: id,
    purpose: 'dunning',
    companyId: d.inv.companyId,
    replyTo: d.company?.email ?? null,
  });
}
