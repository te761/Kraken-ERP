/**
 * Nachträge (App Faktura): Was nach der Beauftragung dazukommt oder sich ändert, wird als Nachtrag zum Auftrag geführt –
 * angekündigt (Schreiben an den Kunden), angeboten (Nachtragsangebot mit Antwortfrist), beauftragt oder abgelehnt.
 *  - Arten: zusätzliche Leistung (§ 2 Abs. 6 VOB/B), geänderte Leistung (§ 2 Abs. 5 VOB/B, § 650b BGB), Mengenänderung
 *    (§ 2 Abs. 3 VOB/B), Behinderung (§ 6 VOB/B) und Sonstiges
 *  - beauftragt: die Positionen kommen unter der Überschrift „Nachtrag NT-…“ in den Auftrag und lassen sich aufmessen
 *    und abrechnen; der Nachtrag selbst ist dann gesperrt
 * Regeln (nur zu beauftragten Aufträgen, Ankündigung vor Beginn, Sperre, Übernahme in den Auftrag) und die täglichen
 * Erinnerungen stehen in der Datenbank (Migration 0174).
 */
import { and, asc, eq, sql } from 'drizzle-orm';
import type { Content } from 'pdfmake/interfaces';
import { changeOrderLines, changeOrders, partners, saleOrders, uoms } from '../db/schema';
import { defineModel, Options } from '../core/model';
import { formatDate, GREY, mm, money } from '../core/pdf';
import { addressOf } from '../billing/invoicing';
import { fromProduct, needDescription, TAX } from './billing';

const APP = 'Faktura';

export const CHANGE_ORDER_KINDS: Options = [
  ['added', 'Zusätzliche Leistung (im Vertrag nicht vorgesehen)'],
  ['changed', 'Geänderte Leistung (Änderung des Bauentwurfs, andere Anordnung)'],
  ['quantity', 'Mengenänderung (über 10 % Abweichung, Einheitspreis neu)'],
  ['delay', 'Behinderung / Unterbrechung (Mehrkosten, Bauzeit)'],
  ['other', 'Sonstiges'],
];

export const CHANGE_ORDER_STATES: Options = [
  ['draft', 'In Bearbeitung'],
  ['announced', 'Angekündigt'],
  ['offered', 'Angeboten'],
  ['approved', 'Beauftragt'],
  ['rejected', 'Abgelehnt'],
  ['cancelled', 'Zurückgezogen'],
];

/** Rechtsgrundlage je Art – für Hilfetexte und Schreiben */
const BASIS: Record<string, string> = {
  added: '§ 2 Abs. 6 VOB/B bzw. §§ 650b, 650c BGB',
  changed: '§ 2 Abs. 5 VOB/B bzw. §§ 650b, 650c BGB',
  quantity: '§ 2 Abs. 3 VOB/B',
  delay: '§ 6 VOB/B bzw. § 642 BGB',
  other: '',
};

const label = (opts: Options, v: unknown) => opts.find(([k]) => k === v)?.[1] ?? '';
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const addDays = (day: string, n: number) => {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const qtyFmt = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 2 });

