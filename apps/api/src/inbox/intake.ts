/**
 * Posteingang für Eingangsrechnungen: E-Mail → Belege → Eingangsrechnung „In Prüfung“.
 *
 * Ablauf je Beleg: lesen (E-Rechnung exakt, sonst PDF-Text bzw. Texterkennung) → Lieferant (USt-IdNr., IBAN, Absender,
 * Name), Bestellung (Nummer im Beleg), Nummer, Datum, Fälligkeit, Summen → Rechnung mit Positionen (aus der E-Rechnung,
 * sonst Geliefertes aus der Bestellung, sonst Summe je Steuersatz). Die Datenbank gleicht danach Bestellung, Wareneingang
 * und „Summe laut Beleg“ ab. Nichts wird freigegeben – ein Mensch prüft immer.
 */
import { createHash } from 'node:crypto';
import { and, desc, eq, gte, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { simpleParser, type ParsedMail } from 'mailparser';
import { Logger } from '@nestjs/common';
import { db, pool, Tx } from '../db/client';
import { attachments, companies, inboxMessages, ticketTeams, messages, partnerBanks, partners, products, purchaseOrderLines, purchaseOrders, users, vendorBillLines, vendorBills } from '../db/schema';
import { nextSequence } from '../core/sequences';
import type { UserContext } from '../core/model';
import { linesFromOrder } from '../models/vendorbills';
import { isModuleOn } from '../core/modules';
import { errText } from '../core/logsafe';
import { TICKET_REF, ticketFromMail } from '../helpdesk/helpdesk';
import { EInvoice } from './einvoice';
import { Extracted, extractFromText, totalsConsistent } from './extract';
import { DocumentFile, isImage, isPdf, isXml, readDocument, ReadResult } from './reader';

const FREEMAIL = /^(gmail|googlemail|gmx|web|t-online|outlook|hotmail|yahoo|icloud|me|aol|freenet|posteo|mailbox|proton|protonmail)\./i;
const de = (n: number) => n.toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const r2 = (n: number) => Math.round(n * 100) / 100;
const fmtDate = (iso: string) => iso.split('-').reverse().join('.');

/* ───────────── Systembenutzer ───────────── */

let systemUserCache: UserContext | null = null;

/** „Posteingang“ – erscheint im Verlauf, kann sich nicht anmelden. */
export async function inboxUser(): Promise<UserContext> {
  if (systemUserCache) return systemUserCache;
  const [main] = await db.select().from(companies).orderBy(companies.id).limit(1);
  let [u] = await db.select().from(users).where(eq(users.login, 'posteingang@system.local'));
  if (!u) {
    [u] = await db
      .insert(users)
      .values({ login: 'posteingang@system.local', name: 'Posteingang', companyId: main.id, active: false, passwordHash: null })
      .onConflictDoNothing()
      .returning();
    u ??= (await db.select().from(users).where(eq(users.login, 'posteingang@system.local')))[0];
  }
  const all = await db.select({ id: companies.id }).from(companies);
  systemUserCache = { id: u.id, name: u.name, login: u.login, companyId: main.id, companyIds: all.map((c) => c.id), permissions: new Set(['*']) };
  return systemUserCache;
}

/* ───────────── Lieferant und Bestellung erkennen ───────────── */

interface Hints {
  vatIds: string[];
  ibans: string[];
  email: string | null;
  name: string | null;
  text: string;
}

async function findSupplier(tx: Tx, companyId: number, h: Hints): Promise<{ id: number; name: string; via: string } | null> {
  const [own] = await tx.select({ vat: companies.vatId, iban: companies.iban }).from(companies).where(eq(companies.id, companyId));
  const norm = (v: string | null | undefined) => (v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const vatIds = h.vatIds.map(norm).filter((v) => v && v !== norm(own?.vat));
  const ibans = h.ibans.map(norm).filter((v) => v && v !== norm(own?.iban));
  const visible = or(isNull(partners.companyId), eq(partners.companyId, companyId));
  const commercial = async (id: number) => {
    const [p] = await tx.select({ id: partners.id, parentId: partners.parentId, name: partners.name }).from(partners).where(eq(partners.id, id));
    if (p?.parentId) {
      const [parent] = await tx.select({ id: partners.id, name: partners.name }).from(partners).where(eq(partners.id, p.parentId));
      return parent;
    }
    return p;
  };
  if (vatIds.length) {
    const [p] = await tx
      .select({ id: partners.id })
      .from(partners)
      .where(and(eq(partners.active, true), visible, sql`regexp_replace(upper(${partners.vatId}), '[^A-Z0-9]', '', 'g') IN (SELECT jsonb_array_elements_text(${JSON.stringify(vatIds)}::jsonb))`))
      .orderBy(partners.parentId, partners.id)
      .limit(1);
    if (p) return { ...(await commercial(p.id)), via: 'USt-IdNr.' };
  }
  if (ibans.length) {
    const [b] = await tx
      .select({ id: partnerBanks.partnerId })
      .from(partnerBanks)
      .innerJoin(partners, eq(partners.id, partnerBanks.partnerId))
      .where(and(eq(partnerBanks.active, true), eq(partners.active, true), visible, sql`${partnerBanks.iban} IN (SELECT jsonb_array_elements_text(${JSON.stringify(ibans)}::jsonb))`))
      .limit(1);
    if (b) return { ...(await commercial(b.id)), via: 'IBAN' };
  }
  const email = h.email?.toLowerCase().trim();
  if (email) {
    const [p] = await tx.select({ id: partners.id }).from(partners).where(and(eq(partners.active, true), visible, sql`lower(${partners.email}) = ${email}`)).limit(1);
    if (p) return { ...(await commercial(p.id)), via: 'Absenderadresse' };
    const domain = email.split('@')[1];
    if (domain && !FREEMAIL.test(domain)) {
      const [d] = await tx
        .select({ id: partners.id })
        .from(partners)
        .where(and(eq(partners.active, true), visible, sql`split_part(lower(${partners.email}), '@', 2) = ${domain}`))
        .orderBy(desc(partners.isSupplier), partners.parentId)
        .limit(1);
      if (d) return { ...(await commercial(d.id)), via: `Absender-Domain ${domain}` };
    }
  }
  // Name eines Lieferanten im Briefkopf (oberer Teil des Belegs) bzw. aus der E-Rechnung
  const head = (h.name ? `${h.name}\n` : '') + h.text.slice(0, 2500);
  const flat = head.toLowerCase().replace(/\s+/g, ' ');
  const suppliers = await tx
    .select({ id: partners.id, name: partners.name })
    .from(partners)
    .where(and(eq(partners.active, true), eq(partners.isSupplier, true), isNull(partners.parentId), visible));
  const hit = suppliers
    .filter((s) => s.name.length >= 5 && flat.includes(s.name.toLowerCase().replace(/\s+/g, ' ')))
    .sort((a, b) => b.name.length - a.name.length)[0];
  return hit ? { ...hit, via: 'Name im Briefkopf' } : null;
}

async function findOrder(tx: Tx, companyId: number, text: string, ref: string | null, partnerId: number | null) {
  const open = await tx
    .select({ id: purchaseOrders.id, number: purchaseOrders.number, partnerId: purchaseOrders.partnerId })
    .from(purchaseOrders)
    .where(and(eq(purchaseOrders.companyId, companyId), inArray(purchaseOrders.state, ['approved', 'sent', 'received']), eq(purchaseOrders.active, true)));
  const flat = text.toUpperCase().replace(/\s+/g, '');
  const candidates = open.filter((o) => o.number && ((ref && ref.toUpperCase().includes(o.number.toUpperCase())) || flat.includes(o.number.toUpperCase())));
  return candidates.find((o) => !partnerId || o.partnerId === partnerId) ?? null;
}

/* ───────────── Beleg → Eingangsrechnung ───────────── */

export interface IntakeOptions {
  companyId: number;
  source: 'email' | 'upload';
  user: UserContext;
  inboxMessageId?: number | null;
  mailFrom?: string | null;
  /** vorhandene Rechnung ergänzen („Beleg einlesen“) statt neu anlegen */
  billId?: number;
  /** laufende Transaktion (Aktion am Datensatz) */
  tx?: Tx;
}

export type IntakeResult =
  | { status: 'created' | 'updated'; billId: number; number: string; vendorRef: string | null }
  | { status: 'duplicate'; billId: number; number: string; reason: string }
  | { status: 'skipped'; reason: string };

const rateOf = (r: number) => (r >= 18 ? '19' : r >= 6 && r < 8 ? '7' : r === 0 ? '0' : '19');

/** Belegdaten unabhängig von der Quelle */
interface DocData {
  number: string | null;
  issueDate: string | null;
  dueDate: string | null;
  dueDays: number | null;
  net: number | null;
  tax: number | null;
  gross: number | null;
  reverseCharge: boolean;
  isCreditNote: boolean;
  orderRef: string | null;
  seller: Hints;
  einvoice: EInvoice | null;
  taxRates: Extracted['taxRates'];
}

function docData(read: ReadResult, mailFrom: string | null): DocData {
  if (read.einvoice) {
    const e = read.einvoice;
    return {
      number: e.number,
      issueDate: e.issueDate,
      dueDate: e.dueDate,
      dueDays: null,
      net: e.net,
      tax: e.reverseCharge ? 0 : e.tax,
      gross: e.gross,
      reverseCharge: e.reverseCharge,
      isCreditNote: e.isCreditNote,
      orderRef: e.orderRef,
      seller: { vatIds: e.seller.vatId ? [e.seller.vatId] : [], ibans: e.seller.iban ? [e.seller.iban] : [], email: e.seller.email ?? mailFrom, name: e.seller.name, text: '' },
      einvoice: e,
      taxRates: [],
    };
  }
  const x = extractFromText(read.text);
  let { net, tax, gross } = x;
  if (gross === null && net !== null && tax !== null) gross = r2(net + tax);
  if (net === null && gross !== null && tax !== null) net = r2(gross - tax);
  if (x.reverseCharge && net === null && gross !== null) net = gross;
  return {
    number: x.number,
    issueDate: x.issueDate,
    dueDate: x.dueDate,
    dueDays: x.dueDays,
    net,
    tax: x.reverseCharge ? 0 : tax,
    gross: x.reverseCharge ? (net ?? gross) : gross,
    reverseCharge: x.reverseCharge,
    isCreditNote: x.isCreditNote,
    orderRef: null,
    seller: { vatIds: x.vatIds, ibans: x.ibans, email: mailFrom, name: null, text: read.text },
    einvoice: null,
    taxRates: x.taxRates,
  };
}

export async function billFromDocument(file: DocumentFile, opts: IntakeOptions): Promise<IntakeResult> {
  const hash = createHash('sha256').update(file.data).digest('hex');
  const conn = opts.tx ?? db;
  const [same] = await conn
    .select({ id: vendorBills.id, number: vendorBills.number })
    .from(vendorBills)
    .where(and(eq(vendorBills.documentHash, hash), eq(vendorBills.active, true), sql`${vendorBills.state} <> 'cancelled'`));
  if (same && same.id !== opts.billId) return { status: 'duplicate', billId: same.id, number: same.number!, reason: 'derselbe Beleg ist schon erfasst' };

  // Lesen (Texterkennung kann Sekunden dauern) – außerhalb der Transaktion
  const read = await readDocument(file);
  if (!read) return { status: 'skipped', reason: `${file.name}: keine Rechnung erkannt` };
  read.text = noNul(read.text);
  const d = docData(read, opts.mailFrom ?? null);
  if (!read.einvoice && !d.number && d.gross === null && d.net === null) {
    return { status: 'skipped', reason: `${file.name}: weder Rechnungsnummer noch Rechnungsbetrag gefunden` };
  }

  return conn.transaction(async (tx) => {
    const notes: string[] = [];
    const how = {
      xrechnung: 'E-Rechnung (XRechnung) – Daten exakt übernommen',
      zugferd: 'E-Rechnung (ZUGFeRD/Factur-X, im PDF eingebettet) – Daten exakt übernommen',
      pdf: 'Text aus dem PDF gelesen',
      ocr: `Texterkennung (Scan/Foto), Sicherheit ${read.confidence ?? 0} %`,
    }[read.kind];
    notes.push(`Gelesen: ${file.name} – ${how}.`);

    const supplier = await findSupplier(tx, opts.companyId, d.seller);
    notes.push(supplier ? `Lieferant: ${supplier.name} (erkannt über ${supplier.via}).` : `Lieferant: nicht erkannt${d.seller.name ? ` („${d.seller.name}“ ist nicht als Kontakt angelegt)` : ''} – bitte eintragen.`);
    const order = await findOrder(tx, opts.companyId, read.text, d.orderRef, supplier?.id ?? null);
    if (order) notes.push(`Bestellung: ${order.number} (im Beleg gefunden).`);
    const partnerId = supplier?.id ?? order?.partnerId ?? null;

    if (d.number) notes.push(`Rechnungsnummer: ${d.number}.`);
    else notes.push('Rechnungsnummer: nicht gefunden – bitte eintragen.');
    if (d.issueDate) notes.push(`Rechnungsdatum: ${fmtDate(d.issueDate)}.`);
    let dueDate = d.dueDate;
    if (!dueDate && d.issueDate && d.dueDays) {
      const t = new Date(`${d.issueDate}T12:00:00Z`);
      t.setUTCDate(t.getUTCDate() + d.dueDays);
      dueDate = t.toISOString().slice(0, 10);
    }
    if (dueDate) notes.push(`Fällig: ${fmtDate(dueDate)}.`);
    if (d.gross !== null) {
      const sums = `netto ${d.net !== null ? de(d.net) : '?'} € + USt ${d.tax !== null ? de(d.tax) : '?'} € = ${de(d.gross)} €`;
      notes.push(`Summen laut Beleg: ${sums}${read.einvoice ? '' : totalsConsistent(d) ? ' (in sich stimmig).' : ' (nicht vollständig erkannt – bitte prüfen).'}`);
    }
    if (d.reverseCharge) notes.push('Hinweis im Beleg: Steuerschuldnerschaft des Leistungsempfängers (§ 13b).');
    if (d.isCreditNote) notes.push('Der Beleg ist eine Gutschrift – Beträge negativ übernommen.');
    const sign = d.isCreditNote ? -1 : 1;

    const values = {
      partnerId,
      purchaseOrderId: order?.id ?? null,
      vendorRef: d.number?.slice(0, 100) ?? null,
      invoiceDate: d.issueDate,
      dueDate,
      reverseCharge: d.reverseCharge,
      documentNet: d.net !== null ? (sign * Math.abs(d.net)).toFixed(2) : null,
      documentTotal: d.gross !== null ? (sign * Math.abs(d.gross)).toFixed(2) : null,
      documentText: read.einvoice ? null : read.text.slice(0, 200_000),
      documentHash: hash,
    };

    // Anlegen bzw. ergänzen; was die Datenbank ablehnt (z. B. Datum in der Zukunft), bleibt leer und steht im Protokoll
    let billId = opts.billId ?? null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await tx.execute(sql`SAVEPOINT intake`);
        if (billId) {
          const [cur] = await tx.select().from(vendorBills).where(eq(vendorBills.id, billId));
          const patch: Record<string, unknown> = { updatedBy: opts.user.id, updatedAt: new Date(), documentHash: hash, intakeNotes: notes.join('\n') };
          // nur leere Felder füllen – Eingaben bleiben
          for (const [k, v] of Object.entries(values)) if (v !== null && (cur as Record<string, unknown>)[k] == null && k !== 'documentHash') patch[k] = v;
          await tx.update(vendorBills).set(patch).where(eq(vendorBills.id, billId));
        } else {
          const number = await nextSequence(tx, 'vendor_bill');
          const [b] = await tx
            .insert(vendorBills)
            .values({
              ...values,
              number,
              source: opts.source,
              intakeNotes: notes.join('\n'),
              inboxMessageId: opts.inboxMessageId ?? null,
              companyId: opts.companyId,
              createdBy: opts.user.id,
              updatedBy: opts.user.id,
            })
            .returning({ id: vendorBills.id });
          billId = b.id;
        }
        await tx.execute(sql`RELEASE SAVEPOINT intake`);
        break;
      } catch (err) {
        await tx.execute(sql`ROLLBACK TO SAVEPOINT intake`);
        const pg = (err as { cause?: { code?: string; hint?: string; message?: string } }).cause;
        if (pg?.code === 'KR409' && pg.hint === 'vendorRef' && !opts.billId) {
          // schon erfasst (z. B. von Hand): Beleg dort anhängen statt doppelt anlegen
          const [dup] = await tx
            .select({ id: vendorBills.id, number: vendorBills.number })
            .from(vendorBills)
            .where(and(eq(vendorBills.partnerId, partnerId!), sql`lower(${vendorBills.vendorRef}) = lower(${values.vendorRef})`, sql`${vendorBills.state} <> 'cancelled'`, eq(vendorBills.active, true)));
          await attach(tx, dup.id, file, opts.user.id);
          await note(tx, dup.id, `Beleg ${file.name} erneut erhalten${opts.mailFrom ? ` (E-Mail von ${opts.mailFrom})` : ''} – als Datei angehängt, keine neue Rechnung.`, opts.user.id);
          return { status: 'duplicate', billId: dup.id, number: dup.number!, reason: `Rechnung ${values.vendorRef} ist schon als ${dup.number} erfasst` };
        }
        const field = ({ invoiceDate: 'invoiceDate', dueDate: 'dueDate', vendorRef: 'vendorRef', purchaseOrderId: 'purchaseOrderId' } as Record<string, keyof typeof values>)[pg?.hint ?? ''];
        if (!field || values[field] === null || attempt === 3) throw err;
        notes.push(`${pg?.message ?? 'Abgelehnt'} – Feld „${field}“ bitte von Hand eintragen.`);
        (values as Record<string, unknown>)[field] = null;
        if (field === 'purchaseOrderId') values.partnerId = supplier?.id ?? null;
      }
    }
    const id = billId!;

    // Positionen – nur, wenn die Rechnung noch keine hat
    const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(vendorBillLines).where(and(eq(vendorBillLines.billId, id), eq(vendorBillLines.active, true)));
    if (n === 0) {
      const added = await addLines(tx, id, d, order?.id ?? null, opts.user, sign);
      notes.push(added);
    }
    await tx.update(vendorBills).set({ intakeNotes: notes.join('\n') }).where(eq(vendorBills.id, id));
    await attach(tx, id, file, opts.user.id);
    await note(tx, id, notes.join('\n'), opts.user.id);
    const [b] = await tx.select({ number: vendorBills.number, vendorRef: vendorBills.vendorRef }).from(vendorBills).where(eq(vendorBills.id, id));
    return { status: opts.billId ? 'updated' : 'created', billId: id, number: b.number!, vendorRef: b.vendorRef };
  });
}

