import { test as base, expect, type Page } from '@playwright/test';
import type { FieldMeta, ModelMeta } from '../src/api';

export { expect };

/** Wie `test`, aber jeder JavaScript-Fehler und jede Serverstörung (5xx) lässt den Test scheitern. */
export const test = base.extend<{ watch: void }>({
  watch: [
    async ({ page }, use) => {
      const problems: string[] = [];
      page.on('pageerror', (e) => problems.push(`JavaScript: ${e.message}`));
      page.on('response', (r) => r.status() >= 500 && !r.headers()['x-e2e'] && problems.push(`${r.status()} ${r.request().method()} ${r.url()}`));
      await use();
      expect(problems).toEqual([]);
    },
    { auto: true },
  ],
});

/** API mit der Anmeldung der Seite aufrufen */
export async function api<T = any>(page: Page, method: string, path: string, data?: unknown): Promise<{ status: number; data: T }> {
  if (page.url() === 'about:blank') await page.goto('/');
  const token = await page.evaluate(() => Object.values(localStorage).find((v) => /^[\w-]{20,}(\.[\w-]+)*$/.test(v)));
  const r = await page.request.fetch(`/api${path}`, { method, data, headers: { Authorization: `Bearer ${token}` } });
  const text = await r.text();
  return { status: r.status(), data: text ? JSON.parse(text) : null };
}

export async function models(page: Page): Promise<ModelMeta[]> {
  const { data } = await api<any>(page, 'GET', '/meta');
  return Array.isArray(data) ? data : data.models;
}

let counter = 0;
/** Kurzer Wert, der sich in keinem Lauf und keinem Worker wiederholt */
export const unique = () => `E2E-${process.env.TEST_WORKER_INDEX ?? 0}-${Date.now().toString(36)}-${++counter}`;

/** Eingabe eines Feldes im Formular oder im Dialog einer Aktion */
export const field = (page: Page, key: string) => page.locator(`[data-field="${key}"] .field-input`).locator('input, select, textarea, [contenteditable=true]').first();

/** Verknüpfung auswählen; ohne Text der erste Treffer. false = es gibt nichts zur Auswahl */
export async function pick(page: Page, key: string, text?: string): Promise<boolean> {
  const input = field(page, key);
  // In einem Feld, das den Fokus schon hat, öffnet ein Klick die Auswahl nicht noch einmal
  await input.blur();
  await input.focus();
  if (text) await input.fill(text);
  const options = page.locator('.combo-list [role=option]');
  const option = (text ? options.filter({ hasText: text }) : options).first();
  const none = page.locator('.combo-list li.muted');
  await expect(option.or(none).first()).toBeVisible();
  if (!text && (await none.isVisible())) {
    await input.press('Escape');
    return false;
  }
  if (text) await option.click();
  else await input.press('Enter');
  await expect(input).not.toHaveValue('');
  return true;
}

/** Ein Feld im Formular so ausfüllen, wie es eine Person täte */
export async function fillField(page: Page, f: FieldMeta): Promise<'ok' | 'nicht im Formular' | 'keine Auswahl'> {
  const input = field(page, f.key);
  if (!(await input.count()) || !(await input.isEditable())) return 'nicht im Formular';
  switch (f.type) {
    case 'many2one':
      return (await pick(page, f.key)) ? 'ok' : 'keine Auswahl';
    case 'selection':
      await input.selectOption(f.options![0][0]);
      return 'ok';
    case 'bool':
      await input.check();
      return 'ok';
    case 'date':
      await input.fill('2026-03-02');
      return 'ok';
    case 'datetime':
      await input.fill('2026-03-02T08:00');
      return 'ok';
    case 'int':
      await input.fill(/year/i.test(f.key) ? String(new Date().getFullYear()) : '1');
      return 'ok';
    case 'money':
    case 'decimal':
      await input.fill('1');
      return 'ok';
    case 'minutes':
      await input.fill('1:00');
      return 'ok';
    case 'email':
      await input.fill(`${unique().toLowerCase()}@example.com`);
      return 'ok';
    case 'url':
      await input.fill('https://example.com');
      return 'ok';
    case 'password':
      await input.fill('e2e-geheim-1');
      return 'ok';
    default:
      if ((await input.getAttribute('type')) === 'time') {
        await input.fill('07:00');
        return 'ok';
      }
      await input.fill(unique().slice(0, f.maxLength ?? 60));
      return 'ok';
  }
}

/** Speichern drücken und die Antwort des Servers zurückgeben */
export async function save(page: Page, model: string): Promise<{ status: number; data: any }> {
  const [r] = await Promise.all([
    page.waitForResponse((x) => ['POST', 'PATCH'].includes(x.request().method()) && new RegExp(`/api/models/${model}(/\\d+)?$`).test(x.url())),
    page.getByRole('button', { name: 'Speichern', exact: true }).click(),
  ]);
  return { status: r.status(), data: await r.json() };
}
