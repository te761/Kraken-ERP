/**
 * Serviceverträge: wiederkehrende Rechnungen (als Entwurf) und Termine vor Ort (als Aufgaben).
 * Regeln zu Laufzeit, Kündigung, Statusfolge und Beträgen stehen in der Datenbank (Migration 0054).
 */
import { and, asc, eq, inArray, isNotNull, lte, sql } from 'drizzle-orm';
import type { Tx } from '../db/client';
import {
  auditLog,
  devices,
  invoiceLines,
  invoices,
  products,
  projects,
  serviceContractDevices,
  serviceContractLines,
  serviceContracts,
  tasks,
  taskStages,
  messages,
} from '../db/schema';
import { nextSequence } from '../core/sequences';

type Contract = typeof serviceContracts.$inferSelect;

/** Endgültiges Ende: nur bei Kündigung oder ohne Verlängerung – sonst verlängert sich der Vertrag */
const finalEnd = (c: Contract) => (c.endDate && (c.state === 'notice' || c.renewMonths === 0) ? c.endDate : null);

export const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
const addMonths = (d: string, m: number) => {
  const x = new Date(`${d}T12:00:00Z`);
  const day = x.getUTCDate();
  x.setUTCDate(1);
  x.setUTCMonth(x.getUTCMonth() + m);
  const last = new Date(Date.UTC(x.getUTCFullYear(), x.getUTCMonth() + 1, 0)).getUTCDate();
  x.setUTCDate(Math.min(day, last));
  return x.toISOString().slice(0, 10);
};
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const days = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86_400_000) + 1;
const de = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('de-DE', { timeZone: 'UTC', day: '2-digit', month: '2-digit', year: 'numeric' });

/** Projekt für die Termine des Vertrags (einmal je Vertrag) */
export async function ensureProject(tx: Tx, c: Contract, userId: number | null): Promise<number> {
  if (c.projectId) return c.projectId;
  const [p] = await tx
    .insert(projects)
    .values({
      name: `${c.number ?? ''} ${c.name}`.trim(),
      partnerId: c.partnerId,
      businessAreaId: c.businessAreaId,
      startDate: c.startDate,
      state: 'active',
      companyId: c.companyId,
      createdBy: userId,
      updatedBy: userId,
    })
    .returning({ id: projects.id });
  await tx.update(serviceContracts).set({ projectId: p.id }).where(eq(serviceContracts.id, c.id));
  c.projectId = p.id;
  return p.id;
}

/**
 * Fällige Rechnungen eines Vertrags als Entwürfe anlegen (auch mehrere Zeiträume nachholen).
 * Im Voraus: Zeitraum ab nächstem Rechnungsdatum; nachträglich: der Zeitraum davor. Endet der Vertrag
 * im Zeitraum, wird anteilig nach Tagen berechnet.
 */
