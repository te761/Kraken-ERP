/**
 * Vorlagenpakete: Inhalte für eine Branche oder Arbeitsweise (Geschäftsbereiche, Projektvorlagen mit Schritten,
 * Formularvorlagen, eigene Felder, Geräte-Arten, Steuerhinweise) als JSON-Datei in apps/api/packages.
 * Kraken selbst bleibt branchenneutral; installiert wird nur, was ein Betrieb braucht.
 * Installieren ist wiederholbar: Vorhandenes (gleiches Kürzel bzw. gleicher Name) bleibt unverändert.
 */
import { and, eq } from 'drizzle-orm';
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
} from '../db/schema';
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
    },
  }));
}

export interface InstallResult {
  installed: string[];
  created: Record<string, number>;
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
  const created: Record<string, number> = {};
  const count = (k: string, n = 1) => (created[k] = (created[k] ?? 0) + n);
  await db.transaction(async (tx) => {
    for (const p of order) {
      await applyPackage(tx, p, userId, count);
      await tx
        .insert(installedPackages)
        .values({ code: p.code, name: p.name, version: p.version, installedBy: userId })
        .onConflictDoUpdate({ target: installedPackages.code, set: { name: p.name, version: p.version } });
    }
    await loadCustomFields(tx);
  });
  return { installed: order.map((p) => p.code), created };
}

async function applyPackage(tx: Tx, p: PackageFile, userId: number | null, count: (k: string, n?: number) => void) {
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
  }

  for (const k of p.deviceKinds ?? []) {
    const [hit] = await tx.select({ id: deviceKinds.id }).from(deviceKinds).where(eq(deviceKinds.name, k.name));
    if (hit) continue;
    await tx.insert(deviceKinds).values({ name: k.name, sumPower: !!k.sumPower, sequence: k.sequence ?? 10, ...by });
    count('deviceKinds');
  }

  for (const n of p.taxNotes ?? []) {
    const [hit] = await tx.select({ id: taxNotes.id }).from(taxNotes).where(eq(taxNotes.name, n.name));
    if (hit) continue;
    await tx.insert(taxNotes).values({ name: n.name, rate: n.rate, invoiceNote: n.invoiceNote, ...by });
    count('taxNotes');
  }

  for (const a of p.businessAreas ?? []) {
    const [hit] = await tx.select({ id: businessAreas.id }).from(businessAreas).where(eq(businessAreas.name, a.name));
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
  }

  for (const t of p.projectTemplates ?? []) {
    const [hit] = await tx.select({ id: projectTemplates.id }).from(projectTemplates).where(eq(projectTemplates.name, t.name));
    if (hit) continue;
    const [area] = t.businessArea ? await tx.select({ id: businessAreas.id }).from(businessAreas).where(eq(businessAreas.name, t.businessArea)) : [];
    const [tpl] = await tx
      .insert(projectTemplates)
      .values({ name: t.name, businessAreaId: area?.id ?? null, sequence: t.sequence ?? 10, description: t.description ?? null, ...by })
      .returning({ id: projectTemplates.id });
    const stepIds = new Map<string, number>();
    for (const s of t.steps) {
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
    count('projectTemplates');
  }
}

export async function isInstalled(code: string) {
  const [p] = await db.select().from(installedPackages).where(and(eq(installedPackages.code, code)));
  return !!p;
}
