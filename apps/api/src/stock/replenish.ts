/**
 * Nachbestellen aus Meldebeständen. Bestand, erwarteten Bestand und die Menge bis zum Höchstbestand rechnet die Datenbank
 * (Migration 0167); hier kommen Lieferant, Preis und die Belege dazu.
 *
 *  - suggestions(): erreichte Meldebestände, gruppiert wie die Belege, die daraus entstehen:
 *      Einkauf    je Lieferant, Lieferort und Unternehmen eine Bestellung (Preis aus den Lieferantenpreisen)
 *      Nachfüllen je Lagerort (z. B. Fahrzeug) und Quelllager eine Materialanforderung („Beschaffen“ kommissioniert dann
 *                 aus dem Lager und bestellt, was dort fehlt)
 *  - replenish(): legt die Belege als Entwurf an; ein eigener Entwurf für denselben Lieferanten bzw. Ort wird ergänzt
 *
 * Lieferant: der am Meldebestand, sonst der Hauptlieferant des Produkts, sonst der günstigste mit Preis.
 */
import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { ForbiddenException } from '@nestjs/common';
import type { Tx } from '../db/client';
import { materialRequestLines, materialRequests, partners, products, purchaseOrderLines, purchaseOrders, stockLocations, stockReorderRules, uoms } from '../db/schema';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import { hasPermission } from '../core/registry';
import { nextSequence } from '../core/sequences';
import { bestSupplierItem } from './datanorm';

const num = (v: unknown) => Number(v ?? 0);
const q3 = (n: number) => String(Math.round(n * 1000) / 1000);
const r2 = (n: number) => Math.round(n * 100) / 100;

export interface SuggestionLine {
  ruleId: number;
  productId: number;
  product: string;
  code: string | null;
  uom: string | null;
  locationId: number;
  location: string;
  onHand: string;
  reserved: string;
  incoming: string;
  forecast: string;
  min: string;
  max: string;
  multiple: string | null;
  /** vorgeschlagene Menge: bis zum Höchstbestand, mindestens die Mindestmenge des Lieferanten */
  qty: string;
  price: string | null;
  amount: number;
  /** Hinweise, z. B. Mindestmenge, Verpackungseinheit, frei im Quelllager */
  hints: string[];
}

export interface SuggestionGroup {
  key: string;
  kind: 'buy' | 'refill';
  title: string;
  supplierId: number | null;
  locationId: number;
  sourceLocationId: number | null;
  companyId: number | null;
  /** warum nicht bestellbar (kein Lieferant, nicht einkaufbar) */
  blocked: string | null;
  lines: SuggestionLine[];
  total: number;
}

type RuleRow = {
  r: typeof stockReorderRules.$inferSelect;
  p: typeof products.$inferSelect;
  uom: string | null;
  location: string | null;
  source: string | null;
};

async function loadRules(tx: Tx, user: UserContext, ids?: number[]): Promise<RuleRow[]> {
  return tx
    .select({
      r: stockReorderRules,
      p: products,
      uom: uoms.symbol,
      location: sql<string | null>`coalesce(${stockLocations.completeName}, ${stockLocations.name})`,
      source: sql<string | null>`(SELECT coalesce(s.complete_name, s.name) FROM stock_locations s WHERE s.id = ${stockReorderRules.sourceLocationId})`,
    })
    .from(stockReorderRules)
    .innerJoin(products, eq(products.id, stockReorderRules.productId))
    .innerJoin(stockLocations, eq(stockLocations.id, stockReorderRules.locationId))
    .leftJoin(uoms, eq(uoms.id, products.uomId))
    .where(
      and(
        eq(stockReorderRules.active, true),
        // wie die Liste: Meldebestände der angezeigten Unternehmen und solche ohne Unternehmen
        user.companyIds.length ? or(isNull(stockReorderRules.companyId), inArray(stockReorderRules.companyId, user.companyIds)) : isNull(stockReorderRules.companyId),
        ids ? inArray(stockReorderRules.id, ids.length ? ids : [0]) : eq(stockReorderRules.triggered, true),
      ),
    )
    .orderBy(asc(products.name), asc(stockReorderRules.id));
}

