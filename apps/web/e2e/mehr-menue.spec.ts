import type { Page } from '@playwright/test';
import { api, expect, test, unique } from './helpers';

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