async function addLines(tx: Tx, billId: number, d: DocData, orderId: number | null, user: UserContext, sign: number): Promise<string> {
  const base = { billId, createdBy: user.id, updatedBy: user.id };
  if (d.einvoice?.lines.length) {
    // Bestellpositionen über Produkt-/Artikelnummer oder gleichen Text zuordnen
    const poLines = orderId
      ? await tx
          .select({ id: purchaseOrderLines.id, description: purchaseOrderLines.description, code: products.defaultCode, productId: purchaseOrderLines.productId })
          .from(purchaseOrderLines)
          .leftJoin(products, eq(products.id, purchaseOrderLines.productId))
          .where(and(eq(purchaseOrderLines.orderId, orderId), eq(purchaseOrderLines.active, true)))
      : [];
    let linked = 0;
    let seq = 10;
    for (const l of d.einvoice.lines) {
      const desc = l.description.toLowerCase();
      const po = poLines.find((p) => (l.sellerCode && p.code && p.code.toUpperCase() === l.sellerCode.toUpperCase()) || p.description.toLowerCase() === desc);
      if (po) linked++;
      await tx.insert(vendorBillLines).values({
        ...base,
        description: l.description.slice(0, 500),
        quantity: String(sign * Math.abs(l.quantity)),
        unitPrice: (Math.round(l.unitPrice * 10000) / 10000).toString(),
        taxRate: rateOf(l.taxRate),
        purchaseLineId: po?.id ?? null,
        productId: po?.productId ?? null,
        sequence: seq,
      });
      seq += 10;
    }
    return `Positionen: ${d.einvoice.lines.length} aus der E-Rechnung${orderId ? `, davon ${linked} der Bestellung zugeordnet` : ''}.`;
  }
  if (orderId) {
    const n = await linesFromOrder({ tx, user, nextSequence: (c) => nextSequence(tx, c) }, billId, orderId);
    if (n) return `Positionen: ${n} aus der Bestellung (Geliefertes, noch nicht Berechnetes) – bitte mit dem Beleg vergleichen.`;
  }
  // Summe je Steuersatz als Platzhalter-Position
  const rates = d.taxRates.filter((t) => t.tax !== null && t.rate > 0);
  if (rates.length && !d.reverseCharge) {
    for (const t of rates) {
      const net = r2((t.tax! * 100) / t.rate);
      await tx.insert(vendorBillLines).values({ ...base, description: `Rechnungsbetrag laut Beleg (${t.rate} % USt)`, quantity: String(sign), unitPrice: net.toFixed(2), taxRate: rateOf(t.rate) });
    }
    return 'Positionen: Rechnungsbetrag je Steuersatz – bitte bei Bedarf aufteilen und Konten prüfen.';
  }
  if (d.net !== null) {
    const rate = d.reverseCharge ? '19' : d.tax && d.net ? rateOf(Math.round((d.tax / d.net) * 100)) : '19';
    await tx.insert(vendorBillLines).values({ ...base, description: 'Rechnungsbetrag laut Beleg', quantity: String(sign), unitPrice: Math.abs(d.net).toFixed(2), taxRate: rate });
    return 'Positionen: Rechnungsbetrag als eine Position – bitte bei Bedarf aufteilen.';
  }
  if (d.gross !== null) {
    await tx.insert(vendorBillLines).values({ ...base, description: 'Rechnungsbetrag laut Beleg (19 % angenommen)', quantity: String(sign), unitPrice: r2(Math.abs(d.gross) / 1.19).toFixed(2), taxRate: '19' });
    return 'Positionen: nur der Bruttobetrag war lesbar – 19 % USt angenommen, bitte prüfen.';
  }
  return 'Positionen: keine erkannt – bitte erfassen.';
}

