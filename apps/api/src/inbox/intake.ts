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
import { simpleParser } from 'mailparser';
import { db, Tx } from '../db/client';
import { attachments, companies, inboxMessages, ticketTeams, messages, partnerBanks, partners, products, purchaseOrderLines, purchaseOrders, users, vendorBillLines, vendorBills } from '../db/schema';
import { nextSequence } from '../core/sequences';
import type { UserContext } from '../core/model';
import { linesFromOrder } from '../models/vendorbills';
import { isModuleOn } from '../core/modules';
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

/** Mail speichern (unverändert als .eml am Eintrag). Doppelte Message-ID → nichts Neues. */
export async function storeMail(raw: Buffer, envelope: { from?: string | null; to: string[] }): Promise<{ id: number; duplicate: boolean }> {
  if (raw.length > MAX_MAIL) throw new Error('E-Mail zu groß');
  const head = raw.subarray(0, 64 * 1024).toString('latin1');
  const header = (name: string) => new RegExp(`^${name}:[ \\t]*((?:.*)(?:\\r?\\n[ \\t].*)*)`, 'im').exec(head)?.[1].replace(/\r?\n[ \t]+/g, ' ').trim() ?? null;
  const messageId = header('Message-ID')?.slice(0, 500) ?? `kraken-${createHash('sha256').update(raw).digest('hex')}`;
  const company = await companyFor(envelope.to);
  const user = await inboxUser();
  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(inboxMessages)
      .values({
        messageId,
        mailFrom: envelope.from?.slice(0, 320) ?? null,
        mailTo: envelope.to.join(', ').slice(0, 1000),
        subject: null,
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

let chain: Promise<unknown> = Promise.resolve();
let waiting = 0;
/** Mails, die auf die Verarbeitung warten (der SMTP-Empfang nimmt bei zu vielen vorerst nichts mehr an) */
export const inboxBacklog = () => waiting;
/** Mails nacheinander verarbeiten (Texterkennung braucht Speicher) */
export function queueMessage(id: number) {
  waiting++;
  const job = chain.then(() => processMessage(id));
  chain = job.catch(() => undefined);
  const done = () => void waiting--;
  job.then(done, done);
  return job;
}

/** Größe aller Mails der letzten 24 Stunden (Byte) – für die Tagesgrenze im SMTP-Empfang */
export async function inboxBytesLastDay(): Promise<number> {
  const [r] = await db.select({ n: sql<string>`coalesce(sum(${inboxMessages.size}), 0)` }).from(inboxMessages).where(gte(inboxMessages.receivedAt, sql`now() - interval '24 hours'`));
  return Number(r?.n ?? 0);
}

export async function processMessage(id: number): Promise<{ state: string; note: string }> {
  const user = await inboxUser();
  // Versuch sofort zählen, nicht erst am Ende: eine Mail, bei der der Server abstürzt, wird nach 3 Versuchen nicht mehr aufgegriffen
  // (sonst Absturzschleife bei jedem Start). Der Stand bleibt „new“, bis die Verarbeitung ausgeht.
  await db.update(inboxMessages).set({ attempts: sql`${inboxMessages.attempts} + 1`, updatedAt: new Date(), updatedBy: user.id }).where(eq(inboxMessages.id, id));
  const [msg] = await db.select().from(inboxMessages).where(eq(inboxMessages.id, id));
  const [eml] = await db
    .select({ data: attachments.data })
    .from(attachments)
    .where(and(eq(attachments.model, 'inbox_message'), eq(attachments.recordId, id), eq(attachments.purpose, 'email')))
    .limit(1);
  const finish = async (state: string, noteText: string, extra: Record<string, unknown> = {}) => {
    await db.update(inboxMessages).set({ state, note: noteText, updatedAt: new Date(), updatedBy: user.id, ...extra }).where(eq(inboxMessages.id, id));
    return { state, note: noteText };
  };
  if (!msg || !eml) return { state: 'error', note: 'E-Mail nicht gefunden' };
  try {
    const mail = await simpleParser(eml.data, { skipHtmlToText: true, skipTextToHtml: true, skipTextLinks: true });
    const from = mail.from?.value[0]?.address ?? msg.mailFrom;
    const subject = mail.subject?.slice(0, 500) ?? null;
    // Kundendienst: Mail an die Kundendienst-Adresse oder Antwort mit Ticketnummer im Betreff → Ticket
    const teamId = isModuleOn('helpdesk') ? await ticketTeamFor(msg.mailTo) : undefined;
    if (isModuleOn('helpdesk') && (teamId !== undefined || (subject && TICKET_REF.test(subject) && !(await isInvoiceInbox(msg.mailTo))))) {
      const t = await db.transaction((tx) => ticketFromMail(tx, user, { mail, from, companyId: msg.companyId!, inboxMessageId: id, teamId }));
      if (t) return finish('done', t.created ? `Ticket ${t.number} angelegt${t.foreignRef ? ` (Betreff nannte ${t.foreignRef}, Absender gehört nicht dazu – nicht angehängt)` : ''}` : `Als Nachricht an Ticket ${t.number}`, { subject, mailFrom: from });
    }
    const files: DocumentFile[] = mail.attachments
      .map((a) => ({ name: a.filename || `anhang.${(a.contentType.split('/')[1] ?? 'bin').replace(/[^a-z0-9]/gi, '')}`, mimeType: a.contentType, data: a.content, related: a.related, size: a.size }))
      // eingebettete Logos und kleine Bilder (Signaturen) sind keine Belege
      .filter((a) => isXml(a) || isPdf(a) || (isImage(a) && !a.related && a.size > 30_000));
    if (!files.length) return finish('ignored', 'Kein Beleg im Anhang (PDF, XRechnung oder Foto) – nichts angelegt.', { subject, mailFrom: from });
    // E-Rechnungen zuerst; ein zusätzliches PDF derselben Rechnung wird dort angehängt
    files.sort((a, b) => Number(isXml(b)) - Number(isXml(a)));
    const created: { id: number; number: string; ref: string | null }[] = [];
    const lines: string[] = [];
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
        } else if (r.status === 'duplicate') lines.push(`${f.name}: ${r.reason} (${r.number})`);
        else if (r.status === 'skipped') lines.push(r.reason);
      } catch (err) {
        lines.push(`${f.name}: Fehler – ${(err as Error).message}`);
      }
    }
    const failed = lines.filter((l) => l.includes('Fehler –')).length;
    const state = failed && !created.length ? 'error' : created.length || lines.some((l) => l.includes('angehängt') || l.includes('schon')) ? 'done' : 'ignored';
    return finish(state, lines.join('\n'), { subject, mailFrom: from });
  } catch (err) {
    return finish('error', `Nicht lesbar: ${(err as Error).message}`);
  }
}

/** Beim Start: liegengebliebene Mails (neu oder Fehler, höchstens 3 Versuche) nachholen */
export async function resumePending() {
  // dreimal angefangen, nie fertig geworden (Absturz, Speichermangel, Zeitüberschreitung): aufgeben, damit der Server nicht immer wieder daran scheitert
  const user = await inboxUser();
  await db
    .update(inboxMessages)
    .set({ state: 'error', note: 'Die Verarbeitung wurde dreimal abgebrochen (Absturz oder Zeitüberschreitung) – bitte die Anhänge prüfen und die Rechnung von Hand erfassen.', updatedAt: new Date(), updatedBy: user.id })
    .where(and(eq(inboxMessages.state, 'new'), gte(inboxMessages.attempts, 3)));
  const rows = await db
    .select({ id: inboxMessages.id })
    .from(inboxMessages)
    .where(and(or(eq(inboxMessages.state, 'new'), eq(inboxMessages.state, 'error')), lt(inboxMessages.attempts, 3)))
    .orderBy(inboxMessages.id);
  for (const r of rows) queueMessage(r.id).catch(() => undefined);
  return rows.length;
}