/** frei im Quelllager (samt Plätzen) minus schon Kommissioniertes */
async function freeIn(tx: Tx, productId: number, locationId: number) {
  const res = await tx.execute(sql`
    SELECT coalesce((SELECT sum(q.quantity) FROM stock_quants q WHERE q.product_id = ${productId} AND q.location_id IN (SELECT stock_location_tree(${locationId}))), 0)
         - coalesce((SELECT sum(m.quantity) FROM stock_moves m WHERE m.product_id = ${productId} AND m.state = 'draft'
                       AND m.from_location_id IN (SELECT stock_location_tree(${locationId}))), 0) AS free`);
  return num((res.rows[0] as { free: string }).free);
}

/** Vorschlag für einen Meldebestand: Gruppe (Lieferant bzw. Quelllager) und Zeile */
async function suggest(tx: Tx, row: RuleRow, qtyOverride?: number) {
  const { r, p } = row;
  const hints: string[] = [];
  let qty = qtyOverride ?? num(r.qtyToOrder);
  const base = {
    ruleId: r.id,
    productId: p.id,
    product: p.name,
    uom: row.uom,
    locationId: r.locationId,
    location: row.location ?? '',
    onHand: r.qtyOnHand,
    reserved: r.qtyReserved,
    incoming: r.qtyIncoming,
    forecast: r.qtyForecast,
    min: r.minQty,
    max: r.maxQty,
    multiple: r.multiple,
  };
  if (r.sourceLocationId) {
    const free = await freeIn(tx, p.id, r.sourceLocationId);
    if (free < qty) hints.push(free > 0 ? `im Lager frei nur ${fmt(free)} – der Rest wird beim Beschaffen bestellt` : 'im Lager nicht vorrätig – wird beim Beschaffen bestellt');
    const price = p.costPrice;
    return {
      group: {
        key: `refill:${r.locationId}:${r.sourceLocationId}`,
        kind: 'refill' as const,
        title: `${row.location} aus ${row.source}`,
        supplierId: null,
        locationId: r.locationId,
        sourceLocationId: r.sourceLocationId,
        companyId: r.companyId,
        blocked: null,
      },
      line: { ...base, code: p.defaultCode, qty: q3(qty), price, amount: r2(qty * num(price)), hints },
    };
  }
  let supplierId = r.supplierId ?? p.supplierId ?? null;
  const item = supplierId ? await bestSupplierItem(tx, p.id, supplierId) : await bestSupplierItem(tx, p.id);
  supplierId = supplierId ?? item?.partnerId ?? null;
  if (qtyOverride === undefined && item?.minQty && qty < num(item.minQty)) {
    qty = num(item.minQty);
    hints.push(`Mindestmenge des Lieferanten ${fmt(num(item.minQty))}`);
  }
  const pack = num(item?.packQty);
  if (pack > 1 && Math.abs(qty / pack - Math.round(qty / pack)) > 1e-9) hints.push(`Verpackungseinheit ${fmt(pack)}`);
  const price = item?.price ?? p.costPrice;
  const [s] = supplierId ? await tx.select({ name: partners.name }).from(partners).where(eq(partners.id, supplierId)) : [];
  const blocked = !p.canBePurchased ? 'nicht als „Kann eingekauft werden“ markiert' : !supplierId ? 'kein Lieferant – am Produkt einen Hauptlieferanten oder einen Lieferantenpreis eintragen' : null;
  return {
    group: {
      key: blocked ? `blocked:${blocked}` : `buy:${supplierId}:${r.locationId}:${r.companyId ?? 0}`,
      kind: 'buy' as const,
      title: blocked ? (p.canBePurchased ? 'Ohne Lieferant' : 'Nicht einkaufbar') : `${s?.name ?? '?'} – Lieferung an ${row.location}`,
      supplierId: blocked ? null : supplierId,
      locationId: r.locationId,
      sourceLocationId: null,
      companyId: r.companyId,
      blocked,
    },
    line: { ...base, code: item?.code ?? p.defaultCode, qty: q3(qty), price, amount: r2(qty * num(price)), hints },
  };
}

const fmt = (n: number) => n.toLocaleString('de-DE', { maximumFractionDigits: 3 });