async function attach(tx: Tx, billId: number, f: DocumentFile, userId: number) {
  // ein zweiter Durchgang derselben E-Mail hängt nichts doppelt an
  const [there] = await tx
    .select({ id: attachments.id })
    .from(attachments)
    .where(and(eq(attachments.model, 'vendor_bill'), eq(attachments.recordId, billId), eq(attachments.name, f.name.slice(0, 255)), eq(attachments.size, f.data.length), sql`sha256(${attachments.data}) = sha256(${f.data})`))
    .limit(1);
  if (there) return;
  await tx.insert(attachments).values({ model: 'vendor_bill', recordId: billId, name: f.name.slice(0, 255), mimeType: f.mimeType.slice(0, 100), size: f.data.length, purpose: 'invoice_document', data: f.data, createdBy: userId });
}
async function note(tx: Tx, billId: number, text: string, userId: number) {
  await tx.insert(messages).values({ model: 'vendor_bill', recordId: billId, body: text, createdBy: userId });
}

/* ───────────── E-Mails ───────────── */

const MAX_MAIL = 30 * 1024 * 1024;

const LOCAL_CHAR = /[\w.+-]/;
const DOMAIN_CHAR = /[\w.-]/;
const RECIPIENT_HEADER = /^(?:to|delivered-to|x-original-to):/i;

