import { expect, test } from '@playwright/test';

test('Anmelden mit falschem und richtigem Passwort', async ({ page }) => {
  await page.goto('/');
  await page.locator('input[autocomplete=username]').fill('admin@example.com');
  await page.locator('input[type=password]').fill('falsch-falsch');
  await page.keyboard.press('Enter');
  await expect(page.locator('input[type=password]')).toBeVisible();
  await expect(page.getByRole('alert')).toBeVisible();

  await page.locator('input[type=password]').fill('e2e-admin-1');
  await page.keyboard.press('Enter');
  await expect(page.locator('input[type=password]')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: /Administrator/ })).toBeVisible();
  await page.context().storageState({ path: 'e2e/.auth/admin.json' });
});
