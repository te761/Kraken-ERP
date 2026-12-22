/**
 * E-Mail zu einem Datensatz verschicken (für Anbindungen über die API und die Automatisierungen), z. B. die Bestellung an den
 * Lieferanten. Läuft über den Postausgang (Wiederholung, Vermerk am Datensatz); auf Wunsch mit dem PDF des Datensatzes im Anhang.
 * Empfänger: angegebene Adressen und/oder der Kontakt des Datensatzes (Feld „partnerId“, bei Kontakten der Kontakt selbst).
 * Mit MAIL_RECIPIENTS=known nur Adressen von Kontakten, Mitarbeitenden, Benutzern oder aus MAIL_ALLOWED_DOMAINS;
 * Versandgrenze je Absender siehe billing/mailing.ts (MAIL_LIMIT_HOUR / MAIL_LIMIT_DAY).
 */
import { Body, Controller, ForbiddenException, NotFoundException, Post } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth';
import { checkKnownRecipients, checkRecipients, queueMail } from '../billing/mailing';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import { isModelOn } from '../core/modules';
import { renderRecordPdf } from '../core/recordPdf';
import { RecordsService } from '../core/records.service';
import { getModel, hasPermission } from '../core/registry';
import { userTransaction } from '../core/userTransaction';
import { db } from '../db/client';
import { attachments, companies, partners } from '../db/schema';

const SEND = z.object({
  model: z.string().min(1).max(60),
  recordId: z.number().int().positive(),
  to: z.string().max(1000).optional(),
  toContact: z.boolean().optional(),
  subject: z.string().trim().min(1, 'Betreff fehlt').max(300),
  message: z.string().trim().min(1, 'Text fehlt').max(20000),
  attachPdf: z.boolean().optional(),
  /** mit attachPdf: Dokumentvorlage statt des Standard-PDFs */
  documentId: z.number().int().positive().optional(),
});

export type RecordMail = z.infer<typeof SEND>;

/**
 * E-Mail zum Datensatz in den Postausgang legen. Prüft Leserecht und Sichtbarkeit des Datensatzes, bekannte Empfänger und die
 * Versandgrenze; das Recht „mail.send“ prüft der Aufrufer. `purpose` steht am Postausgang (z. B. „api“, „automation“).
 */
export async function sendRecordMail(records: RecordsService, user: UserContext, p: RecordMail, purpose: string) {
  const def = getModel(p.model);
  if (!def || !(await isModelOn(p.model))) throw new NotFoundException(`Unbekannter Bereich: ${p.model}`);
  if (!hasPermission(user.permissions, def.name, 'read')) throw new ForbiddenException('Keine Leserechte');
  const row = await records.read(def, user, p.recordId); // prüft auch Unternehmen und Existenz

  const to = (p.to ?? '').split(/[,;\s]+/).filter(Boolean);
  if (p.toContact) {
    const partnerId = def.name === 'partner' ? p.recordId : typeof row.partnerId === 'number' ? row.partnerId : null;
    if (!partnerId) throw new UserError(`${def.label} hat keinen Kontakt`, 400, { toContact: 'Kein Kontakt' });
    const [c] = await db.select({ name: partners.name, email: partners.email, invoiceEmail: partners.invoiceEmail }).from(partners).where(eq(partners.id, partnerId));
    const address = (def.name === 'invoice' && c?.invoiceEmail) || c?.email;
    if (!address) throw new UserError(`${c?.name ?? 'Der Kontakt'} hat keine E-Mail-Adresse`, 400, { toContact: 'Keine E-Mail-Adresse' });
    to.push(...address.split(/[,;\s]+/).filter(Boolean));
  }
  if (!to.length) throw new UserError('Keine Empfänger: Adresse angeben oder „an den Kontakt“ wählen', 400, { to: 'Pflicht' });

  const companyId = typeof row.companyId === 'number' ? row.companyId : user.companyId;
  const [company] = await db.select({ email: companies.email }).from(companies).where(eq(companies.id, companyId));
  return userTransaction(user, async (tx) => {
    // freie Adressen nur an Bekannte, wenn so eingestellt (MAIL_RECIPIENTS=known); „an den Kontakt“ ist immer bekannt
    await checkKnownRecipients(tx, user, checkRecipients([...new Set(to)].join(', ')));
    const ids: number[] = [];
    if (p.attachPdf) {
      const { buf, fileName } = await renderRecordPdf(records, def, user, p.recordId, p.documentId);
      const [a] = await tx
        .insert(attachments)
        .values({ model: def.name, recordId: p.recordId, name: fileName, mimeType: 'application/pdf', size: buf.length, purpose: 'mail', data: buf, createdBy: user.id })
        .returning({ id: attachments.id });
      ids.push(a.id);
    }
    const m = await queueMail(tx, user, {
      to: [...new Set(to)].join(', '),
      subject: p.subject,
      message: p.message,
      attachmentIds: ids,
      model: def.name,
      recordId: p.recordId,
      purpose,
      companyId,
      replyTo: company?.email ?? null,
    });
    return { id: m.id, to: m.to, attachments: ids.length };
  });
}

@Controller('mail')
export class MailController {
  constructor(private readonly records: RecordsService) {}

  @Post()
  async send(@CurrentUser() user: UserContext, @Body() body: unknown) {
    if (!user.permissions.has('*') && !user.permissions.has('mail.send')) throw new ForbiddenException('Keine Berechtigung (mail.send)');
    const r = SEND.safeParse(body);
    if (!r.success) throw new UserError(r.error.issues[0]?.message ?? 'Angaben unvollständig', 400);
    return sendRecordMail(this.records, user, r.data, 'api');
  }
}