/**
 * Empfänger aus den Kopfzeilen To, Delivered-To und X-Original-To (die erste Adresse je Zeile), falls der
 * einliefernde Dienst sie nicht mitschickt. Bewusst ohne Suchmuster mit Rückverfolgung: der Inhalt kommt von außen,
 * eine lange Zeile ohne „@“ darf nicht minutenlang rechnen lassen. Jedes Zeichen wird höchstens zweimal angesehen.
 */
export function headerRecipients(raw: Buffer): string[] {
  const out: string[] = [];
  for (const line of raw.subarray(0, 64 * 1024).toString('latin1').split(/[\r\n]/)) {
    const start = RECIPIENT_HEADER.exec(line)?.[0].length;
    if (start === undefined) continue;
    for (let at = line.indexOf('@', start); at >= 0; at = line.indexOf('@', at + 1)) {
      let from = at;
      while (from > start && LOCAL_CHAR.test(line[from - 1])) from--;
      let to = at + 1;
      while (to < line.length && DOMAIN_CHAR.test(line[to])) to++;
      if (from < at && to > at + 1) {
        out.push(line.slice(from, to));
        break;
      }
    }
  }
  return out;
}

/** Nullzeichen kann PostgreSQL nicht speichern */
const noNul = (s: string) => s.replaceAll('\0', '');

