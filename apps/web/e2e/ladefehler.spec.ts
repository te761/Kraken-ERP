import { expect, test } from './helpers';

// x-e2e: absichtlicher Fehler, zählt nicht als Störung (helpers.ts)
const broken = { status: 500, headers: { 'x-e2e': '1' }, json: { message: 'Interner Fehler' } };

test('Plantafel: Laden gescheitert sieht nicht aus wie „niemand eingeplant“, „Erneut laden“ holt alles nach', async ({ page }) => {
  await page.route('**/api/models/{employee,assignment}?*', (r) => r.fulfill(broken));
  await page.goto('/m/assignment?view=planning');
  const bar = page.getByRole('alert').filter({ hasText: 'Nicht alles wurde geladen' });
  await expect(bar).toBeVisible();
  await expect(page.getByText('Keine Mitarbeiter in dieser Auswahl')).toHaveCount(0);

  await page.unrouteAll();
  await bar.getByRole('button', { name: 'Erneut laden' }).click();
  await expect(bar).toHaveCount(0);
  await expect(page.locator('.plan .vis-label').first()).toBeVisible();
});

test('Hinweis verschwindet beim Wechsel auf eine andere Seite; „nicht gefunden“ ist keine Störung', async ({ page }) => {
  await page.route('**/api/models/measurement_sheet?*', (r) => r.fulfill(broken));
  await page.route('**/api/measurement-sheets/summary', (r) => r.fulfill(broken));
  await page.goto('/aufmassblaetter');
  await expect(page.getByText('Nicht alles wurde geladen')).toBeVisible();
  await expect(page.getByText('Nichts zu prüfen')).toHaveCount(0);
  await page.getByRole('link', { name: 'Hauptmenü' }).click();
  await expect(page.getByText('Nicht alles wurde geladen')).toHaveCount(0);

  await page.goto('/aufmassblaetter/999999');
  await expect(page.getByText('Aufmaßblatt nicht gefunden')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Aufmaßblätter', exact: true }).last()).toBeVisible();
  await expect(page.getByText('Nicht alles wurde geladen')).toHaveCount(0);
});