/** Erreichte Meldebestände als Vorschläge, gruppiert nach dem Beleg, der daraus entsteht */
export async function suggestions(tx: Tx, user: UserContext): Promise<SuggestionGroup[]> {
  const groups = new Map<string, SuggestionGroup>();
  for (const row of await loadRules(tx, user)) {
    const { group, line } = await suggest(tx, row);
    const g = groups.get(group.key) ?? { ...group, lines: [], total: 0 };
    g.lines.push(line);
    g.total = r2(g.total + line.amount);
    groups.set(group.key, g);
  }
  // Einkauf vor Nachfüllen, Gesperrtes zuletzt; sonst nach Titel
  const rank = (g: SuggestionGroup) => (g.blocked ? 2 : g.kind === 'buy' ? 0 : 1);
  return [...groups.values()].sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title, 'de'));
}

export interface CreatedDoc {
  model: 'purchase_order' | 'material_request';
  id: number;
  number: string;
  title: string;
  lines: number;
}

/**
 * Belege anlegen: lines = Meldebestand und Menge (aus dem Vorschlag, ggf. geändert). Wer nur nachfüllen darf
 * (Materialanforderung), kann keine Bestellung anlegen und umgekehrt.
 */
export async function replenish(tx: Tx, user: UserContext, input: { ruleId: number; qty?: number | string | null }[]): Promise<{ docs: CreatedDoc[]; message: string }> {
  if (!input.length) throw new UserError('Bitte mindestens einen Meldebestand auswählen');
  const qtyOf = new Map<number, number | undefined>();
  for (const l of input) {
    const q = l.qty === undefined || l.qty === null || l.qty === '' ? undefined : Number(l.qty);
    if (q !== undefined && !(Number.isFinite(q) && q > 0)) throw new UserError('Die Menge muss größer als 0 sein', 400, { qty: 'Ungültig' });
    qtyOf.set(Number(l.ruleId), q);
  }
  const rows = await loadRules(tx, user, [...qtyOf.keys()]);
  if (rows.length !== qtyOf.size) throw new UserError('Ein Meldebestand fehlt oder ist archiviert', 404);

  const plan = new Map<string, { group: Omit<SuggestionGroup, 'lines' | 'total'>; lines: { row: RuleRow; qty: number; price: string | null }[] }>();
  for (const row of rows) {
    const { group, line } = await suggest(tx, row, qtyOf.get(row.r.id));
    if (group.blocked) throw new UserError(`${row.p.name}: ${group.blocked}`, 409);
    if (!(num(line.qty) > 0)) throw new UserError(`${row.p.name}: Der Meldebestand ist nicht erreicht – bitte eine Menge angeben`, 409);
    const p = plan.get(group.key) ?? { group, lines: [] };
    p.lines.push({ row, qty: num(line.qty), price: line.price });
    plan.set(group.key, p);
  }
  const kinds = new Set([...plan.values()].map((p) => p.group.kind));
  if (kinds.has('buy') && !hasPermission(user.permissions, 'purchase_order', 'create')) throw new ForbiddenException('Zum Bestellen fehlt das Recht, Bestellungen anzulegen');
  if (kinds.has('refill') && !hasPermission(user.permissions, 'material_request', 'create')) throw new ForbiddenException('Zum Nachfüllen fehlt das Recht, Materialanforderungen anzulegen');

  const docs: CreatedDoc[] = [];
  for (const { group, lines } of plan.values()) {
    if (group.kind === 'buy') docs.push(await purchase(tx, user, group, lines));
    else docs.push(await refill(tx, user, group, lines));
  }
  const parts = docs.map((d) => `${d.model === 'purchase_order' ? 'Bestellung' : 'Anforderung'} ${d.number} (${d.lines} Position${d.lines === 1 ? '' : 'en'})`);
  const next = kinds.size > 1 ? 'bestellen bzw. anfordern' : kinds.has('buy') ? 'bestellen' : 'anfordern';
  return { docs, message: `Angelegt bzw. ergänzt: ${parts.join(', ')} – bitte prüfen und ${next}` };
}