/** Inhalt ohne Kopfzeilen: Schickt der Mailserver eine E-Mail noch einmal, ändern sich nur die Kopfzeilen (Received …) */
function bodyHash(raw: Buffer) {
  const crlf = raw.indexOf('\r\n\r\n');
  const lf = raw.indexOf('\n\n');
  const at = crlf >= 0 && (lf < 0 || crlf < lf) ? crlf + 4 : lf >= 0 ? lf + 2 : 0;
  return createHash('sha256').update(raw.subarray(at)).digest('hex');
}

/**
 * Mail speichern (unverändert als .eml am Eintrag). Dieselbe E-Mail noch einmal → nichts Neues. Die Message-ID allein genügt dafür
 * nicht: Manche Programme vergeben immer dieselbe, und eine E-Mail an zwei Adressen kommt oft einzeln je Adresse an.
 */
export async function storeMail(raw: Buffer, envelope: { from?: string | null; to: string[] }): Promise<{ id: number; duplicate: boolean }> {
  if (raw.length > MAX_MAIL) throw new Error('E-Mail zu groß');
  const head = raw.subarray(0, 64 * 1024).toString('latin1');
  const header = (name: string) => new RegExp(`^${name}:[ \\t]*((?:.*)(?:\\r?\\n[ \\t].*)*)`, 'im').exec(head)?.[1].replace(/\r?\n[ \t]+/g, ' ').replaceAll('\0', '').trim() || null;
  let messageId = header('Message-ID')?.slice(0, 400) ?? `kraken-${createHash('sha256').update(raw).digest('hex')}`;
  const company = await companyFor(envelope.to);
  const user = await inboxUser();
  const to = envelope.to.map((a) => a.toLowerCase().trim());
  return db.transaction(async (tx) => {
    // gleichzeitige Zustellungen derselben E-Mail nacheinander
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('kraken_inbox_store'), hashtext(${messageId}))`);
    const [first] = await tx
      .select({ id: inboxMessages.id, mailTo: inboxMessages.mailTo, data: attachments.data })
      .from(inboxMessages)
      .innerJoin(attachments, and(eq(attachments.model, 'inbox_message'), eq(attachments.recordId, inboxMessages.id), eq(attachments.purpose, 'email')))
      .where(eq(inboxMessages.messageId, messageId));
    if (first) {
      // weitere E-Mails mit derselben Message-ID stehen als „<Message-ID>#<Inhalt>:<Empfänger>“
      const hash = bodyHash(raw);
      const variant = `${messageId}#${hash.slice(0, 32)}:`;
      const same = await tx.select({ id: inboxMessages.id, mailTo: inboxMessages.mailTo }).from(inboxMessages).where(sql`starts_with(${inboxMessages.messageId}, ${variant})`);
      if (bodyHash(first.data) === hash) same.unshift(first);
      const had = same.flatMap((k) => (k.mailTo ?? '').toLowerCase().split(',').map((a) => a.trim()));
      if (same.length && to.every((a) => had.includes(a))) return { id: same[0].id, duplicate: true };
      messageId = variant + createHash('sha256').update(to.join(',')).digest('hex').slice(0, 16);
    }
    const [row] = await tx
      .insert(inboxMessages)
      .values({
        messageId,
        mailFrom: envelope.from?.slice(0, 320) ?? null,
        mailTo: envelope.to.join(', ').slice(0, 1000),
        // steht schon da, falls sich die E-Mail nicht lesen lässt
        subject: header('Subject')?.slice(0, 500) ?? null,
        size: raw.length,
        companyId: company,
        createdBy: user.id,
        updatedBy: user.id,
      })
      .onConflictDoNothing({ target: inboxMessages.messageId })
      .returning({ id: inboxMessages.id });
    if (!row) {
      const [old] = await tx.select({ id: inboxMessages.id }).from(inboxMessages).where(eq(inboxMessages.messageId, messageId));
      return { id: old.id, duplicate: true };
    }
    await tx.insert(attachments).values({ model: 'inbox_message', recordId: row.id, name: 'original.eml', mimeType: 'message/rfc822', size: raw.length, purpose: 'email', data: raw, createdBy: user.id });
    return { id: row.id, duplicate: false };
  });
}

/** Empfängeradresse → Unternehmen (Einstellungen › Unternehmen › Rechnungseingang), sonst das erste */
async function companyFor(to: string[]) {
  const addrs = to.map((a) => a.toLowerCase().trim());
  if (addrs.length) {
    const [c] = await db
      .select({ id: companies.id })
      .from(companies)
      .where(sql`lower(${companies.invoiceInbox}) IN (SELECT jsonb_array_elements_text(${JSON.stringify(addrs)}::jsonb)) OR lower(${companies.supportInbox}) IN (SELECT jsonb_array_elements_text(${JSON.stringify(addrs)}::jsonb))`)
      .limit(1);
    if (c) return c.id;
    const [t] = await db
      .select({ id: ticketTeams.companyId })
      .from(ticketTeams)
      .where(sql`${ticketTeams.companyId} IS NOT NULL AND ${ticketTeams.email} IN (SELECT jsonb_array_elements_text(${JSON.stringify(addrs)}::jsonb))`)
      .limit(1);
    if (t?.id) return t.id;
  }
  const [main] = await db.select({ id: companies.id }).from(companies).orderBy(companies.id).limit(1);
  return main.id;
}

export async function acceptsRecipient(address: string) {
  const a = address.toLowerCase().trim();
  const [c] = await db
    .select({ id: companies.id })
    .from(companies)
    .where(sql`lower(${companies.invoiceInbox}) = ${a} OR (lower(${companies.supportInbox}) = ${a} AND ${isModuleOn('helpdesk')})`)
    .limit(1);
  if (c) return true;
  if (!isModuleOn('helpdesk')) return false;
  const [t] = await db.select({ id: ticketTeams.id }).from(ticketTeams).where(and(eq(ticketTeams.email, a), eq(ticketTeams.active, true))).limit(1);
  return !!t;
}

