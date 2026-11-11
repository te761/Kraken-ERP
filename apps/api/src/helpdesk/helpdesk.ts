/**
 * Kundendienst: Tickets aus E-Mail (eigene Adresse oder „[TK-…]“ im Betreff), Antworten über den Postausgang,
 * Einsatz vor Ort als Aufgabe. Status, Fristen und Benachrichtigungen rechnet die Datenbank (Migration 0066).
 */
import { and, asc, eq, sql } from 'drizzle-orm';
import type { ParsedMail } from 'mailparser';
import type { Tx } from '../db/client';
import { attachments, companies, devices, messages, partners, products, serviceContracts, taskStages, tasks, ticketStages, tickets } from '../db/schema';
import { nextSequence } from '../core/sequences';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import { queueMail } from '../billing/mailing';
import { ensureProject } from '../contracts/contracts';

/** Ticketnummer im Betreff, z. B. „AW: [TK-00012] Heizung fällt aus“ */
export const TICKET_REF = /\[([A-Z][A-Z0-9]{0,9}-[A-Z0-9-]{1,20})\]/;

export const ticketSubject = (number: string | null, name: string) => `[${number ?? ''}] ${name.replace(/^\s*(AW|RE|WG|FW|Fwd):\s*/i, '')}`;

/** Zitat und Signaturtrenner einer Antwort abschneiden, damit im Verlauf nur das Neue steht */
export function stripQuoted(text: string) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  for (const l of lines) {
    if (/^\s*>/.test(l)) break;
    if (/^(Am|On) .{4,120}(schrieb|wrote)[^:]*:\s*$/.test(l.trim())) break;
    if (/^-{2,}\s*(Original|Ursprüngliche) (Message|Nachricht)/i.test(l.trim())) break;
    if (/^(Von|From):\s/.test(l) && out.length > 0) break;
    if (l === '-- ') break;
    out.push(l);
  }
  return out.join('\n').trim().slice(0, 20_000);
}

export async function stageOf(tx: Tx, kind: string) {
  const [s] = await tx
    .select({ id: ticketStages.id })
    .from(ticketStages)
    .where(and(eq(ticketStages.active, true), eq(ticketStages.kind, kind)))
    .orderBy(asc(ticketStages.sequence), asc(ticketStages.id))
    .limit(1);
  return s?.id ?? null;
}

const note = (tx: Tx, id: number, body: string, userId: number) => tx.insert(messages).values({ model: 'ticket', recordId: id, body, createdBy: userId });

export async function findTicketByRef(tx: Tx, subject: string | null | undefined) {
  const ref = subject ? TICKET_REF.exec(subject)?.[1] : null;
  if (!ref) return null;
  const [t] = await tx.select().from(tickets).where(eq(tickets.number, ref)).limit(1);
  return t ?? null;
}

/** Kunde zur Absenderadresse (E-Mail oder Rechnungs-E-Mail), nur bei eindeutigem Treffer */
async function partnerByEmail(tx: Tx, email: string | null, companyId: number) {
  if (!email) return null;
  const rows = await tx
    .select({ id: partners.id })
    .from(partners)
    .where(
      and(
        eq(partners.active, true),
        sql`(${partners.companyId} IS NULL OR ${partners.companyId} = ${companyId})`,
        sql`(lower(${partners.email}) = lower(${email}) OR lower(${partners.invoiceEmail}) LIKE '%' || lower(${email}) || '%')`,
      ),
    )
    .limit(2);
  return rows.length === 1 ? rows[0].id : null;
}

async function attachFiles(tx: Tx, id: number, mail: ParsedMail, userId: number) {
  let n = 0;
  for (const a of mail.attachments) {
    // eingebettete Logos und Signaturbilder weglassen
    if (a.related || (a.contentType.startsWith('image/') && a.size < 15_000)) continue;
    await tx.insert(attachments).values({ model: 'ticket', recordId: id, name: (a.filename || 'anhang').slice(0, 200), mimeType: a.contentType, size: a.size, data: a.content, createdBy: userId });
    n++;
  }
  return n;
}

