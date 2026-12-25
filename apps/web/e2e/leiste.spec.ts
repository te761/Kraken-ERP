import { expect, test } from './helpers';
import { as } from './rollen';

test('Offene Seite unter „Mehr“: „Mehr“ ist hervorgehoben', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/m/automation');
  const more = page.locator('.topbar-more');
  await expect(more).toHaveClass(/is-current/);
  await more.getByRole('button').click();
  await more.getByRole('link', { name: 'Automatisierungen', exact: true }).click();
  await expect(more).toHaveClass(/is-current/);

  // Seite steht selbst in der Leiste: dann nicht
  await page.locator('.topbar-menu > a').first().click();
  await expect(page.locator('.topbar-menu > a.active')).toHaveCount(1);
  await expect(more).not.toHaveClass(/is-current/);
});

test('Mittlere Breite: Menüpunkte haben Vorrang vor Suchfeld und Namen', async ({ page }) => {
  await page.goto('/m/automation');
  const shown = async (width: number) => {
    await page.setViewportSize({ width, height: 800 });
    // nichts liegt unter der Suche
    await expect
      .poll(async () => {
        const last = (await page.locator('.topbar-more').boundingBox())!;
        return last.x + last.width <= (await page.locator('.topbar-right').boundingBox())!.x;
      })
      .toBe(true);
    return page.locator('.topbar-menu > a').count();
  };
  for (const width of [1152, 1280, 1536]) await expect.poll(() => shown(width), { message: `${width} px` }).toBeGreaterThanOrEqual(5);

  // Name und Unternehmen stehen dafür im Benutzermenü
  const user = page.locator('.topbar-user');
  await expect(user.locator('.topbar-user-name')).toBeHidden();
  await user.getByRole('button').click();
  await expect(user.locator('.menu-note')).toContainText('Administrator');
  await expect(user.locator('.menu-note')).toContainText((await page.locator('.topbar-company-name').textContent())!);
});

test('Breites Fenster zeigt nie weniger Menüpunkte als ein schmaleres', async ({ page }) => {
  await page.goto('/m/automation');
  const entries = page.locator('.topbar-menu > a');
  const settled = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r)))));
  let before = 0;
  for (const width of [1280, 1440, 1599, 1600, 1700, 1920, 2560]) {
    await page.setViewportSize({ width, height: 800 });
    await settled();
    const n = await entries.count();
    expect(n, `${width} px`).toBeGreaterThanOrEqual(before);
    before = n;
  }
  // kleines Menü: Platz für Name und Unternehmen
  await page.setViewportSize({ width: 1600, height: 800 });
  await expect(page.locator('.topbar-user-name')).toBeHidden();
  await page.goto('/m/partner');
  await expect(page.locator('.topbar-user-name')).toBeVisible();
  await expect(page.locator('.topbar-company-name')).toBeVisible();
});

test.describe('schmales Handy', () => {
  test.use({ ...as('kolonnenfuehrung'), viewport: { width: 320, height: 640 } });

  test('Menüleiste ragt nicht über den Rand', async ({ page }) => {
    await page.goto('/heute');
    await expect(page.getByRole('heading', { name: 'Mein Tag' })).toBeVisible();
    await expect(page.locator('.user-avatar')).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  });
});