async function purchase(tx: Tx, user: UserContext, group: Omit<SuggestionGroup, 'lines' | 'total'>, lines: { row: RuleRow; qty: number; price: string | null }[]): Promise<CreatedDoc> {
  // eigenen Entwurf für denselben Lieferanten und Lieferort ergänzen (ohne Projekt – Lagerware)
  const [existing] = await tx
    .select({ id: purchaseOrders.id, number: purchaseOrders.number })
    .from(purchaseOrders)
    .where(
      and(
        eq(purchaseOrders.partnerId, group.supplierId!),
        eq(purchaseOrders.state, 'draft'),
        eq(purchaseOrders.active, true),
        eq(purchaseOrders.createdBy, user.id),
        eq(purchaseOrders.locationId, group.locationId),
        isNull(purchaseOrders.projectId),
        sql`${purchaseOrders.companyId} IS NOT DISTINCT FROM ${group.companyId}`,
      ),
    )
    .orderBy(asc(purchaseOrders.id))
    .limit(1);
  let order = existing ? { id: existing.id, number: existing.number! } : null;
  if (!order) {
    const [created] = await tx
      .insert(purchaseOrders)
      .values({
        number: await nextSequence(tx, 'purchase_order'),
        partnerId: group.supplierId!,
        locationId: group.locationId,
        notes: 'Nachbestellung aus Meldebeständen',
        companyId: group.companyId,
        createdBy: user.id,
        updatedBy: user.id,
      })
      .returning({ id: purchaseOrders.id, number: purchaseOrders.number });
    order = { id: created.id, number: created.number! };
  }
  for (const { row, qty, price } of lines) {
    await tx.insert(purchaseOrderLines).values({
      orderId: order.id,
      productId: row.p.id,
      description: row.p.name,
      quantity: q3(qty),
      uomId: row.p.uomId,
      unitPrice: price ?? '0',
      taxRate: row.p.taxRate,
      reorderRuleId: row.r.id,
      createdBy: user.id,
      updatedBy: user.id,
    });
  }
  return { model: 'purchase_order', id: order.id, number: order.number, title: group.title, lines: lines.length };
}

async function refill(tx: Tx, user: UserContext, group: Omit<SuggestionGroup, 'lines' | 'total'>, lines: { row: RuleRow; qty: number }[]): Promise<CreatedDoc> {
  const [existing] = await tx
    .select({ id: materialRequests.id, number: materialRequests.number })
    .from(materialRequests)
    .where(
      and(
        eq(materialRequests.state, 'draft'),
        eq(materialRequests.active, true),
        eq(materialRequests.createdBy, user.id),
        eq(materialRequests.locationId, group.locationId),
        eq(materialRequests.sourceLocationId, group.sourceLocationId!),
        isNull(materialRequests.projectId),
        isNull(materialRequests.taskId),
        sql`EXISTS (SELECT 1 FROM material_request_lines x WHERE x.request_id = ${materialRequests.id} AND x.reorder_rule_id IS NOT NULL)`,
      ),
    )
    .orderBy(asc(materialRequests.id))
    .limit(1);
  let req = existing ? { id: existing.id, number: existing.number! } : null;
  if (!req) {
    const [loc] = await tx.select({ name: stockLocations.name }).from(stockLocations).where(eq(stockLocations.id, group.locationId));
    const [created] = await tx
      .insert(materialRequests)
      .values({
        number: await nextSequence(tx, 'material_request'),
        name: `Nachfüllen ${loc?.name ?? ''}`.trim().slice(0, 200),
        locationId: group.locationId,
        sourceLocationId: group.sourceLocationId,
        notes: 'Auffüllen auf den Höchstbestand (Meldebestände)',
        companyId: group.companyId,
        createdBy: user.id,
        updatedBy: user.id,
      })
      .returning({ id: materialRequests.id, number: materialRequests.number });
    req = { id: created.id, number: created.number! };
  }
  for (const { row, qty } of lines) {
    await tx.insert(materialRequestLines).values({
      requestId: req.id,
      productId: row.p.id,
      quantity: q3(qty),
      reorderRuleId: row.r.id,
      createdBy: user.id,
      updatedBy: user.id,
    });
  }
  return { model: 'material_request', id: req.id, number: req.number, title: group.title, lines: lines.length };
}
