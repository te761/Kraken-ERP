import type { Page } from '@playwright/test';
import { api, expect, field, save, test, unique } from './helpers';

/** Vorschau im Editor (PDF als Bild) ist fertig */
const preview = (page: Page) => expect(page.locator('.pl-preview[aria-busy=false] img').first()).toBeVisible({ timeout: 20_000 });
const optionValue = (page: Page, label: string, text: RegExp) => page.getByLabel(label, { exact: true }).locator('option').filter({ hasText: text }).first().getAttribute('value');

test('Eigener Bereich mit Feld, Datensatz und eigenem Dokument', async ({ page }) => {
  test.setTimeout(90_000);
  const code = unique().toLowerCase().replace(/[^a-z0-9]/g, '');
  await page.goto('/m/custom_area/new');
  await page.getByLabel('Name im Menü', { exact: true }).fill(`Berichte ${code}`);
  await page.getByLabel('Ein Datensatz heißt', { exact: true }).fill(`Bericht ${code}`);
  await page.getByLabel('Menü', { exact: true }).fill('Projekte');
  const area = await save(page, 'custom_area');
  expect(area.status, JSON.stringify(area.data)).toBe(201);
  const model: string = area.data.model;

  // Feld im Formular-Editor anlegen
  await page.getByRole('button', { name: 'Felder und Formular einrichten' }).click();
  await page.getByRole('button', { name: 'Eigenes Feld' }).first().click();
  await page.locator('.vl-new input').first().fill('Wetter');
  await page.getByRole('button', { name: 'Feld anlegen' }).click();
  await expect(page.locator('.vl-field-name', { hasText: 'Wetter' })).toBeVisible();

  // Datensatz anlegen
  await page.goto(`/m/${model}/new`);
  await field(page, 'name').fill('Fundament');
  await page.getByLabel('Wetter', { exact: true }).fill('sonnig');
  const rec = await save(page, model);
  expect(rec.status, JSON.stringify(rec.data)).toBe(201);

  // Dokument aus dem Vorschlag, mit Vorschau
  await page.goto('/m/print_document/new');
  await field(page, 'name').fill('Prüfbericht');
  await page.getByRole('combobox', { name: /Bereich/ }).selectOption(model);
  await preview(page);
  const doc = await save(page, 'print_document');
  expect(doc.status, JSON.stringify(doc.data)).toBe(201);

  // am Datensatz unter „Drucken“ auswählen
  await page.goto(`/m/${model}/${rec.data.id}`);
  await page.getByText('Drucken', { exact: true }).click();
  const [pdf] = await Promise.all([page.waitForResponse((r) => r.url().includes('/pdf?document=')), page.locator('.print-menu').getByText('Prüfbericht').click()]);
  expect(pdf.status()).toBe(200);
});

test('Automatisierung anlegen: ein Schritt „E-Mail“', async ({ page }) => {
  await page.goto('/m/automation/new');
  await field(page, 'name').fill(unique());
  await page.getByRole('combobox', { name: /Auslöser/ }).selectOption('created');
  await page.getByRole('combobox', { name: /Bereich/ }).selectOption('lead');
  await page.getByRole('button', { name: '+ E-Mail' }).click();
  const step = page.locator('.au-step').last();
  await step.getByPlaceholder(/name@firma/).fill('buero@example.com');
  await step.locator('.au-wide input').fill('Neuer Eintrag');
  await step.locator('textarea').fill('Bitte ansehen.');
  const r = await save(page, 'automation');
  expect(r.status, JSON.stringify(r.data)).toBe(201);
  await expect(page).toHaveURL(/\/m\/automation\/\d+/);
  await page.reload();
  await expect(page.locator('.au-step').last().locator('textarea')).toHaveValue('Bitte ansehen.');
});

test('Freigaberegel sperrt den Knopf, Anfrage geht hinaus', async ({ page }) => {
  const id = unique();
  const role = await api(page, 'POST', '/models/role', { name: `Leitung ${id}`, permissions: ['company.read'] });
  expect(role.status).toBe(201);
  const lead = await api(page, 'POST', '/models/lead', { customerType: 'business', companyName: `Großbau ${id}`, contactName: 'Kontakt', expectedRevenue: '987654' });
  expect(lead.status, JSON.stringify(lead.data)).toBe(201);

  await page.goto('/m/approval_rule/new');
  await field(page, 'name').fill(`Regel ${id}`);
  await page.getByLabel('Bereich', { exact: true }).selectOption(await optionValue(page, 'Bereich', /^Leads/));
  await page.getByLabel('Knopf', { exact: true }).selectOption({ label: 'Wiedervorlage' });
  await page.getByRole('button', { name: '+ Bedingung' }).click();
  await page.getByLabel('Feld', { exact: true }).selectOption({ label: 'Erwarteter Umsatz (netto)' });
  await page.getByLabel('Vergleich', { exact: true }).selectOption({ label: 'mindestens' });
  await page.locator('.au-value input').first().fill('900000');
  await page.getByLabel('Rolle', { exact: true }).fill(id);
  await page.locator('.combo-list [role=option]', { hasText: id }).click();
  const rule = await save(page, 'approval_rule');
  expect(rule.status, JSON.stringify(rule.data)).toBe(201);

  await page.goto(`/m/lead/${lead.data.id}`);
  await page.getByRole('button', { name: 'Freigabe anfragen' }).click();
  await page.getByLabel('Begründung (optional)').fill('Eilt');
  await page.getByRole('button', { name: 'Anfrage senden' }).click();
  await expect(page.getByRole('button', { name: 'Anfrage senden' })).toHaveCount(0);
  const { data } = await api(page, 'GET', `/models/approval_request?f.recordId=${lead.data.id}`);
  expect(data.items.length).toBe(1);
  await api(page, 'PATCH', `/models/approval_rule/${rule.data.id}`, { active: false });
});

test('Druckvorlage gestalten: Vorschau und Speichern', async ({ page }) => {
  await page.goto('/m/print_layout/new');
  await preview(page);
  await field(page, 'name').fill(unique());
  await page.getByPlaceholder(/Meisterbetrieb/).fill('Ihr Betrieb seit 1987');
  await page.getByRole('button', { name: 'Angebot', exact: true }).click();
  await page.getByLabel('Artikel-Nr. drucken').check();
  await preview(page);
  const r = await save(page, 'print_layout');
  expect(r.status, JSON.stringify(r.data)).toBe(201);
});

test('Formular anpassen: neue Bezeichnung steht im Formular', async ({ page }) => {
  const label = `Name ${unique()}`;
  await page.goto('/anpassen/vehicle_contract_type');
  await page.locator('.vl-field-name').first().click();
  await page.locator('.vl-inspector input').first().fill(label);
  const r = await save(page, 'view_setting');
  expect(r.status, JSON.stringify(r.data)).toBe(201);
  await page.goto('/m/vehicle_contract_type/new');
  await expect(page.getByLabel(label)).toBeVisible();
});
