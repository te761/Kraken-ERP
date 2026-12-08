/**
 * Vorlagenpakete: Inhalte für eine Branche oder Arbeitsweise (Geschäftsbereiche, Projektvorlagen mit Schritten,
 * Formularvorlagen, eigene Felder, Geräte-Arten, Steuerhinweise) als JSON-Datei in apps/api/packages.
 * Kraken selbst bleibt branchenneutral; installiert wird nur, was ein Betrieb braucht.
 * Installieren ist wiederholbar: Vorhandenes (gleiches Kürzel bzw. gleicher Name) bleibt unverändert – außer bei einer
 * neueren Paketversion: dann werden Formularvorlagen, eigene Felder, Bezeichnungen, Steuerhinweise, Kategorien und
 * Vorlagen aus dem Paket auf den Stand des Pakets gebracht (Schritte nur ergänzt, nie gelöscht).
 */
import { and, asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import fs from 'node:fs';
import path from 'node:path';
import { db, Tx } from '../db/client';
import {
  businessAreas,
  customFields,
  deviceKinds,
  formTemplates,
  installedPackages,
  projectTemplates,
  projectTemplateSteps,
  taxNotes,
  terms,
  ticketCategories,
} from '../db/schema';
import { loadTerms } from '../core/terms';
import { UserError } from '../core/errors';
import { getModel, supportsCustomFields, tableOf } from '../core/registry';
import { loadCustomFields } from '../core/customFields';
import { formSchemaDef } from '../forms/schema';

export interface PackageFile {
  code: string;
  name: string;
  version: number;
  description: string;
  requires?: string[];
  customFields?: {
    model: string;
    code: string;
    label: string;
    type: string;
    optionsText?: string;
    relation?: string;
    digits?: number;
    required?: boolean;
    inList?: boolean;
    searchable?: boolean;
    section?: string;
    sequence?: number;
    help?: string;
    reference?: boolean;
    importKey?: string;
  }[];
  deviceKinds?: { name: string; sumPower?: boolean; sequence?: number }[];
  taxNotes?: { name: string; rate: string; invoiceNote: string }[];
  businessAreas?: { code?: string; name: string; sequence?: number; description?: string }[];
  formTemplates?: { code: string; name: string; appliesTo: string; sequence?: number; description?: string; schema: unknown }[];
  projectTemplates?: {
    name: string;
    businessArea?: string;
    sequence?: number;
    description?: string;
    steps: { sequence?: number; name: string; description?: string; kind: string; dueFrom: string; dueDays?: number; after?: string; form?: string }[];
  }[];
  /** eigene Bezeichnungen (Bereich oder Feld umbenannt) */
  terms?: { model: string; field?: string | null; label: string; labelPlural?: string | null }[];
  ticketCategories?: { name: string; responseHours?: number | null; resolveHours?: number | null; sequence?: number }[];
}

/** Prüfung einer hochgeladenen Paketdatei – mit verständlicher Meldung, wo etwas fehlt */
const name = z.string().trim().min(1).max(200);
const packageSchema = z.object({
  code: z.string().regex(/^[a-z0-9][a-z0-9-]{1,59}$/, 'Kürzel: Kleinbuchstaben, Ziffern und Bindestriche'),
  name,
  version: z.coerce.number().int().min(1).default(1),
  description: z.string().max(5000).default(''),
  requires: z.array(z.string()).optional(),
  customFields: z
    .array(
      z.object({
        model: z.string(), code: z.string().regex(/^[a-z][a-z0-9_]{0,59}$/, 'Feldkürzel: Kleinbuchstaben, Ziffern, _'), label: name, type: z.string(),
        optionsText: z.string().optional(), relation: z.string().optional(), digits: z.number().int().optional(), required: z.boolean().optional(),
        inList: z.boolean().optional(), searchable: z.boolean().optional(), section: z.string().optional(), sequence: z.number().int().optional(),
        help: z.string().optional(), reference: z.boolean().optional(), importKey: z.string().optional(),
      }),
    )
    .optional(),
  deviceKinds: z.array(z.object({ name, sumPower: z.boolean().optional(), sequence: z.number().int().optional() })).optional(),
  taxNotes: z.array(z.object({ name, rate: z.coerce.string(), invoiceNote: z.string().min(1) })).optional(),
  businessAreas: z.array(z.object({ code: z.string().optional(), name, sequence: z.number().int().optional(), description: z.string().optional() })).optional(),
  formTemplates: z
    .array(z.object({ code: z.string().min(1).max(50), name, appliesTo: z.string(), sequence: z.number().int().optional(), description: z.string().optional(), schema: z.unknown() }))
    .optional(),
  projectTemplates: z
    .array(
      z.object({
        name, businessArea: z.string().optional(), sequence: z.number().int().optional(), description: z.string().optional(),
        steps: z
          .array(
            z.object({
              sequence: z.number().int().optional(), name, description: z.string().optional(), kind: z.string(), dueFrom: z.string(),
              dueDays: z.number().int().optional(), after: z.string().optional(), form: z.string().optional(),
            }),
          )
          .default([]),
      }),
    )
    .optional(),
  terms: z.array(z.object({ model: z.string(), field: z.string().nullish(), label: name, labelPlural: z.string().nullish() })).optional(),
  ticketCategories: z
    .array(z.object({ name, responseHours: z.number().int().nullish(), resolveHours: z.number().int().nullish(), sequence: z.number().int().optional() }))
    .optional(),
});

/** Paketdatei prüfen; Fehler nennt die Stelle (z. B. „projectTemplates › 2 › steps › 1 › kind“) */
export function parsePackage(raw: unknown): PackageFile {
  const r = packageSchema.safeParse(raw);
  if (!r.success) {
    const i = r.error.issues[0];
    const where = i.path.map((x) => (typeof x === 'number' ? String(x + 1) : String(x))).join(' › ');
    throw new UserError(`Keine gültige Paketdatei${where ? ` – ${where}` : ''}: ${i.message}`, 400);
  }
  return r.data as PackageFile;
}

const DIR = process.env.KRAKEN_PACKAGES ?? path.join(__dirname, '..', '..', 'packages');

export function readPackages(): PackageFile[] {
  if (!fs.existsSync(DIR)) return [];
  return fs
    .readdirSync(DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')) as PackageFile)
    .sort((a, b) => a.name.localeCompare(b.name, 'de'));
}

/** Übersicht für die Einstellungen: Pakete mit Inhalt und ob sie installiert sind */
export async function listPackages() {
  const installed = new Map((await db.select().from(installedPackages)).map((p) => [p.code, p]));
  return readPackages().map((p) => ({
    code: p.code,
    name: p.name,
    description: p.description,
    version: p.version,
    requires: p.requires ?? [],
    installed: installed.has(p.code),
    installedAt: installed.get(p.code)?.installedAt ?? null,
    contents: {
      businessAreas: p.businessAreas?.length ?? 0,
      projectTemplates: p.projectTemplates?.length ?? 0,
      formTemplates: p.formTemplates?.length ?? 0,
      customFields: p.customFields?.length ?? 0,
      deviceKinds: p.deviceKinds?.length ?? 0,
      taxNotes: p.taxNotes?.length ?? 0,
      terms: p.terms?.length ?? 0,
      ticketCategories: p.ticketCategories?.length ?? 0,
    },
  }));
}

export interface InstallResult {
  installed: string[];
  created: Record<string, number>;
  /** bei einer neueren Paketversion auf den Stand des Pakets gebracht */
  updated: Record<string, number>;
}

/** Paket (und was es voraussetzt) installieren – in einer Transaktion */
export async function installPackage(code: string, userId: number | null): Promise<InstallResult> {
  const all = new Map(readPackages().map((p) => [p.code, p]));
  const order: PackageFile[] = [];
  const visit = (c: string, trail: string[]) => {
    const p = all.get(c);
    if (!p) throw new UserError(`Vorlagenpaket „${c}“ gibt es nicht`, 404);
    if (trail.includes(c)) throw new UserError(`Pakete setzen sich gegenseitig voraus: ${[...trail, c].join(' → ')}`, 400);
    for (const r of p.requires ?? []) visit(r, [...trail, c]);
    if (!order.includes(p)) order.push(p);
  };
  visit(code, []);
  return installAll(order, userId);
}

async function installAll(order: PackageFile[], userId: number | null): Promise<InstallResult> {
  const created: Record<string, number> = {};
  const count = (k: string, n = 1) => (created[k] = (created[k] ?? 0) + n);
  const updated: Record<string, number> = {};
  const upd = (k: string) => (updated[k] = (updated[k] ?? 0) + 1);
  await db.transaction(async (tx) => {
    for (const p of order) {
      // neuere Version als installiert: Paketinhalte auf den neuen Stand bringen, nicht nur Fehlendes anlegen
      const [had] = await tx.select({ version: installedPackages.version }).from(installedPackages).where(eq(installedPackages.code, p.code));
      const upgrade = !!had && Number(had.version) < Number(p.version);
      await applyPackage(tx, p, userId, count, upgrade ? upd : null);
      await tx
        .insert(installedPackages)
        .values({ code: p.code, name: p.name, version: p.version, installedBy: userId })
        .onConflictDoUpdate({ target: installedPackages.code, set: { name: p.name, version: p.version } });
    }
    await loadCustomFields(tx);
    await loadTerms(tx);
  });
  return { installed: order.map((p) => p.code), created, updated };
}

/** Hochgeladenes Paket (z. B. aus „Eigene Einrichtung exportieren“ eines anderen Kraken) installieren */
export async function installUploaded(raw: unknown, userId: number | null): Promise<InstallResult> {
  const p = parsePackage(raw);
  const known = new Map(readPackages().map((x) => [x.code, x]));
  for (const r of p.requires ?? []) if (!known.has(r) && !(await isInstalled(r))) throw new UserError(`Das Paket setzt „${r}“ voraus – bitte zuerst installieren`, 400);
  return installAll([p], userId);
}

/** Eigene Einrichtung als Paket: eigene Felder, Bezeichnungen, Geschäftsbereiche, Vorlagen, Formulare, Kategorien */
export async function exportPackage(meta: { code: string; name: string; description?: string }): Promise<PackageFile> {
  const areas = await db.select().from(businessAreas).where(eq(businessAreas.active, true)).orderBy(asc(businessAreas.sequence), asc(businessAreas.id));
  const areaName = new Map(areas.map((a) => [a.id, a.name]));
  const forms = await db.select().from(formTemplates).where(eq(formTemplates.active, true)).orderBy(asc(formTemplates.sequence), asc(formTemplates.id));
  const formCode = new Map(forms.map((f) => [f.id, f.code]));
  const tpls = await db.select().from(projectTemplates).where(eq(projectTemplates.active, true)).orderBy(asc(projectTemplates.sequence), asc(projectTemplates.id));
  const steps = await db.select().from(projectTemplateSteps).orderBy(asc(projectTemplateSteps.sequence), asc(projectTemplateSteps.id));
  const stepName = new Map(steps.map((x) => [x.id, x.name]));
  const fields = await db.select().from(customFields).where(eq(customFields.active, true)).orderBy(asc(customFields.model), asc(customFields.sequence), asc(customFields.id));
  // leere Angaben weglassen, damit die Datei lesbar bleibt (Typ passt zu den optionalen Feldern der Paketdatei)
  const clean = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined && v !== false && v !== '')) as never;
  return {
    code: meta.code,
    name: meta.name,
    version: 1,
    description: meta.description ?? `Einrichtung exportiert am ${new Date().toLocaleDateString('de-DE')}`,
    customFields: fields.map((f) =>
      clean({ model: f.model, code: f.code, label: f.label, type: f.type, optionsText: f.optionsText, relation: f.relation, digits: f.digits, required: f.required, inList: f.inList, searchable: f.searchable, section: f.section, sequence: f.sequence, help: f.help, reference: f.reference, importKey: f.importKey }),
    ),
    terms: (await db.select().from(terms).orderBy(asc(terms.model), asc(terms.field))).map((t) => clean({ model: t.model, field: t.field, label: t.label, labelPlural: t.labelPlural })),
    deviceKinds: (await db.select().from(deviceKinds).where(eq(deviceKinds.active, true))).map((k) => clean({ name: k.name, sumPower: k.sumPower, sequence: k.sequence })),
    taxNotes: (await db.select().from(taxNotes).where(eq(taxNotes.active, true))).map((n) => ({ name: n.name, rate: n.rate, invoiceNote: n.invoiceNote })),
    businessAreas: areas.map((a) => clean({ code: a.code, name: a.name, sequence: a.sequence, description: a.description })),
    formTemplates: forms.map((f) => clean({ code: f.code, name: f.name, appliesTo: f.appliesTo, sequence: f.sequence, description: f.description, schema: f.schema })),
    projectTemplates: tpls.map((t) =>
      clean({
        name: t.name,
        businessArea: t.businessAreaId ? areaName.get(t.businessAreaId) : undefined,
        sequence: t.sequence,
        description: t.description,
        steps: steps
          .filter((x) => x.templateId === t.id)
          .map((x) =>
            clean({ sequence: x.sequence, name: x.name, description: x.description, kind: x.kind, dueFrom: x.dueFrom, dueDays: x.dueDays, after: x.afterStepId ? stepName.get(x.afterStepId) : undefined, form: x.formTemplateId ? formCode.get(x.formTemplateId) : undefined }),
          ),
      }),
    ),
    ticketCategories: (await db.select().from(ticketCategories).where(eq(ticketCategories.active, true))).map((c) => clean({ name: c.name, responseHours: c.responseHours, resolveHours: c.resolveHours, sequence: c.sequence })),
  };
}

