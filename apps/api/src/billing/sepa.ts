/**
 * SEPA-Dateien nach ISO 20022 in den Versionen der Deutschen Kreditwirtschaft (DFÜ-Abkommen Anlage 3, ab Nov. 2025):
 *  - Basislastschrift als pain.008.001.08: eine Datei je Einzugslauf, je Sequenztyp ein Sammler (CORE; FRST = erster Einzug
 *    eines Mandats, RCUR = Folgelastschrift) mit allen Einzügen zum Einzugstag.
 *  - Überweisung als pain.001.001.09: eine Datei je Zahlungslauf, ein Sammler mit allen Überweisungen zum Ausführungstag.
 * Die Dateien werden beim Onlinebanking bzw. über EBICS eingereicht. Anschriften lassen wir weg (im SEPA-Raum freiwillig) –
 * so gilt auch die Pflicht zu strukturierten Anschriften ab Nov. 2026 nicht.
 */
import { UserError } from '../core/errors';
import { isValidIban } from '../models/iban';

export interface DebitTransaction {
  endToEndId: string;
  amount: number;
  mandateRef: string;
  mandateDate: string;
  debtorName: string;
  iban: string;
  bic?: string | null;
  /** Verwendungszweck, z. B. Rechnungsnummer */
  remittance: string;
  /** FRST = erster Einzug mit diesem Mandat, RCUR = Folgelastschrift (Standard) */
  seqType?: 'FRST' | 'RCUR';
}

export interface DebitFile {
  creditor: { name: string; iban: string; bic?: string | null; creditorId: string };
  /** Tag, an dem die Bank einzieht */
  executionDate: string;
  messageId: string;
  transactions: DebitTransaction[];
}

