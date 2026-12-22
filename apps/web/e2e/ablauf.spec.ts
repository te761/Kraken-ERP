import type { Browser, Page } from '@playwright/test';
import { api, expect, field, pick, save, test, unique } from './helpers';
import { as, type Role } from './rollen';

/* Abläufe über mehrere Personen, jede mit ihren eigenen Rechten: Büro am Rechner, Baustelle am Handy */

async function open(browser: Browser, role: Role, path: string): Promise<Page> {
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL, locale: 'de-DE', timezoneId: 'Europe/Berlin', ...as(role) });
  const page = await context.newPage();
  page.on('dialog', (d) => d.accept());
  await page.goto(path);
  return page;
}

/** 1×1-Bild wie von der Kamera */
const photo = (name: string) => ({
  name,
  mimeType: 'image/png',
  buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'),
});

/** ein Dienstag in etwa vier Monaten, der auf keinen festen Feiertag fällt */
function futureTuesday(): string {
  const d = new Date(Date.now() + 120 * 86_400_000);
  const iso = () => d.toLocaleDateString('sv-SE');
  while (d.getDay() !== 2 || /-(01-01|01-06|05-01|10-03|10-31|11-01|12-24|12-25|12-26|12-31)$/.test(iso())) d.setDate(d.getDate() + 1);
  return iso();
}

test('Einsatz planen → am Handy sehen → Bautagesbericht mit Foto und Unterschrift', async ({ browser }) => {
  test.setTimeout(90_000);
  const label = unique();

  // Disposition plant den Einsatz
  const office = await open(browser, 'disposition', '/m/assignment/new');
  await pick(office, 'employeeId', 'Mehmet');
  await pick(office, 'taskId', 'Ginsterweg 3');
  await field(office, 'start').fill('2026-03-04T07:00');
  await field(office, 'end').fill('2026-03-04T16:00');
  await field(office, 'label').fill(label);
  const plan = await save(office, 'assignment');
  expect(plan.status, JSON.stringify(plan.data)).toBe(201);

  // Monteur sieht ihn an diesem Tag und legt den Bericht an
  const phone = await open(browser, 'monteur', '/heute?d=2026-03-04');
  await expect(phone.getByRole('heading', { name: label })).toBeVisible();
  await phone.getByRole('button', { name: 'Bautagesbericht', exact: true }).first().click();
  await expect(phone).toHaveURL(/\/m\/work_report\/new/);
  await expect(field(phone, 'date')).toHaveValue('2026-03-04');
  await field(phone, 'activities').fill('Leitung verlegt');
  const report = await save(phone, 'work_report');
  expect(report.status, JSON.stringify(report.data)).toBe(201);
  await expect(phone).toHaveURL(/\/m\/work_report\/\d+$/);

  await phone.locator('input[type=file]').first().setInputFiles(photo('baustelle.png'));
  await expect(phone.getByText('baustelle.png').first()).toBeAttached();

  // mit dem Finger unterschreiben
  await phone.getByRole('button', { name: 'Unterschreiben', exact: true }).click();
  await field(phone, 'signedBy').fill('Bauleitung');
  const canvas = phone.locator('canvas.sig-canvas');
  await canvas.scrollIntoViewIfNeeded();
  const box = (await canvas.boundingBox())!;
  await phone.mouse.move(box.x + 30, box.y + 40);
  await phone.mouse.down();
  await phone.mouse.move(box.x + 120, box.y + 70, { steps: 6 });
  await phone.mouse.move(box.x + 200, box.y + 30, { steps: 6 });
  await phone.mouse.up();
  await phone.locator('dialog.dlg .btn.primary').click();
  await expect(phone.getByRole('status').first()).toContainText('gesperrt');
  await expect(phone.getByRole('button', { name: 'Unterschreiben', exact: true })).toHaveCount(0);

  // im Büro steht er als unterschrieben
  const seen = await api(office, 'GET', `/models/work_report/${report.data.id}`);
  expect(seen.data).toMatchObject({ state: 'signed', signedBy: 'Bauleitung' });
});

