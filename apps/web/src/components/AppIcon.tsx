/**
 * Kraken-Symbole: App-Kacheln im Stil weicher Squircle-Kacheln (Farbverlauf je Bereich, Glanz),
 * darauf die Kraken-Krake bei der Arbeit des jeweiligen Bereichs (fährt im Fuhrpark, misst beim Aufmaß …).
 * Eigene Zeichnungen, siehe tools/kraken-art.py.
 */
import { useId } from 'react';
import { krakenScene } from './krakenArt';

/** Farbverlauf je Bereich: [hell oben, dunkel unten] */
const APP_COLORS: Record<string, [string, string]> = {
  Kontakte: ['#62c3ff', '#1f63e0'],
  Vertrieb: ['#c79bff', '#7a3fe0'],
  Verträge: ['#7fd8ff', '#1f8fc7'],
  Projekte: ['#ffbe55', '#f06a1a'],
  Einsatzplanung: ['#ff8fb1', '#e02a63'],
  Außendienst: ['#6fe08a', '#17994a'],
  Faktura: ['#5ee0d0', '#12877a'],
  Mitarbeiter: ['#ff9a7a', '#e0452a'],
  Produkte: ['#ffe066', '#f0a400'],
  Einkauf: ['#b9f27c', '#4c9a1f'],
  Lager: ['#d9b48c', '#8a5a2b'],
  Fuhrpark: ['#9fd4ff', '#3d7fc4'],
  Arbeitssicherheit: ['#ff7b7b', '#c81e2b'],
  Einstellungen: ['#79858c', '#2b3236'],
  Kraken: ['#ffffff', '#e6d9fb'],
};

export function appColors(app: string): [string, string] {
  return APP_COLORS[app] ?? ['#9bd7d7', '#2f8585'];
}

const SQUIRCLE =
  'M32 2c17.6 0 24.3 0 27.2 2.8C62 7.7 62 14.4 62 32s0 24.3-2.8 27.2C56.3 62 49.6 62 32 62s-24.3 0-27.2-2.8C2 56.3 2 49.6 2 32S2 7.7 4.8 4.8C7.7 2 14.4 2 32 2z';
const SQUIRCLE_TOP = 'M32 2c17.6 0 24.3 0 27.2 2.8C62 7.7 62 14.4 62 32H2C2 14.4 2 7.7 4.8 4.8 7.7 2 14.4 2 32 2z';
const SQUIRCLE_EDGE =
  'M32 2.6c17.3 0 23.9 0 26.7 2.7C61.4 8.1 61.4 14.7 61.4 32s0 23.9-2.7 26.7C55.9 61.4 49.3 61.4 32 61.4S8.1 61.4 5.3 58.7C2.6 55.9 2.6 49.3 2.6 32S2.6 8.1 5.3 5.3C8.1 2.6 14.7 2.6 32 2.6z';

/** Kachel im App-Stil mit der Kraken-Szene des Zeichens. size in Pixeln; Farbe nach Bereich. */
export function AppIcon({ icon, app, size = 44, title }: { icon?: string; app: string; size?: number; title?: string }) {
  const id = useId().replace(/:/g, '');
  const [top, bottom] = appColors(icon === 'kraken' ? 'Kraken' : app);
  return (
    <svg className="app-icon" width={size} height={size} viewBox="0 0 64 64" role={title ? 'img' : undefined} aria-hidden={title ? undefined : true} aria-label={title}>
      <defs>
        <linearGradient id={`g${id}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={top} />
          <stop offset="1" stopColor={bottom} />
        </linearGradient>
        <linearGradient id={`h${id}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fff" stopOpacity=".38" />
          <stop offset=".6" stopColor="#fff" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={SQUIRCLE} fill={`url(#g${id})`} />
      <path d={SQUIRCLE_TOP} fill={`url(#h${id})`} />
      <path d={SQUIRCLE_EDGE} fill="none" stroke="#fff" strokeOpacity=".3" strokeWidth="1.2" />
      <svg x="3" y="3" width="58" height="58" viewBox="0 0 400 400" dangerouslySetInnerHTML={{ __html: krakenScene(icon) }} />
    </svg>
  );
}

/** Kraken-Maskottchen ohne Kachel (Anmeldung, Vorstellung) */
export function KrakenMascot({ size = 120, title }: { size?: number; title?: string }) {
  return (
    <svg
      className="kraken-mascot"
      width={size}
      height={size}
      viewBox="0 0 400 400"
      role={title ? 'img' : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title}
      dangerouslySetInnerHTML={{ __html: krakenScene('kraken') }}
    />
  );
}

/** Logo-Kachel: Krake auf hellem Grund */
export function KrakenLogo({ size = 44, title }: { size?: number; title?: string }) {
  return <AppIcon icon="kraken" app="Kraken" size={size} title={title} />;
}