async function isInvoiceInbox(mailTo: string | null) {
  const addrs = (mailTo ?? '').split(',').map((a) => a.toLowerCase().trim()).filter(Boolean);
  if (!addrs.length) return false;
  const [c] = await db.select({ id: companies.id }).from(companies).where(sql`lower(${companies.invoiceInbox}) IN (SELECT jsonb_array_elements_text(${JSON.stringify(addrs)}::jsonb))`).limit(1);
  return !!c;
}

/**
 * An ein Ticket-Team gerichtet? Adresse eines Teams → dieses Team; Kundendienst-Adresse des Unternehmens →
 * erstes externes Team (null, wenn es keins gibt). undefined = keine Ticket-Adresse.
 */
async function ticketTeamFor(mailTo: string | null): Promise<number | null | undefined> {
  const addrs = (mailTo ?? '').split(',').map((a) => a.toLowerCase().trim()).filter(Boolean);
  if (!addrs.length) return undefined;
  const list = sql`(SELECT jsonb_array_elements_text(${JSON.stringify(addrs)}::jsonb))`;
  const [t] = await db.select({ id: ticketTeams.id }).from(ticketTeams).where(sql`${ticketTeams.active} AND ${ticketTeams.email} IN ${list}`).limit(1);
  if (t) return t.id;
  const [c] = await db.select({ id: companies.id }).from(companies).where(sql`lower(${companies.supportInbox}) IN ${list}`).limit(1);
  if (!c) return undefined;
  const [ext] = await db
    .select({ id: ticketTeams.id })
    .from(ticketTeams)
    .where(sql`${ticketTeams.active} AND NOT ${ticketTeams.internal} AND (${ticketTeams.companyId} IS NULL OR ${ticketTeams.companyId} = ${c.id})`)
    .orderBy(ticketTeams.sequence, ticketTeams.id)
    .limit(1);
  return ext?.id ?? null;
}

const log = new Logger('Posteingang');
let chain: Promise<unknown> = Promise.resolve();
const queued = new Map<number, Promise<{ state: string; note: string }>>();
/** Hängt eine E-Mail trotz aller Zeitgrenzen, geht es danach mit der nächsten weiter */
const STUCK_MS = 30 * 60_000;
/** Mails, die auf die Verarbeitung warten (der SMTP-Empfang nimmt bei zu vielen vorerst nichts mehr an) */
export const inboxBacklog = () => queued.size;
/** wartet, bis alles Eingereihte verarbeitet ist */
export const inboxIdle = () => chain;
/** Mails nacheinander verarbeiten (Texterkennung braucht Speicher); schon Eingereihtes nicht noch einmal */
export function queueMessage(id: number) {
  const there = queued.get(id);
  if (there) return there;
  const job = chain.then(() => processMessage(id));
  queued.set(id, job);
  let timer: NodeJS.Timeout | undefined;
  const wait = chain.then(() => new Promise((r) => (timer = setTimeout(r, STUCK_MS)).unref()));
  const done = () => {
    clearTimeout(timer);
    queued.delete(id);
  };
  // auch ohne wartenden Aufrufer bleibt ein Fehler nicht unbemerkt
  job.then(done, (e) => (done(), log.error(`E-Mail #${id}: ${errText(e)}`)));
  chain = Promise.race([job.catch(() => undefined), wait]);
  return job;
}

/** Größe aller Mails der letzten 24 Stunden (Byte) – für die Tagesgrenze im SMTP-Empfang */
export async function inboxBytesLastDay(): Promise<number> {
  const [r] = await db.select({ n: sql<string>`coalesce(sum(${inboxMessages.size}), 0)` }).from(inboxMessages).where(gte(inboxMessages.receivedAt, sql`now() - interval '24 hours'`));
  return Number(r?.n ?? 0);
}

/** vorübergehend: Verbindung zur Datenbank weg, Neustart, Speicher oder Sperren – später noch einmal statt „Fehler“ */
function transient(err: unknown) {
  const e = err as { code?: string; message?: string; cause?: { code?: string; message?: string } };
  const code = e?.cause?.code ?? e?.code ?? '';
  return /^(08|53|57P|40001|40P01|55P03|ECONN|EPIPE|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)/.test(code) || /connection terminated|timeout exceeded when trying to connect/i.test(`${e?.message} ${e?.cause?.message}`);
}
/** Grund für Menschen: die Meldung der Datenbank statt der ganzen Anweisung mit allen Werten */
const reason = (err: unknown) => noNul(String((err as { cause?: Error })?.cause?.message ?? (err as Error)?.message ?? err)).slice(0, 300);
const MAX_ATTEMPTS = 3;

interface Outcome {
  state: string;
  note: string;
  extra?: { subject?: string | null; mailFrom?: string | null };
  /** nicht (ganz) verarbeitet, und vermutlich fehlt etwas: melden */
  problem?: boolean;
}

export async function processMessage(id: number): Promise<{ state: string; note: string }> {
  // Sperre je E-Mail: zwei API-Instanzen (oder ein Nachholen während der Verarbeitung) dürfen sie nicht beide abarbeiten
  const client = await pool.connect();
  let broken = false;
  // bricht die Verbindung ab, hebt die Datenbank die Sperre selbst auf
  const lost = () => void (broken = true);
  client.on('error', lost);
  try {
    const { rows } = await client.query(`SELECT pg_try_advisory_lock(hashtext('kraken_inbox'), $1) AS ok`, [id]);
    if (!rows[0].ok) return { state: 'new', note: 'Wird gerade verarbeitet' };
    try {
      return await processLocked(id);
    } finally {
      if (!broken) await client.query(`SELECT pg_advisory_unlock(hashtext('kraken_inbox'), $1)`, [id]).catch(lost);
    }
  } finally {
    client.off('error', lost);
    client.release(broken);
  }
}

