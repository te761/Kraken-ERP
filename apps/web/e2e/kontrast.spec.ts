import { expect, test } from './helpers';

/*
 * Lesbarkeit auch in der Sonne auf der Baustelle: Schrift braucht mindestens 4,5 : 1 zum Untergrund (WCAG AA).
 * Geprüft werden die Farben aus styles.css, hell und dunkel.
 */
for (const scheme of ['light', 'dark'] as const) {
  test.describe(scheme === 'light' ? 'hell' : 'dunkel', () => {
    test.use({ colorScheme: scheme });

    test(`Schriftfarben sind lesbar (${scheme === 'light' ? 'hell' : 'dunkel'})`, async ({ page }) => {
      await page.goto('/');
      const weak = await page.evaluate(() => {
        const css = getComputedStyle(document.documentElement);
        const luminance = (color: string) => {
          // der Build kürzt #ffffff zu #fff
          const hex = (color.startsWith('--') ? css.getPropertyValue(color).trim() : color).replace(/^#(.)(.)(.)$/, '#$1$1$2$2$3$3');
          if (!/^#[0-9a-f]{6}$/i.test(hex)) throw new Error(`${color}: „${hex}“ ist keine Farbe #rrggbb`);
          const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        const pairs: [string, string][] = [
          ...['--ink', '--ink-2', '--ink-3'].flatMap((t) => ['--surface', '--paper', '--muted-soft', '--brand-soft', '--line'].map((b): [string, string] => [t, b])),
          ...['danger', 'ok', 'warn', 'info'].flatMap((t): [string, string][] => [[`--${t}`, `--${t}-soft`], [`--${t}`, '--surface']]),
          ['--action', '--surface'],
          ['--action', '--paper'],
          ['--action', '--brand-soft'],
          ['#ffffff', '--action-fill'],
          ['#ffffff', '--action-fill-hover'],
        ];
        return pairs.flatMap(([text, back]) => {
          const [hi, lo] = [luminance(text), luminance(back)].sort((a, b) => b - a);
          const ratio = (hi + 0.05) / (lo + 0.05);
          return ratio < 4.5 ? [`${text} auf ${back}: ${ratio.toFixed(2)}`] : [];
        });
      });
      expect(weak).toEqual([]);
    });
  });
}
