import type { ModelMeta } from '../src/api';
import { expect, fillField, models, save, test } from './helpers';

/*
 * In jedem Bereich mit „Neu“ das Formular öffnen, ausfüllen, was der Server verlangt, und speichern. Die Bereiche kommen
 * aus der Anwendung selbst – ein neuer Bereich ist ohne Eintrag hier dabei.
 *
 * Eine fachliche Absage („Zahlungen gibt es nur zu gebuchten Rechnungen“) ist in Ordnung: Der Test wählt Verknüpfungen
 * beliebig aus. Ein Fehler ist, was sich im Formular nicht beheben lässt. Die Bereiche in MUST müssen wirklich speichern.
 */
const PARTS = 8;
/** Wirken auf alle anderen Formulare bzw. gibt es nur einmal: ein weiteres Unternehmen; die Druckvorlage hat ihren Test in editoren.spec.ts */
const SKIP = ['company', 'print_layout'];
const MUST = [
  'partner', 'lead', 'sale_order', 'service_contract', 'invoice', 'project', 'task', 'ticket', 'product', 'purchase_order', 'vendor_bill',
  'material_request', 'vehicle', 'equipment', 'leave', 'role', 'user', 'department', 'acceptance', 'defect', 'change_order',
];

async function create(page: Parameters<typeof save>[0], m: ModelMeta) {
  await page.goto(`/m/${m.name}/new`);
  await expect(page.locator('#record-form [data-field]').first()).toBeVisible();
  const noChoice = new Set<string>();
  const fill = async (keys: string[]) => {
    for (const f of m.fields) if (keys.includes(f.key) && (await fillField(page, f)) === 'keine Auswahl') noChoice.add(f.key);
  };
  await fill(m.fields.filter((f) => f.required && !f.readonly && f.default === undefined).map((f) => f.key));
  // nichts ist Pflicht: ein Textfeld füllen, sonst bleibt „Speichern“ aus
  const button = page.getByRole('button', { name: 'Speichern', exact: true });
  if (await button.isDisabled()) {
    for (const f of m.fields) if (!f.readonly && ['char', 'text', 'date', 'int'].includes(f.type) && (await button.isDisabled())) await fillField(page, f);
  }
  let r = await save(page, m.name);
  // Ein Wert, der schon vorbelegt im Formular steht, muss auch gelten – sonst sieht man ein ausgefülltes Feld und liest „Pflichtfeld“
  const preset = m.fields.filter((f) => f.type !== 'json' && f.default !== undefined && f.default !== null && r.data?.fields?.[f.key]).map((f) => `${f.key}: ${r.data.fields[f.key]}`);
  expect.soft(preset, `${m.name}: Der Server lehnt die eigene Vorbelegung ab`).toEqual([]);
  // Was der Server am Feld bemängelt, nachtragen und noch einmal speichern
  if (r.status === 400 && r.data.fields) {
    await fill(Object.keys(r.data.fields).filter((k) => r.data.fields[k] !== 'Feld ist nicht bekannt oder nicht schreibbar'));
    r = await save(page, m.name);
  }
  return { ...r, noChoice };
}

for (let part = 0; part < PARTS; part++) {
  test(`Anlegen in jedem Bereich (${part + 1}/${PARTS})`, async ({ page }) => {
    test.setTimeout(180_000);
    const all = (await models(page)).filter((m) => m.access.create && !SKIP.includes(m.name));
    expect(all.length).toBeGreaterThan(80);
    if (part === 0) expect(MUST.filter((n) => !all.some((m) => m.name === n))).toEqual([]);

    for (const m of all.filter((_, i) => i % PARTS === part)) {
      await test.step(`${m.label} (${m.name})`, async () => {
        const { status, data, noChoice } = await create(page, m);
        if (status === 201) {
          await expect(page, m.name).toHaveURL(new RegExp(`/m/${m.name}/\\d+`));
          return;
        }
        const answer = `${m.name}: ${status} ${JSON.stringify(data)}`;
        if (process.env.E2E_VERBOSE) console.log(answer);
        expect.soft(MUST, `${answer}\nlässt sich nicht speichern`).not.toContain(m.name);
        expect.soft(answer, 'Meldung, mit der niemand etwas anfangen kann').not.toMatch(/nicht bekannt oder nicht schreibbar|"message":"Ein Pflichtfeld fehlt"|<NULL>|undefined/);
        const missing = Object.entries(data.fields ?? {}).filter(([k, v]) => v === 'Pflichtfeld' && !noChoice.has(k));
        expect.soft(missing, `${m.name}: Pflichtfelder, die sich im Formular nicht ausfüllen lassen`).toEqual([]);
      });
    }
  });
}

test('Einstellungen › System zeigt je regelmäßige Aufgabe den Stand', async ({ page }) => {
  await page.goto('/einstellungen/system');
  const table = page.getByRole('table', { name: 'Regelmäßige Aufgaben' });
  // hier laufen keine Aufgaben (DISABLE_JOBS)
  await expect(table.getByRole('row', { name: /^Serviceverträge/ })).toContainText('noch kein Lauf');
  expect(await table.getByRole('row').count()).toBeGreaterThan(20);
});