async function processLocked(id: number): Promise<{ state: string; note: string }> {
  const user = await inboxUser();
  const [before] = await db.select().from(inboxMessages).where(eq(inboxMessages.id, id));
  if (!before) return { state: 'error', note: 'E-Mail nicht gefunden' };
  // schon erledigt (doppelt eingereiht): ein Ticket nicht noch einmal anlegen
  if (before.state === 'done') return { state: 'done', note: before.note ?? '' };
  // Versuch sofort zählen, nicht erst am Ende: eine Mail, bei der der Server abstürzt, wird nach 3 Versuchen nicht mehr aufgegriffen
  // (sonst Absturzschleife bei jedem Start). Der Stand bleibt „new“, bis die Verarbeitung ausgeht.
  await db.update(inboxMessages).set({ attempts: sql`${inboxMessages.attempts} + 1`, updatedAt: new Date(), updatedBy: user.id }).where(eq(inboxMessages.id, id));
  const msg = { ...before, attempts: before.attempts + 1 };
  const [eml] = await db
    .select({ data: attachments.data })
    .from(attachments)
    .where(and(eq(attachments.model, 'inbox_message'), eq(attachments.recordId, id), eq(attachments.purpose, 'email')))
    .limit(1);
  if (!eml) return { state: 'error', note: 'E-Mail nicht gefunden' };
  const finish = (tx: Tx, o: Outcome) => tx.update(inboxMessages).set({ state: o.state, note: noNul(o.note), updatedAt: new Date(), updatedBy: user.id, ...o.extra }).where(eq(inboxMessages.id, id));
  let out: Outcome;
  try {
    out = await handle(msg, eml.data, user, finish);
  } catch (err) {
    const again = transient(err) && msg.attempts < MAX_ATTEMPTS;
    log.warn(`E-Mail #${id} ${again ? 'wird später noch einmal verarbeitet' : 'nicht verarbeitet'}: ${errText(err).split('\n')[0]}`);
    out = again ? { state: 'new', note: `Vorübergehende Störung, wird von selbst noch einmal versucht: ${reason(err)}` } : { state: 'error', note: `Nicht verarbeitet: ${reason(err)}`, problem: true };
  }
  await db.transaction(async (tx) => {
    await finish(tx, out);
    if (out.problem) await reportProblem(tx, id);
  });
  return { state: out.state, note: out.note };
}

/** Wer Eingangsrechnungen bzw. Tickets bearbeitet (sonst die Administratoren), erfährt, dass eine E-Mail liegen geblieben ist */
async function reportProblem(tx: Tx, id: number) {
  const [m] = await tx.select().from(inboxMessages).where(eq(inboxMessages.id, id));
  const team = isModuleOn('helpdesk') ? await ticketTeamFor(m.mailTo) : undefined;
  // eigene Benachrichtigungen, die ins Postfach zurücklaufen (Weiterleitung), lösen keine neuen aus – sonst ginge es im Kreis
  const own = /[^\s<>]+@[^\s<>]+/.exec(process.env.MAIL_FROM ?? '')?.[0].toLowerCase();
  if (own && m.mailFrom?.toLowerCase() === own) return;
  const title = `E-Mail ${m.state === 'ignored' ? 'ohne lesbaren Beleg' : 'nicht vollständig verarbeitet'}: ${m.subject || '(ohne Betreff)'}`;
  await tx.execute(sql`
    SELECT kraken_notify(CASE WHEN cardinality(a.ids) > 0 THEN a.ids ELSE kraken_users_with('*', NULL) END,
      ${title}::text, ${`Von ${m.mailFrom ?? 'unbekannt'}\n${(m.note ?? '').slice(0, 600)}${team === undefined ? '' : `\nDie E-Mail liegt unter „Rechnungseingang (E-Mail)“, Nr. ${id}.`}`},
      ${/* Kundendienst: meist ohne Zugriff auf den Rechnungseingang */ team === undefined ? `/m/inbox_message/${id}` : null}::text, 'inbox.problem', 'inbox_message', ${id})
    FROM (SELECT ${team !== undefined ? sql`ticket_audience(NULL::int, ${team}::int, ${m.companyId}::int)` : sql`kraken_users_with('vendor_bill.write', ${m.companyId}::int)`} AS ids) a`);
}

/** Nullzeichen aus allem, was in die Datenbank geht */
function cleanMail(mail: ParsedMail) {
  if (mail.subject) mail.subject = noNul(mail.subject);
  if (mail.text) mail.text = noNul(mail.text);
  for (const a of mail.from?.value ?? []) {
    a.name = noNul(a.name ?? '');
    if (a.address) a.address = noNul(a.address);
  }
  for (const a of mail.attachments) {
    if (a.filename) a.filename = noNul(a.filename);
    a.contentType = noNul(a.contentType || 'application/octet-stream');
  }
  return mail;
}

