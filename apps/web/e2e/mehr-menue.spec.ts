import type { Locator, Page } from '@playwright/test';
import { api, expect, test, unique } from './helpers';
import { as } from './rollen';

async function openContact(page: Page) {
  const r = await api(page, 'POST', '/models/partner', { name: unique() });
  expect(r.status, JSON.stringify(r.data)).toBe(201);
  await page.goto(`/m/partner/${r.data.id}`);
  return r.data.id as number;
}
const openMore = (page: Page) => page.locator('.record-more').getByRole('button', { name: 'Mehr' }).click();

test('Löschen steht unter „Mehr“ und fragt nach', async ({ page }) => {
  const id = await openContact(page);
  const del = page.getByRole('button', { name: 'Löschen', exact: true });
  await expect(page.locator('.record-more')).toBeVisible();
  await expect(del).toHaveCount(0);

  await openMore(page);
  page.once('dialog', (d) => d.dismiss());
  await del.click();
  await expect(del).toHaveCount(0); // Menü ist zu
  expect((await api(page, 'GET', `/models/partner/${id}`)).status).toBe(200);

  await openMore(page);
  page.once('dialog', (d) => d.accept());
  await del.click();
  await expect(page).toHaveURL(/\/m\/partner$/);
  expect((await api(page, 'GET', `/models/partner/${id}`)).status).toBe(404);
});

test('Archivieren unter „Mehr“, Wiederherstellen direkt sichtbar', async ({ page }) => {
  await openContact(page);
  const restore = page.getByRole('button', { name: 'Wiederherstellen', exact: true });
  await openMore(page);
  await page.getByRole('button', { name: 'Archivieren', exact: true }).click();
  await restore.click();
  await expect(restore).toHaveCount(0);
});

for (const width of [320, 390, 1280]) {
  test(`Menü „Mehr“ bleibt bei ${width} px im Bild`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await openContact(page);
    await openMore(page);
    const box = (await page.locator('.record-more .dropdown-panel').boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    await page.screenshot({ path: `e2e/results/mehr-${width}.png` });
  });
}

/** Nur über „Mehr“ erreichbar, im Bild, und erst nach der Rückfrage */
async function deleteViaMore(page: Page, box: Locator) {
  const del = box.getByRole('button', { name: 'Löschen', exact: true });
  const more = box.getByRole('button', { name: 'Mehr', exact: true });
  await expect(more).toBeVisible();
  await expect(del).toHaveCount(0);
  await more.click();
  const panel = (await box.locator('.dropdown-panel').boundingBox())!;
  expect(panel.x).toBeGreaterThanOrEqual(0);
  expect(panel.x + panel.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  page.once('dialog', (d) => d.dismiss());
  await del.click();
  await expect(more).toBeVisible();
  await more.click();
  page.once('dialog', (d) => d.accept());
  await del.click();
}

test('Liste: Archivieren und Löschen der Auswahl unter „Mehr“', async ({ page }) => {
  const name = unique();
  for (const n of [1, 2]) expect((await api(page, 'POST', '/models/partner', { name: `${name} ${n}` })).status).toBe(201);
  await page.goto(`/m/partner?q=${name}`);
  const rows = page.locator('tbody tr', { hasText: name });
  await expect(rows).toHaveCount(2);
  const bar = page.locator('.bulkbar');
  await rows.first().getByRole('checkbox').check();
  await expect(bar.getByRole('button', { name: 'Archivieren' })).toHaveCount(0);
  await bar.getByRole('button', { name: 'Mehr', exact: true }).click();
  await page.screenshot({ path: 'e2e/results/mehr-liste.png' });
  await bar.getByRole('button', { name: 'Archivieren' }).click();
  await expect(rows).toHaveCount(1);
  await rows.first().getByRole('checkbox').check();
  await deleteViaMore(page, bar);
  await expect(rows).toHaveCount(0);
});

test.describe('am Handy', () => {
  test.use(as('monteur'));
  const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });

  test('Spesen: Entwurf und Dienstreise über „Mehr“ löschen', async ({ page }) => {
    const trip = unique();
    const e = await api(page, 'POST', '/expenses/self', { kind: 'receipt', day: today(), category: 'material', merchant: 'Baumarkt', description: 'Dübel', receiptAmount: 4711.37, submit: false });
    expect(e.status, JSON.stringify(e.data)).toBe(201);
    const t = await api(page, 'POST', '/expenses/trips', { name: trip, startDay: today(), endDay: today(), timeFrom: '06:00', timeTo: '20:00' });
    expect(t.status, JSON.stringify(t.data)).toBe(201);
    await page.goto('/spesen');
    const entry = page.locator('.leave-item', { hasText: '4.711,37' }); // die Liste zeigt das Geschäft nicht
    await entry.getByRole('button', { name: 'Mehr', exact: true }).click();
    await page.screenshot({ path: 'e2e/results/mehr-spesen.png' });
    await page.keyboard.press('Escape');
    await deleteViaMore(page, entry);
    await expect(entry).toHaveCount(0);
    const head = page.locator('.exp-trip-head', { hasText: trip });
    await deleteViaMore(page, head);
    await expect(head).toHaveCount(0);
  });

  test('Tankung über „Mehr“ löschen', async ({ page }) => {
    const station = unique();
    const { data } = await api(page, 'GET', '/fleet/self');
    const r = await api(page, 'POST', '/fleet/self/fueling', { vehicleId: data.vehicles[0].id, day: today(), liters: 40, amount: 70, station });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    await page.goto('/fuhrpark');
    const item = page.locator('.fleet-list li', { hasText: station });
    await item.getByRole('button', { name: 'Mehr', exact: true }).click();
    await page.screenshot({ path: 'e2e/results/mehr-tankung.png' });
    await page.keyboard.press('Escape');
    await deleteViaMore(page, item);
    await expect(item).toHaveCount(0);
  });
});

test('Liste: Exportieren und Anpassen unter „Mehr“', async ({ page }) => {
  await page.goto('/m/partner');
  const more = page.locator('.list-more');
  await more.getByRole('button', { name: 'Mehr', exact: true }).click();
  await expect(more.getByRole('link', { name: 'Anpassen' })).toHaveAttribute('href', '/anpassen/partner#liste');
  const file = page.waitForEvent('download');
  await more.getByRole('button', { name: /Als Excel exportieren/ }).click();
  expect((await file).suggestedFilename()).toMatch(/^Kontakte_.*\.xlsx$/);
  await expect(more.locator('.dropdown-panel')).toHaveCount(0);
});

test.describe('Handy', () => {
  test.use(as('monteur'));

  test('Liste: Archiv, Spalten, Mehr und Neu stehen in einer Zeile', async ({ page }) => {
    await page.goto('/m/work_report');
    const items = page.locator('.toolbar > select, .toolbar > .menu, .toolbar > .list-more, .toolbar > .btn.primary');
    await expect(items).toHaveCount(4);
    const middle = await items.evaluateAll((all) => all.map((e) => e.getBoundingClientRect()).map((r) => r.top + r.height / 2));
    expect(Math.max(...middle) - Math.min(...middle)).toBeLessThan(4);
  });
});
