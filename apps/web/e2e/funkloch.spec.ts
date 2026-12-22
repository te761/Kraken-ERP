import type { Page, Route } from '@playwright/test';
import { api, expect, field, save, test, unique } from './helpers';
import { as } from './rollen';

/*
 * Schlechte Verbindung auf der Baustelle: ohne Netz, Antwort verloren (der Server hat gespeichert, das Handy erfährt es nicht) und
 * Server kurz weg. Nichts Eingegebenes darf verschwinden, nichts doppelt ankommen.
 */
test.use(as('monteur'));

const photo = (name: string) => ({
  name,
  mimeType: 'image/png',
  buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'),
});

/** nächste passende Anfrage: kommt beim Server an, die Antwort geht verloren */
async function loseAnswer(page: Page, url: string, method: string) {
  let done = false;
  const handler = async (route: Route) => {
    if (done || route.request().method() !== method) return route.fallback();
    done = true;
    await route.fetch();
    await route.abort('connectionreset');
  };
  await page.route(url, handler);
}

async function newReport(page: Page, text: string) {
  await page.goto('/m/work_report/new?default.date=2026-03-05');
  await expect(field(page, 'date')).toHaveValue('2026-03-05');
  const { data } = await api(page, 'GET', '/models/task?limit=1');
  const r = await api(page, 'POST', '/models/work_report', { taskId: data.items[0].id, date: '2026-03-05', activities: text });
  expect(r.status, JSON.stringify(r.data)).toBe(201);
  await page.goto(`/m/work_report/${r.data.id}`);
  await expect(field(page, 'activities')).toHaveValue(text);
  return r.data.id as number;
}

const names = async (page: Page, id: number) =>
  (await api(page, 'GET', `/models/work_report/${id}/attachments`)).data.filter((a: { purpose?: string }) => a.purpose !== 'signature').map((a: { name: string }) => a.name).sort();

/** Dialog „Unterschreiben“ ausfüllen, mit dem Finger unterschreiben */
async function fillSignature(page: Page) {
  await page.getByRole('button', { name: 'Unterschreiben', exact: true }).click();
  await field(page, 'signedBy').fill('Bauleitung');
  const box = (await page.locator('canvas.sig-canvas').boundingBox())!;
  await page.mouse.move(box.x + 30, box.y + 40);
  await page.mouse.down();
  await page.mouse.move(box.x + 160, box.y + 70, { steps: 6 });
  await page.mouse.up();
}

test('Neuer Bericht: Eingaben überstehen Funkloch und Neuladen', async ({ page, context }) => {
  const text = unique();
  await page.goto('/heute');
  const { data } = await api(page, 'GET', '/models/task?limit=1');
  await page.goto(`/m/work_report/new?default.date=2026-03-06&default.taskId=${data.items[0].id}`);
  await field(page, 'activities').fill(text);
  await context.setOffline(true);
  await page.getByRole('button', { name: 'Speichern', exact: true }).click();
  await expect(page.getByRole('alert').first()).toContainText('auf diesem Gerät');
  await context.setOffline(false);
  page.on('dialog', (d) => d.accept());
  await page.reload();
  await expect(field(page, 'activities')).toHaveValue(text);
  await expect(page.getByText(/wiederhergestellt/)).toBeVisible();
  const r = await save(page, 'work_report');
  expect(r.status, JSON.stringify(r.data)).toBe(201);
  // gespeichert → beim nächsten neuen Bericht ist nichts mehr davon da
  await expect(page).toHaveURL(/work_report\/\d+$/);
  await page.goto(`/m/work_report/new?default.date=2026-03-06&default.taskId=${data.items[0].id}`);
  await expect(field(page, 'activities')).toHaveValue('');
});

test('Neuer Bericht: Antwort verloren, noch einmal gespeichert → nur ein Bericht, mit dem letzten Stand', async ({ page }) => {
  const text = unique();
  await page.goto('/heute');
  const task = (await api(page, 'GET', '/models/task?limit=1')).data.items[0].id;
  const count = async () => (await api(page, 'GET', `/models/work_report?limit=1&f.taskId=${task}&f.date=2026-03-07`)).data.total;
  const before = await count();
  await page.goto(`/m/work_report/new?default.date=2026-03-07&default.taskId=${task}`);
  await field(page, 'activities').fill(text);
  await loseAnswer(page, '**/api/models/work_report', 'POST');
  const button = page.getByRole('button', { name: 'Speichern', exact: true });
  await button.click();
  await expect(page.getByRole('alert').first()).toBeVisible();
  await field(page, 'activities').fill(`${text} ergänzt`);
  await button.click();
  await expect(page).toHaveURL(/work_report\/\d+$/);
  await expect(field(page, 'activities')).toHaveValue(`${text} ergänzt`);
  await page.reload();
  await expect(field(page, 'activities')).toHaveValue(`${text} ergänzt`);
  expect(await count()).toBe(before + 1);
});

test('Änderung: Antwort verloren → kommt an, ohne „inzwischen geändert“', async ({ page }) => {
  const id = await newReport(page, unique());
  const text = unique();
  await field(page, 'activities').fill(text);
  await loseAnswer(page, `**/api/models/work_report/${id}`, 'PATCH');
  await page.getByRole('button', { name: 'Speichern', exact: true }).click();
  await expect(page.locator('.offline-bar')).toContainText('1 Änderung wartet');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.locator('.offline-bar')).toHaveCount(0);
  expect((await api(page, 'GET', `/models/work_report/${id}`)).data.activities).toBe(text);
});

