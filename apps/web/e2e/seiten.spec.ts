import { api, expect, test, unique } from './helpers';
import { as } from './rollen';

test('Unbekannte Adresse und unbekannter Bereich: Hinweis mit Weg zurück', async ({ page }) => {
  await page.goto('/gibts/nicht');
  await expect(page.getByRole('heading', { name: 'Seite nicht gefunden' })).toBeVisible();
  await page.goto('/m/gibtsnicht');
  await expect(page.getByRole('heading', { name: 'Bereich nicht gefunden' })).toBeVisible();
  await page.getByRole('link', { name: 'Zur Startseite' }).click();
  await expect(page).toHaveURL('/');
});

test('Auffälliger Kilometerstand: Warnung statt Erfolgsmeldung', async ({ page }) => {
  const { data } = await api(page, 'POST', '/models/vehicle', { name: `Wagen ${unique()}`, type: 'van' });
  await page.route('**/api/fleet/self/odometer', (r) => r.fulfill({ json: { id: 1, warning: 'x', message: 'Gespeichert – aber auffällig: x' } }));
  await page.goto('/fuhrpark');
  await page.getByRole('button', { name: /^Kilometerstand/ }).click();
  const form = page.locator('main form');
  await form.getByLabel('Fahrzeug').selectOption(String(data.id));
  await form.getByLabel('Kilometerstand').fill('100');
  await form.locator('.btn.primary').click();
  await expect(page.locator('.banner.warn')).toContainText('auffällig');
});

test.describe('kleines Handy', () => {
  test.use({ viewport: { width: 320, height: 640 }, hasTouch: true });

  test('Seiten passen in die Breite', async ({ page }) => {
    for (const path of ['/qm/risiken', '/datenmodell', '/pruefungen', '/einstellungen/pakete', '/einstellungen/datenschutz', '/aufmassblaetter', '/scan', '/projekte/nachkalkulation', '/geschaeftsbereiche']) {
      await page.goto(path);
      await expect(page.locator('main h1')).toBeVisible();
      await page.waitForLoadState('networkidle');
      expect(await page.evaluate(() => document.documentElement.scrollWidth), path).toBeLessThanOrEqual(320);
    }
  });
});

test.describe('Monteur am Handy', () => {
  test.use(as('monteur'));

  test('Urlaubsantrag: Datumsfelder bleiben in der Karte', async ({ page }) => {
    await page.goto('/urlaub');
    await page.getByRole('button', { name: 'Urlaub beantragen' }).click();
    const space = await page.locator('.leave-dates').first().evaluate((e) => {
      const card = e.closest('.card')!.getBoundingClientRect().right;
      return Math.min(...[...e.querySelectorAll('input')].map((i) => card - i.getBoundingClientRect().right));
    });
    expect(space, 'Abstand zum Rand der Karte').toBeGreaterThan(8);
  });
});
