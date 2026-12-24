import { expect, test } from './helpers';

test('Startseite: „Zu erledigen“ steht über den Apps, Überfälliges zuerst', async ({ page }) => {
  await page.goto('/');
  const todo = page.getByRole('region', { name: 'Zu erledigen' });
  const items = todo.getByRole('listitem');
  await expect(items.first()).toBeVisible();
  const above = (await todo.boundingBox())!;
  const apps = (await page.getByRole('list', { name: 'Apps' }).boundingBox())!;
  expect(above.y + above.height).toBeLessThanOrEqual(apps.y);

  const late = (await items.allInnerTexts()).map((t) => /überfällig|Frist überschritten/.test(t));
  expect(late).toContain(true);
  expect(late).toContain(false);
  expect(late).toEqual([...late].sort((a, b) => Number(b) - Number(a)));
  await expect(todo.locator('a.overdue')).toHaveCount(late.filter(Boolean).length);
});

test('Startseite am Handy: lange Liste ist gekürzt und lässt sich aufklappen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  const todo = page.getByRole('region', { name: 'Zu erledigen' });
  const shown = todo.locator('li:visible');
  await expect(shown).toHaveCount(4);
  await todo.getByRole('button', { name: /weitere anzeigen/ }).click();
  expect(await shown.count()).toBeGreaterThan(4);
  await todo.getByRole('button', { name: 'Weniger anzeigen' }).click();
  await expect(shown).toHaveCount(4);
});