export const changeOrderModel = defineModel({
  name: 'change_order',
  label: 'Nachtrag',
  labelPlural: 'Nachträge',
  app: APP,
  icon: 'edit',
  table: changeOrders,
  displayField: 'number',
  order: '-number',
  companyField: 'companyId',
  readonlyIf: { state: ['approved', 'rejected', 'cancelled'] },
  groups: [
    { key: 'main', label: 'Nachtrag' },
    { key: 'cause', label: 'Anordnung und Ankündigung' },
    { key: 'lines', label: 'Positionen' },
    { key: 'decision', label: 'Angebot und Entscheidung' },
    { key: 'notes', label: 'Notizen' },
  ],
  fields: {
    number: { label: 'Nummer', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    name: { label: 'Gegenstand', type: 'char', maxLength: 200, required: true, list: true, search: true, group: 'main', help: 'z. B. „Zusätzliche Kernbohrung Kellerwand“' },
    orderId: {
      label: 'Auftrag',
      type: 'many2one',
      relation: 'sale_order',
      required: true,
      list: true,
      group: 'main',
      domain: { state: '=confirmed' },
      help: 'Nur beauftragte Aufträge. Kunde und Projekt kommen vom Auftrag',
    },
    partnerId: { label: 'Kunde', type: 'many2one', relation: 'partner', readonly: true, list: true, group: 'main' },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project', readonly: true, group: 'main' },
    kind: {
      label: 'Art',
      type: 'selection',
      options: CHANGE_ORDER_KINDS,
      required: true,
      list: true,
      group: 'main',
      help: 'Zusätzliche Leistung und Behinderung müssen vor Beginn der Ausführung angekündigt werden – sonst droht der Anspruch verloren zu gehen',
    },
    state: { label: 'Status', type: 'selection', options: CHANGE_ORDER_STATES, readonly: true, list: true, group: 'main' },
    amount: { label: 'Summe (netto)', type: 'money', readonly: true, list: true, group: 'main' },
    reason: { label: 'Begründung', type: 'text', group: 'cause', help: 'Was angeordnet wurde bzw. was behindert – steht im Schreiben an den Kunden' },
    orderedBy: { label: 'Angeordnet von', type: 'char', maxLength: 150, group: 'cause', help: 'Name und Funktion, z. B. Bauleitung des Kunden' },
    orderedOn: { label: 'Angeordnet am', type: 'date', group: 'cause' },
    startedOn: { label: 'Ausführung begonnen am', type: 'date', group: 'cause', help: 'Bei Behinderung: seit wann sie besteht' },
    announcedOn: { label: 'Angekündigt am', type: 'date', readonly: true, list: true, group: 'cause', showIf: { announcedOn: { not: null } } },
    announcementLate: {
      label: 'Nicht rechtzeitig angekündigt',
      type: 'bool',
      readonly: true,
      group: 'cause',
      showIf: { announcementLate: true },
      help: 'Begonnen, bevor der Anspruch angekündigt war. Sofort ankündigen und Anordnung und Beginn belegen (Bautagebuch, Fotos)',
    },
    lineIds: { label: 'Positionen', type: 'one2many', relation: 'change_order_line', inverse: 'changeOrderId', group: 'lines' },
    offeredOn: { label: 'Angeboten am', type: 'date', readonly: true, group: 'decision', showIf: { offeredOn: { not: null } } },
    responseDue: { label: 'Antwort erbeten bis', type: 'date', readonly: true, list: true, group: 'decision', showIf: { state: 'offered' } },
    approvedOn: { label: 'Beauftragt am', type: 'date', readonly: true, list: true, group: 'decision', showIf: { state: 'approved' } },
    customerRef: { label: 'Nachtragsnummer des Kunden', type: 'char', maxLength: 100, readonly: true, group: 'decision', showIf: { state: 'approved' } },
    rejectedOn: { label: 'Abgelehnt am', type: 'date', readonly: true, group: 'decision', showIf: { state: 'rejected' } },
    rejectionReason: { label: 'Grund der Ablehnung', type: 'text', readonly: true, group: 'decision', showIf: { rejectionReason: { not: null } } },
    notes: { label: 'Interne Notizen', type: 'text', group: 'notes' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, group: 'main', help: 'vom Auftrag' },
  },
  hooks: {
    async beforeCreate(data, ctx) {
      data.number = await ctx.nextSequence('change_order');
      if (!data.kind) data.kind = 'added';
    },
  },
  actions: [
    {
      key: 'announce',
      label: 'Mehrkosten ankündigen',
      visibleIf: { state: 'draft' },
      input: {
        announcedOn: { label: 'Datum des Schreibens', type: 'date', required: true, help: 'Vor Beginn der Ausführung – das Schreiben an den Kunden: Drucken' },
      },
      defaults: () => ({ announcedOn: today() }),
      async run(record, input, ctx) {
        await ctx.set({ state: 'announced', announcedOn: input.announcedOn });
        await ctx.note(`${record.kind === 'delay' ? 'Behinderung angezeigt' : 'Mehrkosten angekündigt'} am ${formatDate(input.announcedOn)}.`);
        return `${record.kind === 'delay' ? 'Behinderung angezeigt' : 'Angekündigt'} am ${formatDate(input.announcedOn)}. Das Schreiben an den Kunden: Drucken`;
      },
    },
    {
      key: 'offer',
      label: 'Nachtrag anbieten',
      primary: true,
      visibleIf: { state: ['draft', 'announced', 'offered'] },
      input: {
        offeredOn: { label: 'Angebot vom', type: 'date', required: true },
        responseDue: { label: 'Antwort erbeten bis', type: 'date', required: true, help: 'Danach erinnert Kraken ans Nachfassen' },
      },
      defaults: (record) => ({ offeredOn: today(), responseDue: (record.state === 'offered' && (record.responseDue as string)) || addDays(today(), 14) }),
      async run(record, input, ctx) {
        await ctx.set({ state: 'offered', offeredOn: input.offeredOn, responseDue: input.responseDue });
        const [c] = await ctx.tx.select({ amount: changeOrders.amount }).from(changeOrders).where(eq(changeOrders.id, record.id as number));
        await ctx.note(`Nachtrag über ${money.format(Number(c.amount))} netto angeboten am ${formatDate(input.offeredOn)}, Antwort erbeten bis ${formatDate(input.responseDue)}.`);
        return `Angeboten über ${money.format(Number(c.amount))} netto – Antwort bis ${formatDate(input.responseDue)}. Das Nachtragsangebot: Drucken`;
      },
    },
    {
      key: 'approve',
      label: 'Beauftragt',
      visibleIf: { state: ['draft', 'announced', 'offered'] },
      input: {
        approvedOn: { label: 'Beauftragt am', type: 'date', required: true },
        customerRef: { label: 'Nachtragsnummer des Kunden', type: 'char', maxLength: 100, help: 'Steht mit in der Überschrift im Auftrag und hilft bei der Rechnungsprüfung' },
      },
      defaults: () => ({ approvedOn: today() }),
      async run(record, input, ctx) {
        await ctx.set({ state: 'approved', approvedOn: input.approvedOn, customerRef: text(input.customerRef) });
        const [o] = await ctx.tx
          .select({ number: saleOrders.number, amount: saleOrders.amountUntaxed })
          .from(saleOrders)
          .where(eq(saleOrders.id, record.orderId as number));
        const res = await ctx.tx.execute(sql`
          SELECT count(*)::int AS n, coalesce(sum(subtotal), 0) AS sum FROM change_order_lines WHERE change_order_id = ${record.id as number} AND active`);
        const r = res.rows[0] as { n: number; sum: string };
        const msg = `Beauftragt – ${r.n} ${r.n === 1 ? 'Position' : 'Positionen'} über ${money.format(Number(r.sum))} netto stehen jetzt im Auftrag ${o.number} (neuer Auftragswert ${money.format(Number(o.amount))})`;
        await ctx.note(`${msg}.`);
        return { message: msg, open: { model: 'sale_order', id: record.orderId as number } };
      },
    },
    {
      key: 'reject',
      label: 'Abgelehnt',
      visibleIf: { state: ['announced', 'offered'] },
      input: {
        rejectedOn: { label: 'Abgelehnt am', type: 'date', required: true },
        rejectionReason: { label: 'Grund', type: 'text', required: true, help: 'z. B. „im Vertrag enthalten (Pos. 03.0040)“ – bei VOB/B bleibt der Anspruch bestehen, wenn die Leistung angeordnet war' },
      },
      defaults: () => ({ rejectedOn: today() }),
      async run(_record, input, ctx) {
        await ctx.set({ state: 'rejected', rejectedOn: input.rejectedOn, rejectionReason: text(input.rejectionReason) });
        await ctx.note(`Nachtrag abgelehnt am ${formatDate(input.rejectedOn)}: ${text(input.rejectionReason) ?? ''}`);
        return 'Ablehnung erfasst – zum Überarbeiten „Wieder bearbeiten“';
      },
    },
    {
      key: 'cancel',
      label: 'Zurückziehen',
      visibleIf: { state: ['draft', 'announced', 'offered'] },
      confirm: 'Nachtrag zurückziehen? Er bleibt zur Nachverfolgung erhalten.',
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'cancelled' });
        return 'Nachtrag zurückgezogen';
      },
    },
    {
      key: 'reopen',
      label: 'Wieder bearbeiten',
      visibleIf: { state: ['rejected', 'cancelled'] },
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'draft' });
        return 'Wieder in Bearbeitung – Positionen anpassen und erneut anbieten';
      },
    },
  ],
  /** Ankündigung bzw. Behinderungsanzeige (in Bearbeitung, angekündigt) oder Nachtragsangebot mit Positionen */
  async pdfDocument(record, { tx }) {
    const disp = (record._display ?? {}) as Record<string, string>;
    const [partner] = record.partnerId ? await tx.select().from(partners).where(eq(partners.id, record.partnerId as number)) : [];
    const [order] = await tx
      .select({ number: saleOrders.number, name: saleOrders.name, customerRef: saleOrders.customerRef, date: saleOrders.date })
      .from(saleOrders)
      .where(eq(saleOrders.id, record.orderId as number));
    const orderText = order ? `Auftrag ${order.number}${order.name ? ` – ${order.name}` : ''}` : '';
    const recipient = partner ? addressOf(partner) : [];
    const kind = String(record.kind);
    const delay = kind === 'delay';
    const info: [string, string][] = [
      ['Nachtrag', String(record.number)],
      ['Auftrag', order?.number ?? ''],
      ...(order?.customerRef ? [['Ihre Bestellung', order.customerRef] as [string, string]] : []),
      ...(disp.projectId ? [['Projekt', disp.projectId] as [string, string]] : []),
    ];
    const anordnung = `Ihrer Anordnung${record.orderedOn ? ` vom ${formatDate(record.orderedOn)}` : ''}${record.orderedBy ? ` (${record.orderedBy})` : ''}`;
    const reason = text(record.reason);

    if (record.state === 'draft' || record.state === 'announced') {
      info.push(['Datum', formatDate(record.announcedOn ?? today())]);
      const body: Content[] = [{ text: 'Sehr geehrte Damen und Herren,', margin: [0, 0, 0, mm(3)] }];
      if (delay) {
        body.push({
          text:
            `hiermit zeigen wir an, dass wir bei der Ausführung unserer Leistungen aus ${orderText || 'dem Auftrag'} behindert sind` +
            `${record.startedOn ? ` – seit ${formatDate(record.startedOn)}` : ''}: ${record.name}.`,
          margin: [0, 0, 0, mm(3)],
        });
        if (reason) body.push({ text: reason, margin: [0, 0, 0, mm(3)] });
        body.push({
          text:
            'Die Ausführungsfristen verlängern sich um die Dauer der Behinderung (§ 6 Abs. 2 und 4 VOB/B). Die uns entstehenden Mehrkosten ' +
            'werden wir Ihnen gesondert mitteilen; Ansprüche nach § 6 Abs. 6 VOB/B und § 642 BGB behalten wir uns vor. ' +
            'Bitte teilen Sie uns mit, wann die Behinderung beseitigt ist, damit wir die Arbeiten unverzüglich wieder aufnehmen können.',
          margin: [0, 0, 0, mm(3)],
        });
      } else {
        body.push({
          text:
            `Mit ${anordnung} zu ${orderText || 'unserem Auftrag'} verlangen Sie folgende ${kind === 'changed' ? 'geänderte' : kind === 'quantity' ? 'in der Menge geänderte' : 'zusätzliche'} Leistung: ` +
            `${record.name}.`,
          margin: [0, 0, 0, mm(3)],
        });
        if (reason) body.push({ text: reason, margin: [0, 0, 0, mm(3)] });
        body.push({
          text:
            `Diese Leistung ist mit der vereinbarten Vergütung nicht abgegolten. Wir kündigen hiermit an, dass uns dafür eine ` +
            `zusätzliche Vergütung zusteht${BASIS[kind] ? ` (${BASIS[kind]})` : ''}. Ein Nachtragsangebot erhalten Sie in Kürze` +
            `${record.startedOn ? '' : '; mit der Ausführung beginnen wir nach Ihrer Bestätigung bzw. wie angeordnet'}.`,
          margin: [0, 0, 0, mm(3)],
        });
      }
      body.push({ text: 'Mit freundlichen Grüßen', margin: [0, mm(4), 0, 0] });
      const subject = `${delay ? 'Behinderungsanzeige' : 'Ankündigung eines Nachtrags'} – ${record.number}${orderText ? `, ${orderText}` : ''}`;
      return { subject, recipient, info, body, fileName: `${delay ? 'Behinderungsanzeige' : 'Nachtragsankuendigung'}_${record.number}.pdf` };
    }

    // Nachtragsangebot
    info.push(['Datum', formatDate(record.offeredOn ?? today())]);
    if (record.state === 'offered' && record.responseDue) info.push(['Antwort bis', formatDate(record.responseDue)]);
    if (record.state === 'approved') info.push(['Beauftragt am', formatDate(record.approvedOn)]);
    const lines = await tx
      .select({
        positionNo: changeOrderLines.positionNo,
        description: changeOrderLines.description,
        longText: changeOrderLines.longText,
        quantity: changeOrderLines.quantity,
        unitPrice: changeOrderLines.unitPrice,
        subtotal: changeOrderLines.subtotal,
        taxRate: changeOrderLines.taxRate,
        uom: uoms.symbol,
      })
      .from(changeOrderLines)
      .leftJoin(uoms, eq(uoms.id, changeOrderLines.uomId))
      .where(and(eq(changeOrderLines.changeOrderId, record.id as number), eq(changeOrderLines.active, true)))
      .orderBy(asc(changeOrderLines.sequence), asc(changeOrderLines.id));
    const body: Content[] = [
      { text: 'Sehr geehrte Damen und Herren,', margin: [0, 0, 0, mm(3)] },
      {
        text:
          `${delay ? 'für die Mehrkosten aus der Behinderung' : `für die mit ${anordnung} verlangte Leistung`} „${record.name}“ ` +
          `zu ${orderText || 'unserem Auftrag'} bieten wir Ihnen an:`,
        margin: [0, 0, 0, mm(3)],
      },
    ];
    if (reason) body.push({ text: reason, margin: [0, 0, 0, mm(3)], fontSize: 9 });
    const head = ['Pos.', 'Leistung', 'Menge', 'EP (netto)', 'GP (netto)'].map((t, i) => ({ text: t, bold: true, color: GREY, fontSize: 8.5, alignment: i >= 2 ? 'right' : 'left' }));
    const total = lines.reduce((s, l) => s + Number(l.subtotal ?? 0), 0);
    const taxes = [...new Set(lines.map((l) => l.taxRate))];
    body.push({
      table: {
        headerRows: 1,
        widths: [mm(18), '*', mm(24), mm(24), mm(26)],
        body: [
          head,
          ...lines.map((l, i) => [
            l.positionNo ?? String(i + 1),
            { stack: [{ text: l.description }, ...(l.longText ? [{ text: l.longText, fontSize: 7.5, color: GREY }] : [])] },
            { text: `${qtyFmt.format(Number(l.quantity))} ${l.uom ?? ''}`.trim(), alignment: 'right' },
            { text: money.format(Number(l.unitPrice)), alignment: 'right' },
            { text: money.format(Number(l.subtotal ?? 0)), alignment: 'right' },
          ]),
          [{ text: 'Summe Nachtrag (netto)', colSpan: 4, bold: true }, '', '', '', { text: money.format(total), bold: true, alignment: 'right' }],
        ],
      },
      layout: 'lightHorizontalLines',
    } as Content);
    body.push({
      text: `zuzüglich Umsatzsteuer${taxes.length === 1 ? ` (${label(TAX, taxes[0])})` : ' nach den Sätzen der Positionen'}. Es gelten die Bedingungen des Hauptauftrags${order?.date ? ` vom ${formatDate(order.date)}` : ''}.`,
      fontSize: 9,
      margin: [0, mm(2), 0, mm(3)],
    });
    if (record.state === 'approved') {
      body.push({ text: `Beauftragt am ${formatDate(record.approvedOn)}${record.customerRef ? ` (Ihre Nachtragsnummer ${record.customerRef})` : ''} – vielen Dank.`, bold: true });
    } else {
      body.push({
        text: `Wir bitten um Ihre Beauftragung bis zum ${formatDate(record.responseDue ?? addDays(today(), 14))}${record.startedOn ? '' : ' – erst danach können wir die Leistung ausführen'}.`,
      });
    }
    body.push({ text: 'Mit freundlichen Grüßen', margin: [0, mm(4), 0, 0] });
    return {
      subject: `Nachtragsangebot ${record.number} – ${record.name}`,
      recipient,
      info,
      body,
      fileName: `Nachtragsangebot_${record.number}.pdf`,
    };
  },
});

