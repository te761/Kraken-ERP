import { eq, sql } from 'drizzle-orm';
import { hashPassword } from '../auth/password';
import { config } from '../config';
import { db } from './client';
import { companies, formTemplates, roles, sequences, taskStages, uoms, userCompanies, userRoles, users } from './schema';
import { START_TEMPLATES } from '../forms/templates';

/**
 * Grunddaten anlegen. Idempotent: läuft bei jedem Start, legt aber nur an, was fehlt,
 * und überschreibt nie Änderungen aus der Oberfläche.
 */
export async function seed() {
  await db.transaction(async (tx) => {
    let [company] = await tx.select().from(companies).orderBy(companies.id).limit(1);
    if (!company) {
      [company] = await tx.insert(companies).values({ name: config.seed.companyName }).returning();
    }

    const roleDefs = [
      { name: 'Administrator', description: 'Vollzugriff auf alles', permissions: ['*'] },
      {
        name: 'Stammdatenpflege',
        description: 'Kontakte, Mitarbeiter und Produkte lesen und bearbeiten',
        permissions: ['partner', 'partner_bank', 'employee', 'department', 'product', 'product_category', 'uom']
          .flatMap((m) => [`${m}.read`, `${m}.create`, `${m}.write`])
          .concat(['company.read', 'user.read']),
      },
      {
        name: 'Disposition',
        description: 'Projekte, Aufgaben und Einsätze planen; Stammdaten lesen',
        permissions: ['project', 'task', 'assignment', 'vehicle', 'work_report', 'work_report_line', 'form_entry']
          .flatMap((m) => [`${m}.read`, `${m}.create`, `${m}.write`])
          .concat(['assignment.delete', 'form_template.read', 'task_stage.read', 'partner.read', 'employee.read', 'department.read', 'company.read']),
      },
      {
        name: 'Monteur',
        description: 'Eigene Einsätze sehen, Bautagesberichte mit Fotos und Unterschrift erfassen',
        permissions: ['work_report', 'work_report_line', 'form_entry']
          .flatMap((m) => [`${m}.read`, `${m}.create`, `${m}.write`])
          .concat(['form_template.read', 'task.read', 'project.read', 'assignment.read', 'employee.read', 'vehicle.read', 'product.read', 'uom.read', 'partner.read']),
      },
      {
        name: 'Faktura',
        description: 'Aufträge, Aufmaße prüfen und freigeben, Rechnungen erstellen, buchen und stornieren',
        permissions: ['sale_order', 'sale_order_line', 'measurement', 'measurement_line', 'invoice', 'invoice_line']
          .flatMap((m) => [`${m}.read`, `${m}.create`, `${m}.write`, `${m}.delete`])
          .concat(['partner.read', 'partner.write', 'project.read', 'task.read', 'work_report.read', 'work_report_line.read', 'product.read', 'uom.read', 'company.read', 'user.read']),
      },
      {
        name: 'Nur Lesen',
        description: 'Stammdaten ansehen',
        permissions: ['partner', 'partner_bank', 'employee', 'department', 'product', 'product_category', 'uom', 'company', 'project', 'task', 'task_stage', 'assignment', 'vehicle', 'form_entry', 'form_template'].map(
          (m) => `${m}.read`,
        ),
      },
    ];
    for (const r of roleDefs) await tx.insert(roles).values(r).onConflictDoNothing({ target: roles.name });

    const seqDefs = [
      { code: 'partner', name: 'Kontaktnummer', prefix: 'K', padding: 6, nextNumber: 1 },
      { code: 'debitor', name: 'Debitorennummer (DATEV)', prefix: '', padding: 0, nextNumber: 10000 },
      { code: 'creditor', name: 'Kreditorennummer (DATEV)', prefix: '', padding: 0, nextNumber: 70000 },
      { code: 'employee', name: 'Personalnummer', prefix: '', padding: 5, nextNumber: 1 },
      { code: 'task', name: 'Aufgabennummer', prefix: 'A-', padding: 5, nextNumber: 1 },
      { code: 'assignment', name: 'Einsatznummer', prefix: 'E-', padding: 5, nextNumber: 1 },
      { code: 'work_report', name: 'Bautagesbericht', prefix: 'BTB-', padding: 5, nextNumber: 1 },
      { code: 'sale_order', name: 'Auftrag', prefix: 'AU-', padding: 5, nextNumber: 1 },
      { code: 'form_entry', name: 'Außendienst-Formular', prefix: 'FB-', padding: 5, nextNumber: 1 },
      { code: 'measurement', name: 'Aufmaß', prefix: 'AM-', padding: 5, nextNumber: 1 },
      // Vorlage für die Jahreskreise RE-2026-00001 usw. (legt die Datenbank beim Buchen an)
      { code: 'invoice', name: 'Rechnung', prefix: 'RE-', padding: 5, nextNumber: 1 },
      { code: 'credit_note', name: 'Gutschrift', prefix: 'GS-', padding: 5, nextNumber: 1 },
    ];
    for (const s of seqDefs) await tx.insert(sequences).values(s).onConflictDoNothing({ target: sequences.code });

    const uomDefs = [
      ['Stück', 'Stk'],
      ['Stunde', 'h'],
      ['Tag', 'Tag'],
      ['Meter', 'm'],
      ['Quadratmeter', 'm²'],
      ['Kubikmeter', 'm³'],
      ['Kilogramm', 'kg'],
      ['Tonne', 't'],
      ['Liter', 'l'],
      ['Pauschal', 'psch'],
    ];
    for (const [name, symbol] of uomDefs) await tx.insert(uoms).values({ name, symbol }).onConflictDoNothing({ target: uoms.symbol });

    // Startvorlagen der Außendienst-Formulare: nur fehlende anlegen, nie Änderungen überschreiben
    for (const t of START_TEMPLATES) {
      await tx
        .insert(formTemplates)
        .values({ code: t.code, name: t.name, appliesTo: t.appliesTo, sequence: t.sequence, description: t.description, schema: t.schema })
        .onConflictDoNothing({ target: formTemplates.code });
    }

    // Aufgabenphasen nur beim allerersten Start anlegen – danach gehören sie der Firma
    const [{ stages }] = await tx.select({ stages: sql<number>`count(*)::int` }).from(taskStages);
    if (stages === 0) {
      await tx.insert(taskStages).values([
        { name: 'Neu', sequence: 10 },
        { name: 'Vorbereitung', sequence: 20 },
        { name: 'Geplant', sequence: 30 },
        { name: 'In Ausführung', sequence: 40 },
        { name: 'Fertig gemeldet', sequence: 50 },
        { name: 'Abgeschlossen', sequence: 60, folded: true, closed: true },
        { name: 'Storniert', sequence: 70, folded: true, closed: true },
      ]);
    }

    const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(users);
    if (n === 0) {
      const [admin] = await tx
        .insert(users)
        .values({
          login: config.seed.adminLogin.toLowerCase(),
          name: 'Administrator',
          passwordHash: await hashPassword(config.seed.adminPassword),
          companyId: company.id,
        })
        .returning();
      const [adminRole] = await tx.select().from(roles).where(eq(roles.name, 'Administrator'));
      await tx.insert(userRoles).values({ userId: admin.id, roleId: adminRole.id });
      await tx.insert(userCompanies).values({ userId: admin.id, companyId: company.id });
      console.log(`Administrator angelegt: ${admin.login}`);
    }
  });
}