test('Kommen am Handy, versehentliches zweites Tippen wird gemeldet', async ({ page, browser }) => {
  // heutige Stempelungen aus den Demo-Daten entfernen, damit es zu jeder Uhrzeit gleich abläuft (page = Administration)
  const phone = await open(browser, 'monteur', '/heute');
  const me = (await api(phone, 'GET', '/attendance/self')).data.employeeId;
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  const { data } = await api(page, 'GET', `/models/attendance?f.employeeId=${me}&limit=5&sort=-checkIn`);
  for (const a of data.items) {
    const day = new Date(a.checkIn).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
    if (day === today) expect((await api(page, 'DELETE', `/models/attendance/${a.id}`)).status).toBeLessThan(300);
  }
  await phone.reload();

  const card = phone.getByRole('region', { name: 'Kommen und Gehen' });
  await expect(card.locator('.clock-state')).toHaveText('Nicht angemeldet');
  await card.getByRole('button', { name: 'Kommen', exact: true }).click();
  await expect(card.locator('.clock-state')).toContainText('Angemeldet seit');
  // Doppeltipp-Schutz: nicht gebucht, und das steht auch da
  await card.getByRole('button', { name: 'Gehen', exact: true }).click();
  await expect(card.getByRole('alert')).toContainText('Sie sind weiter angemeldet');
  await phone.reload();
  await expect(card.locator('.clock-state')).toContainText('Angemeldet seit');
});

test('Urlaub beantragen → genehmigen → Bescheid', async ({ browser }) => {
  const day = futureTuesday();
  const phone = await open(browser, 'monteur', '/urlaub');
  await phone.getByRole('button', { name: 'Urlaub beantragen' }).click();
  await phone.getByLabel('Von', { exact: true }).fill(day);
  await phone.getByRole('button', { name: 'Antrag senden' }).click();
  await expect(phone.getByRole('status')).toBeVisible();

  const [y, m, d] = day.split('-');
  const boss = await open(browser, 'kolonnenfuehrung', '/urlaub');
  const request = boss.getByRole('region', { name: 'Zu genehmigen' }).locator('li').filter({ hasText: `${d}.${m}.${y}` });
  await expect(request).toContainText('Mehmet');
  await request.getByRole('button', { name: 'Genehmigen' }).click();
  await expect(request).toHaveCount(0);

  await phone.reload();
  const mine = phone.getByRole('region', { name: 'Meine Abwesenheiten' }).locator('li').filter({ hasText: `${d}.${m}.${y}` });
  await expect(mine).toContainText(/genehmigt/i);
});

test('Beleg mit Foto einreichen → Vorgesetzte Person genehmigt', async ({ browser }) => {
  const shop = unique();
  const phone = await open(browser, 'monteur', '/spesen');
  await phone.getByRole('button', { name: /Beleg \/ Einkauf/ }).click();
  await phone.getByLabel(/Betrag laut Beleg/).fill('23,97');
  await phone.getByLabel(/Gekauft bei/).fill(shop);
  await phone.locator('.exp-photo input[type=file]').setInputFiles(photo('beleg.png'));
  await phone.locator('form').getByRole('button', { name: 'Einreichen', exact: true }).click();
  await expect(phone.getByRole('region', { name: 'Meine Spesen' }).locator('li').filter({ hasText: '23,97 €' })).toContainText('Zur Prüfung');

  const boss = await open(browser, 'kolonnenfuehrung', '/spesen');
  const item = boss.locator('li').filter({ hasText: shop });
  await item.getByRole('button', { name: 'Genehmigen' }).click();
  await expect(item).toHaveCount(0);
});

test('Bestellen → Wareneingang: Einkauf und Lager', async ({ browser }) => {
  test.setTimeout(60_000);
  const page = await open(browser, 'lager', '/m/purchase_order/new');
  await pick(page, 'partnerId');
  const order = await save(page, 'purchase_order');
  expect(order.status, JSON.stringify(order.data)).toBe(201);
  await expect(page).toHaveURL(/\/m\/purchase_order\/\d+$/);
  const url = page.url();
  await page.getByRole('link', { name: /hinzufügen/ }).first().click();
  await pick(page, 'productId');
  await field(page, 'quantity').fill('2');
  await field(page, 'unitPrice').fill('5');
  const line = await save(page, 'purchase_order_line');
  expect(line.status, JSON.stringify(line.data)).toBe(201);

  await page.goto(url);
  await page.getByRole('button', { name: 'Bestellen', exact: true }).click();
  await page.getByRole('button', { name: 'Als bestellt markieren' }).click();
  await page.locator('dialog.dlg .btn.primary').click();
  // langsame Verbindung: Bestätigen wartet auf die Vorbelegung, sonst fehlte „Alles Offene“
  await page.route('**/actions/receive/defaults', async (route) => {
    await new Promise((r) => setTimeout(r, 1000));
    await route.continue();
  });
  await page.getByRole('button', { name: 'Wareneingang buchen' }).click();
  await page.locator('dialog.dlg .btn.primary').click();
  await expect(page.getByRole('status').first()).toContainText('vollständig geliefert');
});
