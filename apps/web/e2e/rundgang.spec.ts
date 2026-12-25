import { readFileSync } from 'node:fs';
import { api, expect, test } from './helpers';
import { as } from './rollen';

/* Funde aus einem Rundgang durch alle Seiten */

test('Farben: styles.css verwendet nur Variablen, die es gibt', () => {
  // eine unbekannte Variable fällt still aus: Rand oder Hervorhebung fehlt, oder eine helle Farbe steht im dunklen Design
  const css = readFileSync('src/styles.css', 'utf8');
  // die Startseite gibt ihre Zeilenzahl als style mit (Home.tsx)
  const known = new Set(['--rows', '--rows-phone', ...[...css.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1])]);
  const unknown = [...new Set([...css.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]))].filter((v) => !known.has(v));
  expect(unknown).toEqual([]);
});

test('Menüleiste: Nur der genaue Menüpunkt ist hervorgehoben', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 800 });
  for (const [path, label] of [
    ['/auftraege', 'Aufträge zuteilen'],
    ['/auftraege/meine', 'Meine Aufträge'],
    ['/leistung/uebersicht', 'Leistungsübersicht'],
  ]) {
    await page.goto(path);
    await expect(page.locator('.topbar-menu > a[aria-current=page]')).toHaveText([label]);
  }
});

test('Datenmodell ist nach kurzer Zeit da', async ({ page }) => {
  await page.goto('/datenmodell');
  await expect(page.locator('.dm-table').first()).toBeVisible({ timeout: 4000 });
});

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`Plantafel ${scheme === 'light' ? 'hell' : 'dunkel'}`, () => {
    test.use({ colorScheme: scheme });

    test('Konflikte sind rot umrandet, Antippen nennt den Grund', async ({ page }) => {
      // zwei Einsätze derselben Person zur selben Zeit, unabhängig vom Wochentag des Laufs
      const e = (await api(page, 'GET', '/models/employee?limit=1')).data.items[0];
      await page.route('**/api/models/assignment?*', async (route) => {
        const r = await route.fetch();
        // Beginn der Woche (Montag 0 Uhr hier ist in UTC noch Sonntag) plus ein Tag
        const from = new URL(route.request().url()).searchParams.get('f.end__gt')!;
        const day = new Date(Date.parse(from) + 36 * 3600 * 1000).toISOString().slice(0, 10);
        const row = (id: number, projectId: number) => ({ id, employeeId: e.id, projectId, label: `E${id}`, start: `${day}T07:00:00Z`, end: `${day}T14:00:00Z`, _display: { employeeId: e.name ?? 'Person' } });
        await route.fulfill({ response: r, json: { items: [row(900001, 1), row(900002, 2)], total: 2 } });
      });
      await page.goto('/m/assignment');
      const bar = page.locator('.plan .vis-item.conflict').first();
      await expect(bar).toBeVisible();
      const colors = await bar.evaluate((el) => {
        const probe = document.body.appendChild(document.createElement('i'));
        probe.style.color = 'var(--danger)';
        return [getComputedStyle(el).borderTopColor, getComputedStyle(probe).color];
      });
      expect(colors[0]).toBe(colors[1]);
      await expect(page.locator('.plan-why')).toHaveCount(0);
      await bar.click();
      await expect(page.locator('.plan-why')).toContainText('doppelt eingeplant');
    });
  });
}

test.describe('Handy', () => {
  test.use({ ...as('personal'), viewport: { width: 360, height: 740 } });

  test('Lange Seitentitel schieben die Seite nicht seitlich hinaus', async ({ page }) => {
    await page.goto('/m/tax_exemption');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Freistellungsbescheinigungen');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  });
});