/** SEPA-Zeichensatz: Umlaute umschreiben, alles andere Unerlaubte wird Leerzeichen */
export function sepaText(raw: string, max: number): string {
  const map: Record<string, string> = { ä: 'ae', ö: 'oe', ü: 'ue', Ä: 'Ae', Ö: 'Oe', Ü: 'Ue', ß: 'ss', '&': '+', '@': '(at)' };
  const s = raw
    .normalize('NFC')
    .replace(/[äöüÄÖÜß&@]/g, (c) => map[c])
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[^A-Za-z0-9/\-?:().,'+ ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return (s || 'X').slice(0, max);
}

/** Mandatsreferenz: erlaubte Zeichen und Länge (wird so an die Bank gemeldet) */
export function validMandateRef(ref: string): boolean {
  return /^[A-Za-z0-9/\-?:().,'+ ]{1,35}$/.test(ref) && ref.trim().length > 0;
}

/** Gläubiger-ID prüfen (Mod 97 wie IBAN; Stellen 5–7 sind das frei wählbare Geschäftsbereichskennzeichen) */
export function isValidCreditorId(raw: string): boolean {
  const id = raw.replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{3}[A-Z0-9]{1,28}$/.test(id)) return false;
  const digits = (id.slice(7) + id.slice(0, 4)).replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let rest = 0;
  for (const d of digits) rest = (rest * 10 + Number(d)) % 97;
  return rest === 1;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const agent = (bic?: string | null) =>
  bic && /^[A-Z0-9]{8}([A-Z0-9]{3})?$/.test(bic.toUpperCase())
    ? `<FinInstnId><BICFI>${bic.toUpperCase()}</BICFI></FinInstnId>`
    : `<FinInstnId><Othr><Id>NOTPROVIDED</Id></Othr></FinInstnId>`;

export function buildPain008(f: DebitFile): string {
  if (!f.transactions.length) throw new UserError('Keine Einzüge im Lauf', 400);
  if (!isValidIban(f.creditor.iban)) throw new UserError('Die IBAN des Unternehmens ist ungültig', 400);
  if (!isValidCreditorId(f.creditor.creditorId)) {
    throw new UserError('Die Gläubiger-ID des Unternehmens ist ungültig (Einstellungen › Unternehmen)', 400, { creditorId: 'Prüfziffer stimmt nicht' });
  }
  const amt = (n: number) => n.toFixed(2);
  const name = sepaText(f.creditor.name, 70);
  const txXml = (t: DebitTransaction) => {
    if (!isValidIban(t.iban)) throw new UserError(`Ungültige IBAN bei ${t.debtorName}`, 400);
    if (!validMandateRef(t.mandateRef)) throw new UserError(`Ungültige Mandatsreferenz bei ${t.debtorName}`, 400);
    if (!(t.amount > 0)) throw new UserError(`Betrag bei ${t.debtorName} muss größer 0 sein`, 400);
    return `      <DrctDbtTxInf>
        <PmtId><EndToEndId>${esc(sepaText(t.endToEndId, 35))}</EndToEndId></PmtId>
        <InstdAmt Ccy="EUR">${amt(t.amount)}</InstdAmt>
        <DrctDbtTx><MndtRltdInf><MndtId>${esc(t.mandateRef.trim())}</MndtId><DtOfSgntr>${t.mandateDate}</DtOfSgntr></MndtRltdInf></DrctDbtTx>
        <DbtrAgt>${agent(t.bic)}</DbtrAgt>
        <Dbtr><Nm>${esc(sepaText(t.debtorName, 70))}</Nm></Dbtr>
        <DbtrAcct><Id><IBAN>${t.iban.replace(/\s+/g, '').toUpperCase()}</IBAN></Id></DbtrAcct>
        <RmtInf><Ustrd>${esc(sepaText(t.remittance, 140))}</Ustrd></RmtInf>
      </DrctDbtTxInf>`;
  };
  // Summen in Cent, damit CtrlSum der Gruppen und des Kopfs exakt zusammenpassen
  const cents = (ts: DebitTransaction[]) => ts.reduce((a, t) => a + Math.round(t.amount * 100), 0) / 100;
  const groups = (['FRST', 'RCUR'] as const)
    .map((seq) => ({ seq, txs: f.transactions.filter((t) => (t.seqType ?? 'RCUR') === seq) }))
    .filter((g) => g.txs.length);
  const pmtInf = groups
    .map(
      (g) => `    <PmtInf>
      <PmtInfId>${esc(sepaText(groups.length > 1 ? `${f.messageId}-${g.seq}` : f.messageId, 35))}</PmtInfId>
      <PmtMtd>DD</PmtMtd>
      <BtchBookg>true</BtchBookg>
      <NbOfTxs>${g.txs.length}</NbOfTxs>
      <CtrlSum>${amt(cents(g.txs))}</CtrlSum>
      <PmtTpInf><SvcLvl><Cd>SEPA</Cd></SvcLvl><LclInstrm><Cd>CORE</Cd></LclInstrm><SeqTp>${g.seq}</SeqTp></PmtTpInf>
      <ReqdColltnDt>${f.executionDate}</ReqdColltnDt>
      <Cdtr><Nm>${esc(name)}</Nm></Cdtr>
      <CdtrAcct><Id><IBAN>${f.creditor.iban.replace(/\s+/g, '').toUpperCase()}</IBAN></Id></CdtrAcct>
      <CdtrAgt>${agent(f.creditor.bic)}</CdtrAgt>
      <ChrgBr>SLEV</ChrgBr>
      <CdtrSchmeId><Id><PrvtId><Othr><Id>${esc(f.creditor.creditorId.replace(/\s+/g, '').toUpperCase())}</Id><SchmeNm><Prtry>SEPA</Prtry></SchmeNm></Othr></PrvtId></Id></CdtrSchmeId>
${g.txs.map(txXml).join('\n')}
    </PmtInf>`,
    )
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.008.001.08">
  <CstmrDrctDbtInitn>
    <GrpHdr>
      <MsgId>${esc(sepaText(f.messageId, 35))}</MsgId>
      <CreDtTm>${new Date().toISOString().slice(0, 19)}</CreDtTm>
      <NbOfTxs>${f.transactions.length}</NbOfTxs>
      <CtrlSum>${amt(cents(f.transactions))}</CtrlSum>
      <InitgPty><Nm>${esc(name)}</Nm></InitgPty>
    </GrpHdr>
${pmtInf}
  </CstmrDrctDbtInitn>
</Document>
`;
}


export interface TransferTransaction {
  endToEndId: string;
  amount: number;
  creditorName: string;
  iban: string;
  bic?: string | null;
  /** Verwendungszweck, z. B. Rechnungsnummer des Lieferanten */
  remittance: string;
}

export interface TransferFile {
  debtor: { name: string; iban: string; bic?: string | null };
  /** Tag, an dem die Bank überweist */
  executionDate: string;
  messageId: string;
  transactions: TransferTransaction[];
}

export function buildPain001(f: TransferFile): string {
  if (!f.transactions.length) throw new UserError('Keine Überweisungen im Lauf', 400);
  if (!isValidIban(f.debtor.iban)) throw new UserError('Die IBAN des Unternehmens ist ungültig (Einstellungen › Unternehmen)', 400);
  const amt = (n: number) => n.toFixed(2);
  const iban = (s: string) => s.replace(/\s+/g, '').toUpperCase();
  const name = sepaText(f.debtor.name, 70);
  const txXml = (t: TransferTransaction) => {
    if (!isValidIban(t.iban)) throw new UserError(`Ungültige IBAN bei ${t.creditorName}`, 400);
    if (!(t.amount > 0)) throw new UserError(`Betrag bei ${t.creditorName} muss größer 0 sein`, 400);
    // ohne BIC kein Kreditinstitut des Empfängers (im SEPA-Raum reicht die IBAN)
    const bic = t.bic && /^[A-Z0-9]{8}([A-Z0-9]{3})?$/.test(t.bic.toUpperCase()) ? `\n        <CdtrAgt>${agent(t.bic)}</CdtrAgt>` : '';
    return `      <CdtTrfTxInf>
        <PmtId><EndToEndId>${esc(sepaText(t.endToEndId, 35))}</EndToEndId></PmtId>
        <Amt><InstdAmt Ccy="EUR">${amt(t.amount)}</InstdAmt></Amt>${bic}
        <Cdtr><Nm>${esc(sepaText(t.creditorName, 70))}</Nm></Cdtr>
        <CdtrAcct><Id><IBAN>${iban(t.iban)}</IBAN></Id></CdtrAcct>
        <RmtInf><Ustrd>${esc(sepaText(t.remittance, 140))}</Ustrd></RmtInf>
      </CdtTrfTxInf>`;
  };
  // Summe in Cent, damit CtrlSum von Sammler und Kopf exakt zusammenpassen
  const total = f.transactions.reduce((a, t) => a + Math.round(t.amount * 100), 0) / 100;
  return `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.09">
  <CstmrCdtTrfInitn>
    <GrpHdr>
      <MsgId>${esc(sepaText(f.messageId, 35))}</MsgId>
      <CreDtTm>${new Date().toISOString().slice(0, 19)}</CreDtTm>
      <NbOfTxs>${f.transactions.length}</NbOfTxs>
      <CtrlSum>${amt(total)}</CtrlSum>
      <InitgPty><Nm>${esc(name)}</Nm></InitgPty>
    </GrpHdr>
    <PmtInf>
      <PmtInfId>${esc(sepaText(f.messageId, 35))}</PmtInfId>
      <PmtMtd>TRF</PmtMtd>
      <BtchBookg>true</BtchBookg>
      <NbOfTxs>${f.transactions.length}</NbOfTxs>
      <CtrlSum>${amt(total)}</CtrlSum>
      <PmtTpInf><SvcLvl><Cd>SEPA</Cd></SvcLvl></PmtTpInf>
      <ReqdExctnDt><Dt>${f.executionDate}</Dt></ReqdExctnDt>
      <Dbtr><Nm>${esc(name)}</Nm></Dbtr>
      <DbtrAcct><Id><IBAN>${iban(f.debtor.iban)}</IBAN></Id></DbtrAcct>
      <DbtrAgt>${agent(f.debtor.bic)}</DbtrAgt>
      <ChrgBr>SLEV</ChrgBr>
${f.transactions.map(txXml).join('\n')}
    </PmtInf>
  </CstmrCdtTrfInitn>
</Document>
`;
}