test('Änderung wartet, Server startet gerade neu (503) → wird später übertragen, nicht verworfen', async ({ page, context }) => {
  const id = await newReport(page, unique());
  const text = unique();
  await context.setOffline(true);
  await field(page, 'activities').fill(text);
  await page.getByRole('button', { name: 'Speichern', exact: true }).click();
  await expect(page.locator('.offline-bar')).toContainText('1 Änderung wartet');
  const url = `**/api/models/work_report/${id}`;
  let refused = 0;
  await page.route(url, (route) => (route.request().method() === 'PATCH' ? (refused++, route.fulfill({ status: 503, headers: { 'x-e2e': 'absichtlich' }, body: 'neu gestartet' })) : route.fallback()));
  await context.setOffline(false);
  await expect.poll(() => refused).toBeGreaterThan(0);
  await expect(page.locator('.offline-bar')).not.toContainText('Nicht übernommen');
  await page.unroute(url);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.locator('.offline-bar')).toHaveCount(0);
  expect((await api(page, 'GET', `/models/work_report/${id}`)).data.activities).toBe(text);
});

test('Foto ohne Netz aufgenommen: übersteht Neuladen, kommt genau einmal an', async ({ page, context }) => {
  const id = await newReport(page, unique());
  const files = page.getByRole('region', { name: 'Fotos und Dateien' });
  await context.setOffline(true);
  await files.locator('input[type=file]').setInputFiles([photo('eins.png'), photo('zwei.png')]);
  await expect(files.getByText('wartet auf Netz')).toHaveCount(2);
  await loseAnswer(page, `**/api/models/work_report/${id}/attachments`, 'POST');
  await context.setOffline(false);
  await expect.poll(async () => (await api(page, 'GET', `/models/work_report/${id}/attachments`)).data.length).toBeGreaterThan(0);
  await page.reload();
  await expect(page.locator('.offline-bar')).toHaveCount(0);
  await expect(files.getByText('wartet auf Netz')).toHaveCount(0);
  await expect.poll(() => names(page, id)).toEqual(['eins.png', 'zwei.png']);
  await expect(files.locator('.file-tile')).toHaveCount(2);
});

test('Unterschrift: ohne Netz bleibt sie im Dialog, Antwort verloren → trotzdem nur einmal unterschrieben', async ({ page, context }) => {
  const id = await newReport(page, unique());
  await fillSignature(page);
  const ok = page.locator('dialog.dlg .btn.primary');
  await context.setOffline(true);
  await ok.click();
  await expect(page.locator('dialog.dlg').getByRole('alert')).toContainText('Keine Verbindung');
  await context.setOffline(false);
  await loseAnswer(page, '**/actions/sign', 'POST');
  await ok.click();
  await expect(page.locator('dialog.dlg').getByRole('alert')).toContainText('Keine Verbindung');
  await ok.click();
  await expect(page.getByRole('status').first()).toContainText('gesperrt');
  const files = (await api(page, 'GET', `/models/work_report/${id}/attachments`)).data;
  expect(files.filter((a: { purpose: string }) => a.purpose === 'signature')).toHaveLength(1);
});

test('Stempeln ohne Netz: es steht da, dass nicht gebucht wurde', async ({ page, context }) => {
  await page.goto('/heute');
  const card = page.getByRole('region', { name: 'Kommen und Gehen' });
  const state = await card.locator('.clock-state').innerText();
  await context.setOffline(true);
  await card.locator('.clock-toggle').click();
  await expect(card.getByRole('alert')).toContainText('Nicht gebucht');
  await expect(card.locator('.clock-state')).toHaveText(state);
});

test('Bericht geändert, Seite neu geladen → Eingaben sind noch da, Verwerfen stellt den alten Stand her', async ({ page }) => {
  const text = unique();
  await newReport(page, text);
  page.on('dialog', (d) => d.accept());
  await field(page, 'activities').fill(`${text} geändert`);
  await page.waitForTimeout(600); // abgelegt wird kurz nach dem letzten Tastendruck
  await page.reload();
  await expect(field(page, 'activities')).toHaveValue(`${text} geändert`);
  await page.getByRole('status').getByRole('button', { name: 'Verwerfen' }).click();
  await expect(field(page, 'activities')).toHaveValue(text);
  await page.reload();
  await expect(field(page, 'activities')).toHaveValue(text);
  await expect(page.getByText(/wiederhergestellt/)).toHaveCount(0);
});

test('Unterschreiben, während ein Foto noch wartet → erst das Foto, dann die Sperre', async ({ page, context }) => {
  const id = await newReport(page, unique());
  const upload = `**/api/models/work_report/${id}/attachments`;
  await context.setOffline(true);
  await page.locator('.files input[type=file]').setInputFiles(photo('vorher.png'));
  await expect(page.getByText('wartet auf Netz')).toHaveCount(1);
  // Netz wieder da, das Foto kommt aber noch nicht durch
  await page.route(upload, (route) => (route.request().method() === 'POST' ? route.abort() : route.fallback()));
  await context.setOffline(false);
  await fillSignature(page);
  const ok = page.locator('dialog.dlg .btn.primary');
  await ok.click();
  await expect(page.locator('dialog.dlg').getByRole('alert')).toContainText('wartet noch auf Übertragung');
  await page.unroute(upload);
  await ok.click();
  await expect(page.getByRole('status').filter({ hasText: 'gesperrt' })).toBeVisible();
  expect(await names(page, id)).toEqual(['vorher.png']);
});

test('Ein Balken Empfang: ohne Antwort geht es mit den zuletzt geladenen Daten weiter', async ({ page }) => {
  const text = unique();
  await newReport(page, text);
  // Anfragen gehen hinaus, es kommt aber nichts zurück
  await page.route('**/api/**', () => undefined);
  await page.reload();
  await expect(field(page, 'activities')).toHaveValue(text, { timeout: 20_000 });
  await expect(page.locator('.offline-bar')).toContainText('Schlechte Verbindung');
});