/**
 * Eingegangene Mail → Ticket. Mit Ticketnummer im Betreff: als Nachricht ans Ticket (wartende/gelöste Tickets gehen
 * zurück in Bearbeitung), sonst neues Ticket.
 */
export async function ticketFromMail(tx: Tx, user: UserContext, m: { mail: ParsedMail; from: string | null; companyId: number; inboxMessageId: number }) {
  const subject = (m.mail.subject ?? '').trim() || '(ohne Betreff)';
  const text = stripQuoted(m.mail.text ?? '');
  const fromName = m.mail.from?.value[0]?.name || null;
  const existing = await findTicketByRef(tx, subject);
  if (existing) {
    const files = await attachFiles(tx, existing.id, m.mail, user.id);
    await note(tx, existing.id, `E-Mail von ${fromName ? `${fromName} <${m.from}>` : m.from}:\n\n${text || '(kein Text)'}${files ? `\n\n${files} Anhang/Anhänge` : ''}`, user.id);
    if (['waiting', 'solved'].includes(existing.state)) {
      const stage = await stageOf(tx, 'progress');
      if (stage) await tx.update(tickets).set({ stageId: stage, updatedAt: new Date(), updatedBy: user.id }).where(eq(tickets.id, existing.id));
    }
    // zuständige Person (sonst Schreibrecht) erfährt die Antwort
    await tx.execute(sql`SELECT kraken_notify(
      CASE WHEN ${existing.userId}::int IS NOT NULL THEN ARRAY[${existing.userId}::int] ELSE kraken_users_with('ticket.write', ${existing.companyId}) END,
      ${`Antwort zu ${existing.number}: ${existing.name}`}, ${text.slice(0, 200)}, ${`/m/ticket/${existing.id}`}, 'ticket_reply', 'ticket', ${existing.id})`);
    return { id: existing.id, number: existing.number, created: false };
  }
  const partnerId = await partnerByEmail(tx, m.from, m.companyId);
  const [t] = await tx
    .insert(tickets)
    .values({
      number: await nextSequence(tx, 'ticket'),
      name: subject.slice(0, 300),
      description: text || null,
      partnerId,
      contactName: fromName?.slice(0, 200) ?? null,
      contactEmail: m.from?.slice(0, 320) ?? null,
      channel: 'email',
      companyId: m.companyId,
      createdBy: user.id,
      updatedBy: user.id,
    })
    .returning({ id: tickets.id, number: tickets.number });
  await attachFiles(tx, t.id, m.mail, user.id);
  await note(tx, t.id, `Aus E-Mail von ${m.from ?? 'unbekannt'} angelegt.`, user.id);
  return { id: t.id, number: t.number, created: true };
}

/** Antwort an den Kunden über den Postausgang; Betreff mit Ticketnummer, damit die Rückantwort zugeordnet wird */
export async function replyTicket(tx: Tx, user: UserContext, id: number, input: { to: string; message: string; wait?: boolean; solve?: boolean }) {
  const [t] = await tx.select().from(tickets).where(eq(tickets.id, id));
  if (!t) throw new UserError('Ticket nicht gefunden', 404);
  if (!input.message?.trim()) throw new UserError('Bitte eine Nachricht schreiben', 400, { message: 'Pflicht' });
  const [c] = await tx.select({ support: companies.supportInbox, email: companies.email }).from(companies).where(eq(companies.id, t.companyId));
  const mail = await queueMail(tx, user, {
    to: input.to,
    subject: ticketSubject(t.number, t.name),
    message: input.message,
    attachmentIds: [],
    model: 'ticket',
    recordId: id,
    purpose: 'ticket',
    companyId: t.companyId,
    replyTo: c?.support ?? c?.email ?? null,
  });
  await note(tx, id, `Antwort an ${mail.to.join(', ')}:\n\n${input.message.trim()}`, user.id);
  const kind = input.solve ? 'solved' : input.wait ? 'waiting' : t.state === 'new' ? 'progress' : null;
  const stage = kind ? await stageOf(tx, kind) : null;
  await tx
    .update(tickets)
    .set({ firstResponseAt: t.firstResponseAt ?? new Date(), ...(stage ? { stageId: stage } : {}), userId: t.userId ?? user.id, updatedAt: new Date(), updatedBy: user.id })
    .where(eq(tickets.id, id));
  return mail;
}

