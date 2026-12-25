import type { Page } from '@playwright/test';
import { api, expect, models, test } from './helpers';
import { as, ROLES, type Role } from './rollen';

/*
 * Jede Rolle geht alles durch, was ihr angeboten wird: alle Menüpunkte und alle Formulare hinter „Neu“. Nichts davon darf der
 * Server ablehnen – ein Menüpunkt, eine Karte oder eine Auswahl, für die die Rechte fehlen, gehört nicht auf den Bildschirm.
 */

/** abgelehnte Anfragen der Seite sammeln */
function refused(page: Page) {
  const list = new Set<string>();
  page.on('response', (r) => {
    if (r.status() >= 400) list.add(`${new URL(page.url()).pathname}: ${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`);
  });
  return list;
}

/** ragt auf dem Handy etwas über den Bildschirm hinaus? (innerWidth wächst mit, deshalb die Breite des Geräts) */
const tooWide = (page: Page) =>
  page.evaluate(() => {
    const w = screen.width;
    if (document.documentElement.scrollWidth <= w) return '';
    const out = [...document.querySelectorAll('main *')].filter((e) => e.getBoundingClientRect().right > w + 1).pop();
    return `${location.pathname}: ${document.documentElement.scrollWidth} statt ${w} px (${out?.tagName}.${out?.className} „${out?.textContent?.slice(0, 40)}“)`;
  });

/**
 * Seite öffnen und warten, bis 350 ms lang nichts mehr lädt. Kürzer geht nicht: React zeigt nachgeladene Seiten bis zu 300 ms verzögert,
 * erst dann holen sie ihre Daten. Gezählt wird in der Seite selbst – von außen bleiben Anfragen der vorigen Seite manchmal ohne Ende stehen.
 */
async function visitor(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { loading: { open: number; last: number } };
    w.loading = { open: 0, last: 0 };
    const original = window.fetch;
    window.fetch = async (...args) => {
      w.loading.open++;
      try {
        return await original(...args);
      } finally {
        w.loading.open--;
        w.loading.last = performance.now();
      }
    };
  });
  return async (path: string) => {
    await page.goto(path);
    await page.waitForFunction(
      () => {
        const { open, last } = (window as unknown as { loading: { open: number; last: number } }).loading;
        const files = (performance.getEntriesByType('resource') as PerformanceResourceTiming[]).map((r) => r.responseEnd);
        return open === 0 && last > 0 && performance.now() - Math.max(last, ...files) > 350;
      },
      undefined,
      { polling: 50, timeout: 10_000 },
    );
  };
}

