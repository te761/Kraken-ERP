import { api, expect, field, test, unique } from './helpers';
import { as } from './rollen';

/* Platz sparen, ohne etwas zu verstecken: leere Spalten in Listen, zugeklappte Abschnitte am Handy */

test('Liste: Spalten ohne einen einzigen Wert sind ausgeblendet, mit Hinweis und Weg zurück', async ({ page }) => {
  // eigener Bereich dieses Tests: nach dem Namen suchen reicht nicht, die Regel gilt für die ganze Liste
  const head = (label: string) => page.locator('.records thead').getByRole('button', { name: label, exact: true });
  await page.route('**/api/models/project?*', async (route) => {
    const r = await route.fetch();
    const body = await r.json();
    for (const row of body.items) row.code = null;
    await route.fulfill({ response: r, json: body });
  });
  await page.goto('/m/project');
  const { data: meta } = await api(page, 'GET', '/meta');
  const label = meta.find((m: { name: string }) => m.name === 'project').fields.find((f: { key: string }) => f.key === 'code').label;

  await expect(page.locator('.empty-columns')).toContainText(label);
  await expect(head('Name')).toBeVisible();
  await expect(head(label)).toHaveCount(0);

  await page.locator('.empty-columns').getByRole('button', { name: 'Einblenden' }).click();
  await expect(head(label)).toBeVisible();
  await page.reload();
  await expect(head(label)).toBeVisible();

  await page.locator('summary', { hasText: 'Spalten' }).click();
  await page.getByLabel('Leere Spalten ausblenden').check();
  await expect(head(label)).toHaveCount(0);
});

test('Liste: Steht die Spalte auf einer anderen Seite vielleicht nicht leer, bleibt sie', async ({ page }) => {
  await page.route('**/api/models/project?*', async (route) => {
    const r = await route.fetch();
    const body = await r.json();
    for (const row of body.items) row.code = null;
    await route.fulfill({ response: r, json: { ...body, total: 500 } });
  });
  await page.goto('/m/project');
  await expect(page.locator('.pager')).toBeVisible();
  await expect(page.locator('.records thead').getByRole('button', { name: 'Kurzbezeichnung', exact: true })).toBeVisible();
});

test.describe('Handy', () => {
  test.use({ viewport: { width: 390, height: 800 } });

  test('Formular: leere Abschnitte sind zu, gefüllte offen; die eigene Wahl bleibt', async ({ page }) => {
    const { data } = await api(page, 'POST', '/models/partner', { name: unique(), city: 'Unna' });
    await page.goto(`/m/partner/${data.id}`);
    const fold = (name: string) => page.locator('.sheet-section').getByRole('button', { name });
    await expect(fold('Adresse')).toHaveAttribute('aria-expanded', 'true');
    await expect(fold('Kommunikation')).toHaveAttribute('aria-expanded', 'false');
    await expect(fold('Kommunikation')).toContainText('leer');
    await expect(field(page, 'email')).toBeHidden();

    await fold('Kommunikation').click();
    await field(page, 'email').fill('kein-at-zeichen');
    await fold('Adresse').click();
    await expect(field(page, 'city')).toBeHidden();
    await page.reload();
    await expect(fold('Adresse')).toHaveAttribute('aria-expanded', 'false');
    await expect(fold('Kommunikation')).toHaveAttribute('aria-expanded', 'true');

    await page.getByRole('button', { name: 'Alle zuklappen' }).click();
    await expect(page.locator('.sheet-section.is-closed .field').first()).toBeHidden();
    await expect(fold('Allgemein')).toHaveAttribute('aria-expanded', 'false');
    await page.getByRole('button', { name: 'Alle aufklappen' }).click();
    await expect(page.locator('.sheet-section.is-closed')).toHaveCount(0);
  });

  test('Formular: Ein Fehler öffnet den zugeklappten Abschnitt', async ({ page }) => {
    await page.goto('/m/partner/new');
    await expect(page.locator('.sheet-section.is-closed')).toHaveCount(0); // beim Anlegen ist alles offen
    await field(page, 'city').fill('Unna');
    await page.locator('.sheet-section').getByRole('button', { name: 'Allgemein' }).click();
    await expect(field(page, 'name')).toBeHidden();
    await page.getByRole('button', { name: 'Speichern', exact: true }).click();
    await expect(field(page, 'name')).toBeVisible();
  });
});

