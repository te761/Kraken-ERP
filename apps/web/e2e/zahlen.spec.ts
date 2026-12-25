import { parseNumber, showNumber } from '../src/number';
import { api, expect, field, save, test, unique } from './helpers';

test('Zahlen lesen und anzeigen', () => {
  const read: [string, string | null][] = [
    ['', ''], ['2', '2'], ['2,5', '2.5'], ['12.5', '12.5'], ['1.500', '1500'], ['1.234.567', '1234567'], ['1.234,50', '1234.50'],
    ['1.234,50 €', '1234.50'], ['0.500', '0.500'], ['0,453', '0.453'], ['1500.250', '1500.250'], [',5', '0.5'], ['5,', '5'], ['007', '7'],
    ['-1.500', '-1500'], ['−3,5', '-3.5'], ['15 %', '15'],
    ['1,234.50', null], ['1,2,3', null], ['1.2.3', null], ['12 Stk', null], ['-', null], [',', null],
  ];
  for (const [text, want] of read) expect(parseNumber(text), text).toBe(want);
  expect(showNumber('100000.00')).toBe('100.000,00');
  expect(showNumber('100000.00', 2, false)).toBe('100000,00');
  expect(showNumber('2.000')).toBe('2,00');
  expect(showNumber('0.4530')).toBe('0,453');
  expect(showNumber(-1234.5)).toBe('-1.234,50');
  expect(showNumber(12, 0)).toBe('12');
  // nie gerundet, Ungültiges bleibt stehen
  expect(showNumber('1.23456')).toBe('1,23456');
  expect(showNumber('12 Stk')).toBe('12 Stk');
  expect(showNumber(null)).toBe('');
});

test('Zahlenfelder im Formular: deutsch angezeigt, „1.500“ ist 1500', async ({ page }) => {
  const partner = await api(page, 'POST', '/models/partner', { name: `Zahlen ${unique()}`, isCompany: true });
  const order = await api(page, 'POST', '/models/sale_order', { partnerId: partner.data.id });
  const line = await api(page, 'POST', '/models/sale_order_line', { orderId: order.data.id, description: 'Leistung', quantity: '2', unitPrice: '100000' });
  expect(line.status, JSON.stringify(line.data)).toBe(201);
  await page.goto(`/m/sale_order_line/${line.data.id}`);
  const price = field(page, 'unitPrice');
  await expect(field(page, 'quantity')).toHaveValue('2,00');
  await expect(price).toHaveValue('100.000,00');

  // hinein und wieder hinaus ändert nichts
  await price.focus();
  await expect(price).toHaveValue('100000,00');
  await price.blur();
  await expect(price).toHaveValue('100.000,00');
  await expect(page.getByRole('button', { name: 'Speichern', exact: true })).toBeDisabled();

  // Taste für Taste wie am Gerät
  await price.focus();
  await price.press('Control+a');
  await price.pressSequentially('1.500');
  await expect(price).toHaveValue('1.500');
  await price.blur();
  await expect(price).toHaveValue('1.500,00');
  const saved = await save(page, 'sale_order_line');
  expect(saved.status, JSON.stringify(saved.data)).toBeLessThan(300);
  const again = await api(page, 'GET', `/models/sale_order_line/${line.data.id}`);
  expect(Number(again.data.unitPrice)).toBe(1500);

  // mit Tab hinein ist alles markiert: Getipptes ersetzt den alten Betrag
  await field(page, 'quantity').focus();
  for (let i = 0; i < 12 && !(await price.evaluate((e) => e === document.activeElement)); i++) await page.keyboard.press('Tab');
  await page.keyboard.type('7,25');
  await expect(price).toHaveValue('7,25');

  // Ungültiges bleibt sichtbar und wird abgelehnt
  await price.fill('1,234.50');
  await price.blur();
  await expect(price).toHaveValue('1,234.50');
  expect((await save(page, 'sale_order_line')).status).toBe(400);
  await expect(page.locator('[data-field=unitPrice].invalid')).toBeVisible();
});

test('Ganze Zahlen: „81.000“ sind 81000, nicht 81', async ({ page }) => {
  await page.goto('/m/sale_order/new');
  const input = field(page, 'paymentTermDays');
  await input.pressSequentially('81.000');
  await input.blur();
  await expect(input).toHaveValue('81000');
  await input.fill('-5');
  await expect(input).toHaveValue('-5');
});

test('Formular-Vorlagen: „12,5“ Taste für Taste bleibt 12,5', async ({ page }) => {
  const schema = { sections: [{ key: 'a', title: 'Werte', fields: [{ key: 'druck', label: 'Druck', type: 'number' }] }] };
  const template = await api(page, 'POST', '/models/form_template', { name: `Druck ${unique()}`, code: unique().toLowerCase().replace(/-/g, '_'), appliesTo: 'none', schema });
  expect(template.status, JSON.stringify(template.data)).toBe(201);
  const entry = await api(page, 'POST', '/models/form_entry', { templateId: template.data.id, date: '2026-03-02' });
  expect(entry.status, JSON.stringify(entry.data)).toBe(201);
  await page.goto(`/m/form_entry/${entry.data.id}`);
  const input = page.getByLabel('Druck', { exact: true });
  await input.pressSequentially('12,5');
  await input.blur();
  await expect(input).toHaveValue('12,5');
  expect((await save(page, 'form_entry')).status).toBeLessThan(300);
  const again = await api(page, 'GET', `/models/form_entry/${entry.data.id}`);
  expect(again.data.data.druck).toBe(12.5);
});
