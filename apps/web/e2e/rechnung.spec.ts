import { api, expect, field, pick, save, test, unique } from './helpers';

test('Angebot → Auftrag → Rechnung → PDF und Zahlung', async ({ page }) => {
  test.setTimeout(90_000);
  const name = unique();
  const partner = await api(page, 'POST', '/models/partner', { name: `Kunde ${name}`, isCompany: true, street: 'Teststraße 1', zip: '45127', city: 'Essen' });
  expect(partner.status, JSON.stringify(partner.data)).toBe(201);

  // Angebot anlegen
  await page.goto('/m/sale_order');
  await page.getByRole('link', { name: 'Neu', exact: true }).click();
  await pick(page, 'partnerId', `Kunde ${name}`);
  const order = await save(page, 'sale_order');
  expect(order.status, JSON.stringify(order.data)).toBe(201);
  await expect(page).toHaveURL(/\/m\/sale_order\/\d+$/);
  const orderUrl = page.url();

  // Position über „hinzufügen“ am Auftrag
  await page.getByRole('link', { name: 'Auftragsposition hinzufügen' }).click();
  await expect(field(page, 'orderId')).not.toHaveValue('');
  await field(page, 'description').fill('Montage nach Aufwand');
  await field(page, 'quantity').fill('3');
  await field(page, 'unitPrice').fill('100,50');
  const line = await save(page, 'sale_order_line');
  expect(line.status, JSON.stringify(line.data)).toBe(201);

  // Beauftragen und Rechnung erstellen
  page.on('dialog', (d) => d.accept());
  await page.goto(orderUrl);
  await expect(page.getByRole('cell', { name: 'Montage nach Aufwand' })).toBeVisible();
  await page.getByRole('button', { name: 'Beauftragen', exact: true }).click();
  await page.getByRole('button', { name: 'Rechnung erstellen', exact: true }).click();
  await field(page, 'basis').selectOption('ordered');
  await page.locator('dialog.dlg .btn.primary').click();
  await expect(page).toHaveURL(/\/m\/invoice\/\d+/);
  await expect(page.locator('[data-field=amountUntaxed]')).toContainText('301,50');

  // Buchen: Nummer vergeben, danach gesperrt
  await page.getByRole('button', { name: 'Buchen', exact: true }).click();
  await expect(page.getByRole('status').first()).toContainText('Gebucht als');
  await expect(page.getByRole('button', { name: 'Buchen', exact: true })).toHaveCount(0);

  // Drucken öffnet das PDF
  const [pdf] = await Promise.all([page.waitForResponse((r) => /\/api\/models\/invoice\/\d+\/pdf/.test(r.url())), page.getByRole('button', { name: 'Drucken', exact: true }).click()]);
  expect(pdf.status()).toBe(200);
  expect(pdf.headers()['content-type']).toContain('application/pdf');

  // Zahlung in voller Höhe
  await page.getByRole('button', { name: 'Zahlung erfassen', exact: true }).click();
  await page.locator('dialog.dlg .btn.primary').click();
  await expect(page.locator('dialog.dlg')).toHaveCount(0);
  await expect(page.locator('[data-field=amountResidual]')).toContainText('0,00');
});