/** Einsatz vor Ort: Aufgabe mit Adresse (Gerät, sonst Kunde), Formular und Ticketnummer als Beleg */
export async function ticketTask(tx: Tx, user: UserContext, id: number, input: { deadline?: string | null; hours?: number | null; formTemplateId?: number | null; note?: string | null }) {
  const [t] = await tx.select().from(tickets).where(eq(tickets.id, id));
  if (!t) throw new UserError('Ticket nicht gefunden', 404);
  if (t.taskId) throw new UserError('Zum Ticket gibt es schon einen Einsatz', 409);
  if (!t.partnerId) throw new UserError('Bitte zuerst den Kunden eintragen – der Einsatz braucht eine Adresse', 400, { partnerId: 'Pflicht für den Einsatz' });
  const [p] = await tx.select({ street: partners.street, zip: partners.zip, city: partners.city }).from(partners).where(eq(partners.id, t.partnerId));
  const [d] = t.deviceId
    ? await tx
        .select({ street: devices.siteStreet, zip: devices.siteZip, city: devices.siteCity, serial: devices.serialNumber, name: products.name })
        .from(devices)
        .innerJoin(products, eq(products.id, devices.productId))
        .where(eq(devices.id, t.deviceId))
    : [];
  let projectId = t.projectId;
  if (!projectId && t.serviceContractId) {
    const [c] = await tx.select().from(serviceContracts).where(eq(serviceContracts.id, t.serviceContractId));
    if (c) projectId = await ensureProject(tx, c, user.id);
  }
  const [stage] = await tx.select({ id: taskStages.id }).from(taskStages).where(and(eq(taskStages.active, true), eq(taskStages.closed, false))).orderBy(asc(taskStages.sequence)).limit(1);
  const [task] = await tx
    .insert(tasks)
    .values({
      number: await nextSequence(tx, 'task'),
      name: `${t.number}: ${t.name}`.slice(0, 200),
      projectId,
      partnerId: t.partnerId,
      siteStreet: d?.street || p.street,
      siteZip: d?.street ? d.zip : p.zip,
      siteCity: d?.street ? d.city : p.city,
      stageId: stage?.id ?? null,
      deadline: input.deadline || null,
      allocatedHours: input.hours != null ? String(input.hours) : null,
      formTemplateId: input.formTemplateId ?? null,
      serviceContractId: t.serviceContractId,
      voucherNumber: t.number,
      description: [
        `Einsatz zu Ticket ${t.number}.`,
        d?.serial ? `Gerät: ${d.name}, Seriennummer ${d.serial}` : '',
        t.contactName || t.contactPhone ? `Ansprechpartner: ${[t.contactName, t.contactPhone].filter(Boolean).join(', ')}` : '',
        t.description ?? '',
        input.note ?? '',
      ]
        .filter(Boolean)
        .join('\n\n'),
      companyId: t.companyId,
      createdBy: user.id,
      updatedBy: user.id,
    })
    .returning({ id: tasks.id, number: tasks.number });
  const progress = t.state === 'new' ? await stageOf(tx, 'progress') : null;
  await tx
    .update(tickets)
    .set({ taskId: task.id, projectId, ...(progress ? { stageId: progress } : {}), updatedAt: new Date(), updatedBy: user.id })
    .where(eq(tickets.id, id));
  await note(tx, id, `Einsatz vor Ort ${task.number} angelegt${input.deadline ? ` (bis ${new Date(`${input.deadline}T12:00:00Z`).toLocaleDateString('de-DE', { timeZone: 'UTC' })})` : ''}.`, user.id);
  return task;
}