test.describe('Handy, nur lesen', () => {
  test.use(as('monteur'));

  test('Formular: leere Felder ohne Schreibrecht sind ausgeblendet und lassen sich zeigen', async ({ page }) => {
    await page.goto('/m/task/1');
    const main = page.locator('.sheet-section').filter({ has: page.locator('[data-field="name"]') });
    const parent = page.locator('[data-field="parentId"]');
    await expect(main.locator('[data-field="projectId"]')).toBeVisible();
    await expect(parent).toHaveCount(0);

    await main.getByRole('button', { name: /leere?s? Felde?r? anzeigen/ }).click();
    await expect(parent).toBeVisible();
    await main.getByRole('button', { name: /ausblenden/ }).click();
    await expect(parent).toHaveCount(0);
  });

  test('Formular: Was man ausfüllen darf, bleibt auch leer sichtbar', async ({ page }) => {
    const { data } = await api(page, 'GET', '/models/work_report?f.state=draft&limit=1');
    const id = data.items[0].id;
    const { data: meta } = await api(page, 'GET', '/meta');
    const fields = meta.find((m: { name: string }) => m.name === 'work_report').fields;
    const plain = fields.filter((f: any) => !f.readonly && !f.hidden && !f.showIf && !f.viewIf && !f.formHidden && ['char', 'text', 'decimal', 'int'].includes(f.type)).map((f: any) => f.key);
    expect(plain.length).toBeGreaterThan(1);
    // in der Demo sind alle ausgefüllt: für diesen Test leer liefern
    await page.route(`**/api/models/work_report/${id}`, async (route) => {
      const r = await route.fetch();
      await route.fulfill({ response: r, json: { ...(await r.json()), ...Object.fromEntries(plain.map((k: string) => [k, null])) } });
    });
    await page.goto(`/m/work_report/${id}`);
    for (const key of plain) await expect(page.locator(`[data-field="${key}"]`), key).toHaveCount(1);
  });
});

test('Rechner: Abschnitte sind immer offen', async ({ page }) => {
  await page.goto('/m/partner/1');
  await expect(page.locator('.sheet-section h2').first()).toBeVisible();
  await expect(page.locator('.sheet-section .fold')).toHaveCount(0);
});

test.describe('Handy, neu anlegen', () => {
  test.use(as('monteur'));

  test('Speichern ist beim Blättern immer erreichbar, Felder lösen keinen Zoom aus', async ({ page }) => {
    await page.goto('/m/vehicle_accident/new');
    const button = page.getByRole('button', { name: 'Speichern', exact: true });
    await expect(button).toHaveCount(1);
    for (const y of [0, 600, 99999]) {
      await page.evaluate((top) => window.scrollTo(0, top), y);
      await expect(button).toBeInViewport({ ratio: 1 });
    }
    // unter 16px vergrößert das iPhone die Seite beim Antippen
    const small = await page.locator('main input:not([type=checkbox]), main select, main textarea').evaluateAll((all) => all.filter((e) => parseFloat(getComputedStyle(e).fontSize) < 16).length);
    expect(small).toBe(0);
  });

  test('Was erst das System füllt, fehlt beim Anlegen; Ausfüllbares bleibt', async ({ page }) => {
    await page.goto('/m/material_request/new');
    await expect(page.locator('.sheet [data-field]').first()).toBeVisible();
    await expect(page.locator('.sheet .ro', { hasText: /^—$/ })).toHaveCount(0);
    const { data: meta } = await api(page, 'GET', '/meta');
    const fields = meta.find((m: { name: string }) => m.name === 'material_request').fields;
    const open = fields.filter((f: any) => !f.readonly && !f.hidden && !f.formHidden && !f.showIf && !f.viewIf && !f.restricted && f.type !== 'one2many');
    expect(open.length).toBeGreaterThan(3);
    for (const f of open) await expect(page.locator(`[data-field="${f.key}"]`), f.key).toHaveCount(1);
  });

  test('Nach einer Ablehnung steht das bemängelte Feld im Bild, die Meldung auch', async ({ page }) => {
    await page.goto('/m/vehicle_accident/new');
    await expect(page.locator('main textarea')).toBeVisible();
    await page.evaluate(() => window.scrollTo(0, 99999));
    await page.getByRole('button', { name: 'Speichern', exact: true }).click();
    await expect(page.locator('.field-error').first()).toBeInViewport();
    await expect(page.locator('.form-message.error')).toBeInViewport();
  });

  test('Bautagesbericht: Datum ist mit heute vorbelegt, ein mitgegebener Tag geht vor', async ({ page }) => {
    await page.goto('/m/work_report/new');
    const today = await page.evaluate(() => new Date().toLocaleDateString('sv-SE'));
    await expect(field(page, 'date')).toHaveValue(today);
    // so öffnet „Mein Tag“ den Bericht für einen anderen Tag
    await page.goto('/m/work_report/new?default.date=2026-03-02');
    await expect(field(page, 'date')).toHaveValue('2026-03-02');
  });

  test('Uhrzeiten haben die Uhrzeit-Auswahl', async ({ page }) => {
    await page.goto('/m/work_report/new');
    await expect(field(page, 'workStart')).toHaveAttribute('type', 'time');
  });
});
