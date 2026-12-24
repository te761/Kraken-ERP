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

test.describe('schmales Handy', () => {
  test.use({ ...as('kolonnenfuehrung'), viewport: { width: 320, height: 640 } });

  test('Menüleiste ragt nicht über den Rand', async ({ page }) => {
    await page.goto('/heute');
    await expect(page.getByRole('heading', { name: 'Mein Tag' })).toBeVisible();
    await expect(page.locator('.user-avatar')).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  });
});