export async function invoiceContract(tx: Tx, contractId: number, upTo: string, userId: number | null): Promise<number[]> {
  const created: number[] = [];
  for (let guard = 0; guard < 36; guard++) {
    const [c] = await tx.select().from(serviceContracts).where(eq(serviceContracts.id, contractId)).for('update');
    if (!c || !['active', 'notice'].includes(c.state) || !c.billingMonths || !c.nextInvoiceOn || c.nextInvoiceOn > upTo) break;
    const start = c.billingMode === 'advance' ? c.nextInvoiceOn : addMonths(c.nextInvoiceOn, -c.billingMonths);
    const fullEnd = addDays(addMonths(start, c.billingMonths), -1);
    const stop = finalEnd(c);
    if (stop && start > stop) {
      await tx.update(serviceContracts).set({ nextInvoiceOn: null }).where(eq(serviceContracts.id, c.id));
      break;
    }
    const end = stop && stop < fullEnd ? stop : fullEnd;
    const factor = end === fullEnd ? 1 : days(start, end) / days(start, fullEnd);
    const lines = await tx
      .select({ l: serviceContractLines, uomId: products.uomId })
      .from(serviceContractLines)
      .leftJoin(products, eq(products.id, serviceContractLines.productId))
      .where(and(eq(serviceContractLines.contractId, c.id), eq(serviceContractLines.active, true)))
      .orderBy(asc(serviceContractLines.sequence), asc(serviceContractLines.id));
    const next = addMonths(c.nextInvoiceOn, c.billingMonths);
    if (lines.length) {
      const [inv] = await tx
        .insert(invoices)
        .values({
          partnerId: c.partnerId,
          projectId: c.projectId,
          businessAreaId: c.businessAreaId,
          serviceContractId: c.id,
          invoiceType: 'standard',
          serviceStart: start,
          serviceEnd: end,
          paymentTermDays: c.paymentTermDays,
          customerRef: c.number,
          introText: `gemäß Vertrag ${c.number} berechnen wir Ihnen für den Zeitraum ${de(start)} bis ${de(end)}:`,
          companyId: c.companyId!,
          createdBy: userId,
          updatedBy: userId,
        })
        .returning({ id: invoices.id });
      await tx.insert(invoiceLines).values(
        lines.map(({ l, uomId }, i) => ({
          invoiceId: inv.id,
          sequence: (i + 1) * 10,
          productId: l.productId,
          description: factor < 1 ? `${l.description} (anteilig ${days(start, end)} von ${days(start, fullEnd)} Tagen)` : l.description,
          quantity: l.quantity,
          uomId: l.uomId ?? uomId,
          // anteilig: Preis kürzen (Mengen haben nur zwei Nachkommastellen)
          unitPrice: factor < 1 ? (Math.round(Number(l.unitPrice) * factor * 100) / 100).toFixed(2) : l.unitPrice,
          taxRate: l.taxRate,
          createdBy: userId,
          updatedBy: userId,
        })),
      );
      await tx.insert(auditLog).values({ model: 'invoice', recordId: inv.id, action: 'create', userId, changes: { aus: c.number, zeitraum: `${start} bis ${end}` } });
      created.push(inv.id);
    }
    await tx
      .update(serviceContracts)
      // Zeitraum der nächsten Rechnung beginnt nach Vertragsende → keine weitere Rechnung
      .set({ nextInvoiceOn: stop && (c.billingMode === 'advance' ? next : addMonths(next, -c.billingMonths)) > stop ? null : next, updatedAt: new Date() })
      .where(eq(serviceContracts.id, c.id));
  }
  return created;
}

/**
 * Termin vor Ort als Aufgabe anlegen, sobald er näher als die Vorlaufzeit ist (einmal je Termin),
 * mit Frist, Einsatzort, Geräten, geplanten Stunden und vorgesehenem Formular; danach rückt der nächste Termin vor.
 */
export async function scheduleContract(tx: Tx, contractId: number, asOf: string, userId: number | null, force = false): Promise<number | null> {
  const [c] = await tx.select().from(serviceContracts).where(eq(serviceContracts.id, contractId)).for('update');
  if (!c || !['active', 'notice'].includes(c.state) || !c.serviceMonths || !c.nextServiceOn) return null;
  if (!force && addDays(c.nextServiceOn, -c.serviceLeadDays) > asOf) return null;
  const stop = finalEnd(c);
  if (stop && c.nextServiceOn > stop) {
    await tx.update(serviceContracts).set({ nextServiceOn: null }).where(eq(serviceContracts.id, c.id));
    return null;
  }
  const projectId = await ensureProject(tx, c, userId);
  const covered = await tx
    .select({ name: products.name, serial: devices.serialNumber })
    .from(serviceContractDevices)
    .innerJoin(devices, eq(devices.id, serviceContractDevices.deviceId))
    .innerJoin(products, eq(products.id, devices.productId))
    .where(eq(serviceContractDevices.contractId, c.id));
  const [stage] = await tx.select({ id: taskStages.id }).from(taskStages).where(and(eq(taskStages.active, true), eq(taskStages.closed, false))).orderBy(asc(taskStages.sequence)).limit(1);
  const [t] = await tx
    .insert(tasks)
    .values({
      number: await nextSequence(tx, 'task'),
      // „Wartung: Wartung Heizung“ vermeiden
      name: c.name.toLowerCase().startsWith(c.serviceTitle.toLowerCase()) ? c.name : `${c.serviceTitle}: ${c.name}`,
      projectId,
      partnerId: c.partnerId,
      siteStreet: c.siteStreet,
      siteZip: c.siteZip,
      siteCity: c.siteCity,
      stageId: stage?.id ?? null,
      deadline: c.nextServiceOn,
      allocatedHours: c.serviceHours,
      serviceContractId: c.id,
      formTemplateId: c.formTemplateId,
      voucherNumber: c.number,
      description: [
        `${c.serviceTitle} laut Vertrag ${c.number}, fällig am ${de(c.nextServiceOn)}.`,
        covered.length ? `Geräte:\n${covered.map((d) => `– ${d.name}, Seriennummer ${d.serial}`).join('\n')}` : '',
        c.notes ?? '',
      ]
        .filter(Boolean)
        .join('\n\n'),
      companyId: c.companyId,
      createdBy: userId,
      updatedBy: userId,
    })
    .returning({ id: tasks.id });
  await tx
    .update(serviceContracts)
    .set({ nextServiceOn: addMonths(c.nextServiceOn, c.serviceMonths), updatedAt: new Date() })
    .where(eq(serviceContracts.id, c.id));
  return t.id;
}

