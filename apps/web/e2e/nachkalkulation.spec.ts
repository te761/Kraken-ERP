import { api, expect, field, test, unique } from './helpers';

test('Tage ohne Stempelung: Liste führt vorbelegt zu Abwesenheit und Anwesenheit, danach ist der Tag weg', async ({ page }) => {
  const name = unique();
  const project = (await api(page, 'POST', '/models/project', { name: `Kalk ${name}`, state: 'active' })).data;
  const created = await api(page, 'POST', '/models/employee', { firstName: 'Kai', lastName: name, weeklyHours: '40', entryDate: '2020-01-01' });
  expect(created.status, JSON.stringify(created.data)).toBe(201);
  const emp = created.data;
  // ein Dienstag vor etwa zwei Monaten ohne bundesweiten Feiertag
  const d = new Date(Date.now() - 60 * 86_400_000);
  while (d.getUTCDay() !== 2 || /-(12-2[56]|01-01|05-01|10-03)$/.test(d.toISOString().slice(0, 10))) d.setUTCDate(d.getUTCDate() - 1);
  const day = d.toISOString().slice(0, 10);
  const shift = await api(page, 'POST', '/models/assignment', { employeeId: emp.id, projectId: project.id, start: `${day}T07:00:00Z`, end: `${day}T15:00:00Z` });
  expect(shift.status, JSON.stringify(shift.data)).toBe(201);

  await page.goto(`/projekte/nachkalkulation/${project.id}`);
  await expect(page.getByRole('heading', { name: 'Tage ohne Stempelung (1)' })).toBeVisible();
  await page.getByRole('link', { name: /^Abwesenheit eintragen: / }).click();
  await expect(field(page, 'dateFrom')).toHaveValue(day);
  await expect(field(page, 'dateTo')).toHaveValue(day);

  await page.goto(`/projekte/nachkalkulation/${project.id}`);
  await page.getByRole('link', { name: /^Zeit nachtragen: / }).click();
  await expect(field(page, 'checkIn')).toHaveValue(new RegExp(`^${day}T`));
  await field(page, 'note').fill('vergessen zu stempeln');
  await page.getByRole('button', { name: 'Speichern', exact: true }).first().click();
  await expect(page).toHaveURL(/\/m\/attendance\/\d+/);

  await page.goto(`/projekte/nachkalkulation/${project.id}`);
  await expect(page.getByRole('heading', { name: 'Lohn je Mitarbeiter' })).toBeVisible();
  await expect(page.getByText('Tage ohne Stempelung')).toHaveCount(0);
});