for (const role of Object.keys(ROLES) as Role[]) {
  test.describe(role, () => {
    test.use(as(role));

    test(`${role}: alle Menüpunkte`, async ({ page }) => {
      test.setTimeout(180_000);
      const problems = refused(page);
      const visit = await visitor(page);
      const wide: string[] = [];
      const seen = new Set(['/']);
      const queue = ['/'];
      while (queue.length) {
        await visit(queue.shift()!);
        if (ROLES[role].phone) wide.push(await tooWide(page));
        const links = await page.locator('header a, main a').evaluateAll((all) => all.map((a) => a.getAttribute('href') ?? ''));
        for (const l of links) {
          const path = l.replace(/[?#].*/, '');
          // einzelne Datensätze und Formulare nicht, nur die Seiten
          if (!path.startsWith('/') || /\/\d+|\/new$/.test(path) || seen.has(path)) continue;
          seen.add(path);
          queue.push(path);
        }
      }
      expect(seen.size).toBeGreaterThan(20);
      expect.soft([...problems], 'vom Server abgelehnt').toEqual([]);
      expect.soft(wide.filter(Boolean), 'breiter als das Handy').toEqual([]);
    });

    test(`${role}: alle Formulare hinter „Neu“`, async ({ page }) => {
      test.setTimeout(180_000);
      const all = await models(page);
      const names = new Set(all.map((m) => m.name));
      const problems = refused(page);
      const visit = await visitor(page);
      const wide: string[] = [];
      for (const m of all.filter((x) => x.access.create)) {
        const closed = m.fields.filter((f) => f.required && !f.readonly && f.type === 'many2one' && !names.has(f.relation!));
        expect.soft(closed.map((f) => f.key), `${m.name}: Pflichtfelder ohne Leserecht auf die Auswahl`).toEqual([]);
        await visit(`/m/${m.name}/new`);
        await expect(page.locator('#record-form [data-field]').first()).toBeVisible();
        if (ROLES[role].phone) wide.push(await tooWide(page));
      }
      expect.soft([...problems], 'vom Server abgelehnt').toEqual([]);
      expect.soft(wide.filter(Boolean), 'breiter als das Handy').toEqual([]);
    });
  });
}

test.describe('Grenzen', () => {
  test.use(as('monteur'));

  test('Monteur: keine Faktura, kein Ändern fremder Stammdaten, auch nicht über die Adresse', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('link', { name: /Außendienst/ }).first()).toBeVisible();
    for (const app of ['Faktura', 'Vertrieb', 'Verträge']) await expect(page.locator('main').getByRole('link', { name: app, exact: true })).toHaveCount(0);

    for (const m of ['invoice', 'user', 'lead', 'payroll_export']) expect((await api(page, 'GET', `/models/${m}`)).status, m).toBe(403);
    await page.goto('/m/invoice');
    await expect(page.locator('tbody tr')).toHaveCount(0);

    // Kontakt: ansehen ja, ändern nein
    const { data } = await api(page, 'GET', '/models/partner?limit=1');
    await page.goto(`/m/partner/${data.items[0].id}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(data.items[0].name);
    for (const b of ['Speichern', 'Löschen', 'Archivieren', 'Anpassen']) await expect(page.getByText(b, { exact: true })).toHaveCount(0);
    // Löschen, Archivieren und Anpassen stehen unter „Mehr“ – ohne Rechte gibt es das Menü nicht
    await expect(page.locator('.record-more')).toHaveCount(0);
    expect((await api(page, 'PATCH', `/models/partner/${data.items[0].id}`, { name: 'x' })).status).toBe(403);
  });
});

test.describe('Board', () => {
  test.use(as('monteur'));

  test('Monteur sieht das Aufgaben-Board, auch ohne Leserecht auf die Phasen', async ({ page }) => {
    expect((await api(page, 'GET', '/models/task_stage')).status).toBe(403);
    const { data: columns } = await api<{ id: number; title: string; folded: boolean }[]>(page, 'GET', '/models/task/kanban-columns');
    const { data: tasks } = await api(page, 'GET', '/models/task?limit=1000');
    expect(tasks.items.length).toBeGreaterThan(0);
    const { data: me } = await api(page, 'GET', '/auth/me');
    const { data: own } = await api(page, 'GET', `/models/task?limit=1000&f.assigneeIds=${me.employeeId}`);
    expect(own.items.length).toBeGreaterThan(0);
    expect(own.items.length).toBeLessThan(tasks.items.length);
    const folded = new Set(columns.filter((c) => c.folded).map((c) => c.id));
    const visible = (items: { stageId: number }[]) => items.filter((t) => !folded.has(t.stageId)).length;

    // startet mit den eigenen, ohne leere Spalten
    await page.goto('/m/task');
    const mine = page.getByRole('button', { name: 'Meine', exact: true });
    await expect(mine).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.kb-card')).toHaveCount(visible(own.items));
    await expect(page.locator('.kb-col')).toHaveCount(new Set(own.items.map((t: { stageId: number }) => t.stageId)).size);
    expect(await tooWide(page)).toBe('');

    // alle; die Wahl bleibt nach dem Neuladen
    await page.getByRole('button', { name: 'Alle', exact: true }).click();
    await expect(page.locator('.kb-col')).toHaveCount(columns.length);
    await expect(page.locator('.kb-card')).toHaveCount(visible(tasks.items));
    await page.reload();
    await expect(page.locator('.kb-card')).toHaveCount(visible(tasks.items));
    await expect(mine).toHaveAttribute('aria-pressed', 'false');
  });
});

test.describe('Tage prüfen', () => {
  test.use(as('personal'));

  test('Vom Hinweis im Lohnexport zur Prüfung: automatisch beendeten Tag korrigieren und bestätigen', async ({ page }) => {
    // Demo: Daniel Wolff hat am letzten Arbeitstag vergessen, sich abzumelden
    const { data } = await api(page, 'GET', '/models/attendance_day?f.flags=auto&f.reviewed=false&sort=-day&limit=1');
    const { day, employeeId } = data.items[0];
    const month = day.slice(0, 7);

    await page.goto('/m/payroll_export');
    await page.getByRole('button', { name: /^Monat exportieren/ }).click();
    const dialog = page.getByRole('dialog');
    await dialog.locator('input[type=date]').fill(day);
    await expect(dialog.getByRole('status')).toContainText('noch nicht geprüft');
    await dialog.getByRole('link', { name: 'Tage prüfen' }).click();
    await expect(page).toHaveURL(new RegExp(`/zeiten/pruefen\\?monat=${month}$`));

    const card = page.locator('.review-day').filter({ hasText: 'Daniel Wolff' }).filter({ hasText: 'automatisch beendet' });
    await expect(card).toContainText('Ende angenommen');
    await card.getByRole('button', { name: 'Korrigieren' }).click();
    await expect(card.getByRole('button', { name: 'Speichern' })).toBeDisabled();
    await card.getByLabel('Gehen').fill(`${day}T16:05`);
    await card.getByLabel('Begründung').fill('nach Rücksprache');
    await card.getByRole('button', { name: 'Speichern' }).click();
    await expect(page.locator('.banner.ok')).toContainText('Korrigiert: Daniel Wolff');
    await expect(card).toHaveCount(0);

    // bleibt ein anderer Hinweis (z. B. früher Beginn), schließt „Bestätigen“ den Tag ab
    const rest = page.locator('.review-day').filter({ hasText: 'Daniel Wolff' }).filter({ hasText: '16:05' });
    if (await rest.count()) {
      await rest.getByRole('button', { name: 'Bestätigen' }).click();
      await expect(page.locator('.banner.ok')).toContainText('Geprüft: Daniel Wolff');
      await expect(rest).toHaveCount(0);
    }
    const after = (await api(page, 'GET', `/attendance/review?month=${month}`)).data.days;
    expect(after.filter((d: { employeeId: number; day: string }) => d.employeeId === employeeId && d.day === day)).toEqual([]);
    const stamp = (await api(page, 'GET', `/models/attendance?f.employeeId=${employeeId}&sort=-checkIn&limit=20`)).data.items.find((a: { note: string }) => a.note === 'nach Rücksprache');
    expect([stamp.autoClosed, new Date(stamp.checkOut).toISOString()]).toEqual([false, await page.evaluate((v) => new Date(v).toISOString(), `${day}T16:05`)]);
  });

  test('Fehlenden Tag nachtragen, langen Tag bestätigen', async ({ page }) => {
    const first = async (flag: string) => (await api(page, 'GET', `/models/attendance_day?f.flags=${flag}&f.reviewed=false&sort=-day&limit=1`)).data.items[0];
    const open = async (d: { id: number; day: string }) => {
      const { days } = (await api(page, 'GET', `/attendance/review?month=${d.day.slice(0, 7)}`)).data;
      const { name } = days.find((x: { id: number }) => x.id === d.id);
      await page.goto(`/zeiten/pruefen?monat=${d.day.slice(0, 7)}`);
      const [year, month, day] = d.day.split('-');
      return page.locator(`.review-day[aria-label^="${name}, "][aria-label$=" ${day}.${month}.${year}"]`);
    };
    const missing = await first('missing');
    const card = await open(missing);
    await card.getByRole('button', { name: 'Zeit nachtragen' }).click();
    await card.getByLabel('Gehen').fill(`${missing.day}T15:30`);
    await card.getByLabel('Begründung').fill('Ausweis vergessen');
    await card.getByRole('button', { name: 'Speichern' }).click();
    await expect(page.locator('.banner.ok')).toContainText('Korrigiert');
    expect((await api(page, 'GET', `/models/attendance_day/${missing.id}`)).data).toMatchObject({ workedMinutes: 510, flags: ['break_deducted'] });

    const long = await first('over10h');
    const other = await open(long);
    await other.getByRole('button', { name: 'Bestätigen' }).click();
    await expect(page.locator('.banner.ok')).toContainText('Geprüft');
    await expect(other).toHaveCount(0);
    expect((await api(page, 'GET', `/models/attendance_day/${long.id}`)).data.reviewed).toBe(true);
  });
});