/** Vorlauf des Hinweises auf die Preisanpassung (Tage vor dem Stichtag) */
export const PRICE_ADJUST_LEAD_DAYS = 60;

/** Verantwortliche/r des Vertrags, sonst alle, die Verträge bearbeiten dürfen */
async function notifyOwners(tx: Tx, c: Contract, title: string, body: string) {
  await tx.execute(sql`SELECT kraken_notify(u.ids, ${title}, ${body}, ${`/m/service_contract/${c.id}`}, 'service_contract_end', 'service_contract', ${c.id})
    FROM (SELECT CASE WHEN ${c.userId}::int IS NOT NULL THEN ARRAY[${c.userId}::int] ELSE kraken_users_with('service_contract.write', ${c.companyId}::int) END AS ids) u
    WHERE coalesce(array_length(u.ids, 1), 0) > 0`);
}

/** Tageslauf: Laufzeiten (Datenbank), fällige Rechnungen, fällige Termine */
export async function runContractJobs(tx: Tx, asOf = today()) {
  // Tageslauf und manuelle Aktion nacheinander, nie gleichzeitig (sonst würde eine Preisanpassung doppelt angewendet)
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('kraken_contract_jobs'))`);
  const status = (await tx.execute(sql`SELECT service_contracts_daily() AS r`)).rows[0] as { r: { renewed: number; ended: number; reminded: number } };
  // Preisanpassung zuerst: fällt der Stichtag auf den Rechnungstag, gilt der neue Preis schon für diesen Zeitraum.
  // Verpasste Stichtage (Server lief nicht) werden in einem Durchgang nachgeholt, damit Rechnungen dazwischen
  // keine Zwischenpreise bekommen. Gerechnet wird mit dem ungerundeten Preis (price_exact), gerundet nur der Einzelpreis.
  const adjust = await tx
    .select()
    .from(serviceContracts)
    .where(and(inArray(serviceContracts.state, ['active', 'notice']), isNotNull(serviceContracts.priceAdjustOn), lte(serviceContracts.priceAdjustOn, asOf)));
  for (const c of adjust) {
    const pct = Number(c.priceAdjustPercent ?? 0);
    const dates: string[] = [];
    for (let d = c.priceAdjustOn!; d <= asOf && dates.length < 50; d = addMonths(d, 12)) dates.push(d);
    const next = addMonths(dates[dates.length - 1], 12);
    if (pct) {
      await tx.execute(sql`UPDATE service_contract_lines
        SET price_exact = coalesce(price_exact, unit_price) * power(${1 + pct / 100}::numeric, ${dates.length}::int),
            unit_price = round(coalesce(price_exact, unit_price) * power(${1 + pct / 100}::numeric, ${dates.length}::int), 2),
            updated_at = now()
        WHERE contract_id = ${c.id} AND active`);
    }
    await tx.update(serviceContracts).set({ priceAdjustOn: next, updatedAt: new Date() }).where(eq(serviceContracts.id, c.id));
    const [after] = await tx.select({ y: serviceContracts.amountPerYear }).from(serviceContracts).where(eq(serviceContracts.id, c.id));
    const pctDe = pct.toLocaleString('de-DE');
    const when = dates.length === 1 ? `zum ${de(dates[0])}` : `zu ${dates.length} verpassten Stichtagen (${dates.map(de).join(', ')}) nachgeholt`;
    await tx.insert(messages).values({
      model: 'service_contract',
      recordId: c.id,
      body: pct
        ? `Preisanpassung ${pctDe} % ${when}: neuer Jahresbetrag ${Number(after.y).toLocaleString('de-DE', { style: 'currency', currency: 'EUR' })}. Nächster Stichtag ${de(next)}.`
        : `Preisanpassung ${when} übersprungen (0 %).`,
      createdBy: null,
    });
    if (pct) {
      await notifyOwners(tx, c, `Preisanpassung ${c.number}: ${pctDe} %${dates.length > 1 ? ` × ${dates.length}` : ''}`,
        `${c.name} – ${dates.length > 1 ? `${dates.length} Stichtage auf einmal nachgeholt. ` : ''}Kunden rechtzeitig informieren (Textform, § 315 BGB bzw. Vertragsklausel).`);
    }
  }
  // Hinweis vorab: so viele Tage vor dem Stichtag, damit der Kunde rechtzeitig informiert werden kann (einmal je Stichtag)
  const upcoming = await tx
    .select()
    .from(serviceContracts)
    .where(
      and(
        inArray(serviceContracts.state, ['active', 'notice']),
        isNotNull(serviceContracts.priceAdjustOn),
        sql`coalesce(${serviceContracts.priceAdjustPercent}, 0) <> 0`,
        sql`${serviceContracts.priceAdjustOn} > ${asOf}::date AND ${serviceContracts.priceAdjustOn} - ${PRICE_ADJUST_LEAD_DAYS}::int <= ${asOf}::date`,
        sql`${serviceContracts.priceAdjustRemindedFor} IS DISTINCT FROM ${serviceContracts.priceAdjustOn}`,
      ),
    );
  for (const c of upcoming) {
    const stop = finalEnd(c);
    if (!stop || stop >= c.priceAdjustOn!) {
      await notifyOwners(tx, c, `Preisanpassung ${c.number} am ${de(c.priceAdjustOn!)}: ${Number(c.priceAdjustPercent).toLocaleString('de-DE')} %`,
        `${c.name} – jetzt den Kunden informieren (Textform, § 315 BGB bzw. Vertragsklausel). Kraken passt die Preise am Stichtag an.`);
    }
    await tx.update(serviceContracts).set({ priceAdjustRemindedFor: c.priceAdjustOn }).where(eq(serviceContracts.id, c.id));
  }
  const due = await tx
    .select({ id: serviceContracts.id })
    .from(serviceContracts)
    .where(and(inArray(serviceContracts.state, ['active', 'notice']), isNotNull(serviceContracts.nextInvoiceOn), lte(serviceContracts.nextInvoiceOn, asOf)));
  const invoiced: number[] = [];
  for (const c of due) invoiced.push(...(await invoiceContract(tx, c.id, asOf, null)));
  const visits = await tx
    .select({ id: serviceContracts.id })
    .from(serviceContracts)
    .where(
      and(
        inArray(serviceContracts.state, ['active', 'notice']),
        isNotNull(serviceContracts.nextServiceOn),
        sql`${serviceContracts.nextServiceOn} - ${serviceContracts.serviceLeadDays} <= ${asOf}::date`,
      ),
    );
  let scheduled = 0;
  for (const c of visits) if (await scheduleContract(tx, c.id, asOf, null)) scheduled++;

  if (invoiced.length) {
    // Faktura Bescheid geben: Entwürfe prüfen und buchen
    await tx.execute(sql`SELECT kraken_notify(u.ids, ${`${invoiced.length} Vertragsrechnung${invoiced.length === 1 ? '' : 'en'} als Entwurf erstellt`},
      'Bitte prüfen und buchen.', '/m/invoice?f.state=draft', 'service_contract_invoices', 'invoice', ${invoiced[0]})
      FROM (SELECT array_agg(DISTINCT x) AS ids FROM (SELECT unnest(kraken_users_with('invoice.write', c.company_id)) x FROM service_contracts c WHERE c.id IN (SELECT service_contract_id FROM invoices WHERE id = ANY(${`{${invoiced.join(',')}}`}::int[]))) y) u
      WHERE u.ids IS NOT NULL`);
  }
  return { ...status.r, invoiced: invoiced.length, scheduled, adjusted: adjust.length };
}