async function applyPackage(tx: Tx, p: PackageFile, userId: number | null, count: (k: string, n?: number) => void, upgrade: ((k: string) => void) | null) {
  const by = { createdBy: userId, updatedBy: userId };

  for (const f of p.customFields ?? []) {
    const m = getModel(f.model);
    if (!m || !supportsCustomFields(m)) throw new UserError(`${p.name}: Bereich „${f.model}“ hat keine eigenen Felder`, 400);
    const target = f.relation ? getModel(f.relation) : undefined;
    if (f.relation && !target) throw new UserError(`${p.name}: Ziel „${f.relation}“ unbekannt`, 400);
    const res = await tx
      .insert(customFields)
      .values({
        model: f.model,
        tableName: tableOf(m),
        code: f.code,
        label: f.label,
        type: f.type,
        optionsText: f.optionsText ?? null,
        relation: f.relation ?? null,
        relationTable: target ? tableOf(target) : null,
        digits: f.digits ?? null,
        required: !!f.required,
        inList: !!f.inList,
        searchable: !!f.searchable,
        section: f.section ?? null,
        sequence: f.sequence ?? 10,
        help: f.help ?? null,
        reference: !!f.reference,
        importKey: f.importKey ?? null,
        ...by,
      })
      .onConflictDoNothing({ target: [customFields.model, customFields.code] })
      .returning({ id: customFields.id });
    if (res.length) count('customFields');
    else if (upgrade) {
      // Art und Ziel bleiben (die Spalte existiert schon); Beschriftung, Auswahl und Anordnung aus dem Paket
      await tx
        .update(customFields)
        .set({ label: f.label, optionsText: f.optionsText ?? null, required: !!f.required, inList: !!f.inList, searchable: !!f.searchable, section: f.section ?? null, sequence: f.sequence ?? 10, help: f.help ?? null, updatedBy: userId, updatedAt: new Date() })
        .where(and(eq(customFields.model, f.model), eq(customFields.code, f.code)));
      upgrade('customFields');
    }
  }

  for (const k of p.deviceKinds ?? []) {
    const [hit] = await tx.select({ id: deviceKinds.id }).from(deviceKinds).where(eq(deviceKinds.name, k.name));
    if (hit && upgrade) {
      await tx.update(deviceKinds).set({ sumPower: !!k.sumPower, sequence: k.sequence ?? 10, updatedBy: userId, updatedAt: new Date() }).where(eq(deviceKinds.id, hit.id));
      upgrade('deviceKinds');
    }
    if (hit) continue;
    await tx.insert(deviceKinds).values({ name: k.name, sumPower: !!k.sumPower, sequence: k.sequence ?? 10, ...by });
    count('deviceKinds');
  }

  for (const n of p.taxNotes ?? []) {
    const [hit] = await tx.select({ id: taxNotes.id }).from(taxNotes).where(eq(taxNotes.name, n.name));
    if (hit && upgrade) {
      await tx.update(taxNotes).set({ rate: n.rate, invoiceNote: n.invoiceNote, updatedBy: userId, updatedAt: new Date() }).where(eq(taxNotes.id, hit.id));
      upgrade('taxNotes');
    }
    if (hit) continue;
    await tx.insert(taxNotes).values({ name: n.name, rate: n.rate, invoiceNote: n.invoiceNote, ...by });
    count('taxNotes');
  }

  for (const a of p.businessAreas ?? []) {
    const [hit] = await tx.select({ id: businessAreas.id }).from(businessAreas).where(eq(businessAreas.name, a.name));
    if (hit && upgrade) {
      await tx.update(businessAreas).set({ description: a.description ?? null, sequence: a.sequence ?? 10, updatedBy: userId, updatedAt: new Date() }).where(eq(businessAreas.id, hit.id));
      upgrade('businessAreas');
    }
    if (hit) continue;
    await tx.insert(businessAreas).values({ name: a.name, code: a.code ?? null, sequence: a.sequence ?? 10, description: a.description ?? null, ...by });
    count('businessAreas');
  }

  for (const t of p.formTemplates ?? []) {
    const schema = formSchemaDef.parse(t.schema);
    const res = await tx
      .insert(formTemplates)
      .values({ code: t.code, name: t.name, appliesTo: t.appliesTo, sequence: t.sequence ?? 10, description: t.description ?? null, schema, ...by })
      .onConflictDoNothing({ target: formTemplates.code })
      .returning({ id: formTemplates.id });
    if (res.length) count('formTemplates');
    else if (upgrade) {
      // neue Fassung der Vorlage (die Datenbank legt dafür eine Version an; ausgefüllte Formulare behalten ihre)
      await tx
        .update(formTemplates)
        .set({ name: t.name, appliesTo: t.appliesTo, sequence: t.sequence ?? 10, description: t.description ?? null, schema, updatedBy: userId, updatedAt: new Date() })
        .where(eq(formTemplates.code, t.code));
      upgrade('formTemplates');
    }
  }

  for (const t of p.terms ?? []) {
    const m = getModel(t.model);
    if (!m) throw new UserError(`${p.name}: Bereich „${t.model}“ unbekannt`, 400);
    if (t.field && !m.fields[t.field]) throw new UserError(`${p.name}: Feld „${t.field}“ gibt es in ${m.labelPlural} nicht`, 400);
    const res = await tx
      .insert(terms)
      .values({ model: t.model, field: t.field || null, label: t.label, labelPlural: t.labelPlural || null, ...by })
      .onConflictDoNothing({ target: [terms.model, terms.field] })
      .returning({ id: terms.id });
    if (res.length) count('terms');
    else if (upgrade) {
      await tx
        .update(terms)
        .set({ label: t.label, labelPlural: t.labelPlural || null, updatedBy: userId, updatedAt: new Date() })
        .where(and(eq(terms.model, t.model), t.field ? eq(terms.field, t.field) : sql`${terms.field} IS NULL`));
      upgrade('terms');
    }
  }

  for (const c of p.ticketCategories ?? []) {
    const [hit] = await tx.select({ id: ticketCategories.id }).from(ticketCategories).where(eq(ticketCategories.name, c.name));
    if (hit && upgrade) {
      await tx.update(ticketCategories).set({ responseHours: c.responseHours ?? null, resolveHours: c.resolveHours ?? null, sequence: c.sequence ?? 10, updatedBy: userId, updatedAt: new Date() }).where(eq(ticketCategories.id, hit.id));
      upgrade('ticketCategories');
    }
    if (hit) continue;
    await tx.insert(ticketCategories).values({ name: c.name, responseHours: c.responseHours ?? null, resolveHours: c.resolveHours ?? null, sequence: c.sequence ?? 10, ...by });
    count('ticketCategories');
  }

  for (const t of p.projectTemplates ?? []) {
    const [hit] = await tx.select({ id: projectTemplates.id }).from(projectTemplates).where(eq(projectTemplates.name, t.name));
    if (hit && !upgrade) continue;
    const [area] = t.businessArea ? await tx.select({ id: businessAreas.id }).from(businessAreas).where(eq(businessAreas.name, t.businessArea)) : [];
    const [tpl] = hit
      ? [hit]
      : await tx
          .insert(projectTemplates)
          .values({ name: t.name, businessAreaId: area?.id ?? null, sequence: t.sequence ?? 10, description: t.description ?? null, ...by })
          .returning({ id: projectTemplates.id });
    const stepIds = new Map<string, number>();
    if (hit) {
      // neuere Version: Beschreibung nachziehen, fehlende Schritte ergänzen (vorhandene bleiben – Projekte verweisen darauf)
      await tx.update(projectTemplates).set({ description: t.description ?? null, sequence: t.sequence ?? 10, updatedBy: userId, updatedAt: new Date() }).where(eq(projectTemplates.id, hit.id));
      for (const x of await tx.select({ id: projectTemplateSteps.id, name: projectTemplateSteps.name }).from(projectTemplateSteps).where(eq(projectTemplateSteps.templateId, hit.id)))
        stepIds.set(x.name, x.id);
    }
    for (const s of t.steps) {
      if (stepIds.has(s.name)) continue;
      const after = s.after ? stepIds.get(s.after) : undefined;
      if (s.after && !after) throw new UserError(`${p.name}: Schritt „${s.name}“ folgt „${s.after}“, der vorher fehlt`, 400);
      const [form] = s.form ? await tx.select({ id: formTemplates.id }).from(formTemplates).where(eq(formTemplates.code, s.form)) : [];
      const [row] = await tx
        .insert(projectTemplateSteps)
        .values({
          templateId: tpl.id,
          sequence: s.sequence ?? 10,
          name: s.name,
          description: s.description ?? null,
          kind: s.kind,
          dueFrom: s.dueFrom,
          dueDays: s.dueDays ?? null,
          afterStepId: after ?? null,
          formTemplateId: form?.id ?? null,
          ...by,
        })
        .returning({ id: projectTemplateSteps.id });
      stepIds.set(s.name, row.id);
    }
    if (hit) upgrade!('projectTemplates');
    else count('projectTemplates');
  }
}

export async function isInstalled(code: string) {
  const [p] = await db.select().from(installedPackages).where(and(eq(installedPackages.code, code)));
  return !!p;
}