export const changeOrderLineModel = defineModel({
  name: 'change_order_line',
  label: 'Nachtragsposition',
  labelPlural: 'Nachtragspositionen',
  app: APP,
  table: changeOrderLines,
  companyVia: 'changeOrderId',
  displayField: 'description',
  order: 'sequence',
  hideInMenu: true,
  fields: {
    changeOrderId: { label: 'Nachtrag', type: 'many2one', relation: 'change_order', required: true, list: true },
    positionNo: { label: 'OZ', type: 'char', maxLength: 30, list: true, search: true, help: 'z. B. N1.0010 oder die OZ der geänderten Position' },
    productId: { label: 'Produkt / Leistung', type: 'many2one', relation: 'product' },
    description: { label: 'Beschreibung', type: 'char', maxLength: 500, list: true, search: true, help: 'Leer = Produktname' },
    longText: { label: 'Langtext', type: 'text', widget: 'snippet:line' },
    quantity: { label: 'Menge', type: 'decimal', required: true, list: true },
    uomId: { label: 'Einheit', type: 'many2one', relation: 'uom', list: true },
    unitPrice: { label: 'Einzelpreis (netto)', type: 'money', list: true, help: 'Leer = Verkaufspreis des Produkts. Bei VOB/B auf Grundlage der Urkalkulation (Mehr- und Minderkosten)' },
    taxRate: { label: 'Umsatzsteuer', type: 'selection', options: TAX, help: 'Leer = Steuer des Produkts' },
    subtotal: { label: 'Betrag (netto)', type: 'money', readonly: true, list: true },
    orderLineId: { label: 'Auftragsposition', type: 'many2one', relation: 'sale_order_line', readonly: true, showIf: { orderLineId: { not: null } }, help: 'Beim Beauftragen angelegt' },
    sequence: { label: 'Reihenfolge', type: 'int' },
  },
  hooks: {
    async beforeCreate(data, ctx) {
      await fromProduct(data, ctx);
      needDescription(data);
    },
    async beforeWrite(data, old, ctx) {
      if (data.productId && data.productId !== old.productId) await fromProduct(data, ctx);
      if (data.description === '' || (data.description === null && !(data.productId ?? old.productId))) needDescription(data);
    },
  },
});