async function handle(msg: typeof inboxMessages.$inferSelect, raw: Buffer, user: UserContext, finish: (tx: Tx, o: Outcome) => Promise<unknown>): Promise<Outcome> {
  const id = msg.id;
  // Text aus reinen HTML-Mails: bis 1 MB HTML, darüber zu teuer
  const options = { maxHtmlLengthToParse: 1024 * 1024, skipTextToHtml: true, skipTextLinks: true, keepCidLinks: true };
  const mail = await simpleParser(raw, options);
  // HTML neben Anhängen, aber ohne Textfassung: der Parser übergeht den Text, wandelt ihn aber aus einer reinen HTML-Mail um
  if (!mail.text?.trim() && mail.html) mail.text = (await simpleParser(Buffer.from(`Content-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${mail.html}`), options)).text;
  cleanMail(mail);
  const from = mail.from?.value[0]?.address || msg.mailFrom;
  const subject = mail.subject?.slice(0, 500) ?? null;
  const extra = { subject, mailFrom: from };
  // Kundendienst: Mail an die Kundendienst-Adresse oder Antwort mit Ticketnummer im Betreff → Ticket
  const teamId = isModuleOn('helpdesk') ? await ticketTeamFor(msg.mailTo) : undefined;
  if (isModuleOn('helpdesk') && (teamId !== undefined || (subject && TICKET_REF.test(subject) && !(await isInvoiceInbox(msg.mailTo))))) {
    // Ticket und Ergebnis gemeinsam: Bricht etwas dazwischen ab, legt der nächste Versuch kein zweites an
    return db.transaction(async (tx) => {
      const t = await ticketFromMail(tx, user, { mail, from, companyId: msg.companyId!, inboxMessageId: id, teamId });
      const out = { state: 'done', note: t.created ? `Ticket ${t.number} angelegt${t.foreignRef ? ` (Betreff nannte ${t.foreignRef}, Absender gehört nicht dazu – nicht angehängt)` : ''}` : `Als Nachricht an Ticket ${t.number}`, extra };
      await finish(tx, out);
      return out;
    });
  }
  const files: DocumentFile[] = mail.attachments
    .map((a) => ({ name: a.filename || `anhang.${(a.contentType.split('/')[1] ?? 'bin').replace(/[^a-z0-9]/gi, '')}`, mimeType: a.contentType, data: a.content, related: a.related, size: a.size }))
    // eingebettete Logos und kleine Bilder (Signaturen) sind keine Belege
    .filter((a) => isXml(a) || isPdf(a) || (isImage(a) && !a.related && a.size > 30_000));
  // Nichts angelegt: melden, wenn vermutlich doch eine Rechnung gemeint war (anderer Anhang, Link zum Herunterladen)
  const trifle = (a: { filename?: string; contentType: string; size: number; related?: boolean }) => a.related || /\.(p7s|asc|sig|ics|vcf)$/i.test(a.filename ?? '') || /signature|calendar|vcard/.test(a.contentType) || (a.contentType.startsWith('image/') && a.size <= 30_000);
  const meant = mail.attachments.some((a) => !trifle(a)) || /rechnung|invoice|gutschrift|mahnung|beleg/i.test(`${subject} ${(mail.text ?? '').slice(0, 20_000)}`);
  if (!files.length) return { state: 'ignored', note: 'Kein Beleg im Anhang (PDF, XRechnung oder Foto) – nichts angelegt.', extra, problem: meant };
  // E-Rechnungen zuerst; ein zusätzliches PDF derselben Rechnung wird dort angehängt
  files.sort((a, b) => Number(isXml(b)) - Number(isXml(a)));
  const created: { id: number; number: string; ref: string | null }[] = [];
  const lines: string[] = [];
  let failed = 0;
  let known = 0;
  for (const f of files) {
    try {
      if (!isXml(f) && created.length) {
        const read = await readDocument(f).catch(() => null);
        const num = read && !read.einvoice ? extractFromText(read.text).number : read?.einvoice?.number;
        const same = created.find((c) => c.ref && num && c.ref.toUpperCase() === num.toUpperCase());
        if (same) {
          await db.transaction(async (tx) => {
            await attach(tx, same.id, f, user.id);
            await note(tx, same.id, `Ansicht der Rechnung (${f.name}) aus derselben E-Mail angehängt.`, user.id);
          });
          lines.push(`${f.name}: an ${same.number} angehängt (Ansicht der E-Rechnung)`);
          continue;
        }
      }
      const r = await billFromDocument(f, { companyId: msg.companyId!, source: 'email', user, inboxMessageId: id, mailFrom: from });
      if (r.status === 'created') {
        created.push({ id: r.billId, number: r.number, ref: r.vendorRef });
        lines.push(`${f.name}: ${r.number} angelegt`);
      } else if (r.status === 'duplicate') {
        known++;
        // in einem früheren, abgebrochenen Versuch aus dieser E-Mail entstanden
        const [own] = await db.select({ ref: vendorBills.vendorRef }).from(vendorBills).where(and(eq(vendorBills.id, r.billId), eq(vendorBills.inboxMessageId, id)));
        if (own) created.push({ id: r.billId, number: r.number, ref: own.ref });
        lines.push(own ? `${f.name}: ${r.number} angelegt` : `${f.name}: ${r.reason} (${r.number})`);
      } else if (r.status === 'skipped') lines.push(r.reason);
    } catch (err) {
      if (transient(err)) throw err;
      failed++;
      lines.push(`${f.name}: Fehler – ${reason(err)}`);
    }
  }
  // Ein Anhang gescheitert: Fehler, auch wenn aus einem anderen eine Rechnung wurde – sonst fiele der fehlende niemandem auf
  const state = failed ? 'error' : created.length || known ? 'done' : 'ignored';
  return { state, note: lines.join('\n'), extra, problem: state !== 'done' };
}

/** Nach drei Versuchen aufgeben, damit der Server nicht immer wieder an derselben E-Mail scheitert – und es melden */
async function giveUp(olderThan: string) {
  const user = await inboxUser();
  await db.transaction(async (tx) => {
    const rows = await tx
      .update(inboxMessages)
      .set({ state: 'error', note: 'Die Verarbeitung wurde dreimal abgebrochen (Absturz oder Zeitüberschreitung) – bitte die E-Mail im Original prüfen und von Hand erfassen.', updatedAt: new Date(), updatedBy: user.id })
      .where(and(eq(inboxMessages.state, 'new'), gte(inboxMessages.attempts, MAX_ATTEMPTS), sql`${inboxMessages.updatedAt} <= now() - ${olderThan}::interval`))
      .returning({ id: inboxMessages.id });
    for (const r of rows) if (!queued.has(r.id)) await reportProblem(tx, r.id);
  });
}

/** Beim Start: liegengebliebene Mails (angefangen oder nie begonnen, höchstens 3 Versuche) nachholen */
export async function resumePending() {
  await giveUp('0');
  const rows = await db
    .select({ id: inboxMessages.id })
    .from(inboxMessages)
    .where(and(eq(inboxMessages.state, 'new'), lt(inboxMessages.attempts, MAX_ATTEMPTS)))
    .orderBy(inboxMessages.id);
  for (const r of rows) queueMessage(r.id).catch(() => undefined);
  return rows.length;
}

/** Im Betrieb: was seit 10 Minuten liegt und nicht ansteht (Störung der Datenbank), noch einmal */
export async function retryPending() {
  await giveUp('1 hour');
  const rows = await db
    .select({ id: inboxMessages.id })
    .from(inboxMessages)
    .where(and(eq(inboxMessages.state, 'new'), lt(inboxMessages.attempts, MAX_ATTEMPTS), sql`${inboxMessages.updatedAt} < now() - interval '10 minutes'`))
    .orderBy(inboxMessages.id);
  for (const r of rows) queueMessage(r.id).catch((e) => log.error(`E-Mail #${r.id}: ${errText(e)}`));
  return rows.length;
}

/** Beim Serverstart, auch ohne SMTP-Empfang (E-Mails kommen dann über die API): Liegengebliebenes nachholen, danach alle 5 Minuten */
export function startInbox() {
  const failed = (e: unknown) => log.error(`Liegengebliebene E-Mails: ${errText(e)}`);
  resumePending()
    .then((n) => n && log.log(`${n} liegengebliebene E-Mail(s) werden verarbeitet`))
    .catch(failed);
  setInterval(() => void retryPending().catch(failed), 5 * 60_000).unref();
}
