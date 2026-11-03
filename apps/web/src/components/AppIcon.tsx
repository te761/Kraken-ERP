/**
 * Kraken-Symbole: eigene Zeichnungen im Stil weicher App-Kacheln (Squircle, Farbverlauf, Glanz, Schatten).
 * Jeder Bereich hat seine Farbe, jedes Modell ein eigenes Zeichen. Alles inline-SVG, keine fremden Grafiken.
 */
import { ReactElement, useId } from 'react';

/** Farbverlauf je Bereich: [hell oben, dunkel unten] */
const APP_COLORS: Record<string, [string, string]> = {
  Kontakte: ['#62c3ff', '#1f63e0'],
  Projekte: ['#ffbe55', '#f06a1a'],
  Einsatzplanung: ['#ff8fb1', '#e02a63'],
  Außendienst: ['#6fe08a', '#17994a'],
  Faktura: ['#c39bff', '#6a3be0'],
  Mitarbeiter: ['#ff9a7a', '#e0452a'],
  Produkte: ['#ffe066', '#f0a400'],
  Fuhrpark: ['#9aa6ad', '#45515a'],
  Einstellungen: ['#79858c', '#2b3236'],
  Kraken: ['#8ee3e3', '#1f7a7a'],
};

export function appColors(app: string): [string, string] {
  return APP_COLORS[app] ?? ['#9bd7d7', '#2f8585'];
}

const S = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;

/** Zeichen auf einem 24er-Raster, weiß auf der Kachel */
const GLYPHS: Record<string, ReactElement> = {
  users: (
    <g {...S}>
      <circle cx="9" cy="8.5" r="3.2" />
      <path d="M3.5 19c.6-3.3 2.8-5.2 5.5-5.2s4.9 1.9 5.5 5.2" />
      <circle cx="16.5" cy="9.5" r="2.5" />
      <path d="M15.6 14.1c2.6-.3 4.4 1.3 5 4.4" />
    </g>
  ),
  user: (
    <g {...S}>
      <circle cx="12" cy="8.5" r="3.6" />
      <path d="M5 19.5c.8-3.8 3.6-6 7-6s6.2 2.2 7 6" />
    </g>
  ),
  bank: (
    <g {...S}>
      <path d="M3.5 9.5 12 4.5l8.5 5z" />
      <path d="M6 10.5v6.5M10 10.5v6.5M14 10.5v6.5M18 10.5v6.5M4 19.5h16" />
    </g>
  ),
  folder: (
    <g {...S}>
      <path d="M3.5 7.5c0-1.1.9-2 2-2h3.8l2 2.2h7.2c1.1 0 2 .9 2 2v7.8c0 1.1-.9 2-2 2h-13c-1.1 0-2-.9-2-2z" />
      <path d="M3.5 10.5h17" />
    </g>
  ),
  check: (
    <g {...S}>
      <rect x="4" y="4" width="16" height="16" rx="4" />
      <path d="m8.2 12.3 2.6 2.6 5-5.6" />
    </g>
  ),
  columns: (
    <g {...S}>
      <rect x="3.5" y="5" width="4.6" height="14" rx="1.4" />
      <rect x="9.7" y="5" width="4.6" height="9.5" rx="1.4" />
      <rect x="15.9" y="5" width="4.6" height="11.5" rx="1.4" />
    </g>
  ),
  calendar: (
    <g {...S}>
      <rect x="3.5" y="5" width="17" height="15" rx="3" />
      <path d="M3.5 9.5h17M8 3.5v3M16 3.5v3" />
      <path d="M7.5 13h3M13.5 13h3M7.5 16.5h3" />
    </g>
  ),
  clipboard: (
    <g {...S}>
      <rect x="5" y="5" width="14" height="16" rx="2.6" />
      <rect x="8.7" y="3" width="6.6" height="3.6" rx="1.3" />
      <path d="M8.5 11h7M8.5 14.5h7M8.5 18h4" />
    </g>
  ),
  'file-text': (
    <g {...S}>
      <path d="M6 3.5h8l4.5 4.5v12.5H6z" />
      <path d="M14 3.5V8h4.5M9 12h6.5M9 15.5h6.5" />
    </g>
  ),
  tape: (
    <g {...S}>
      <circle cx="10.5" cy="11.5" r="6.5" />
      <circle cx="10.5" cy="11.5" r="2" />
      <path d="M17 11.5v6.5h4M19 16v2M14.5 18H17" />
    </g>
  ),
  receipt: (
    <g {...S}>
      <path d="M6 3.5h12v17l-2-1.4-2 1.4-2-1.4-2 1.4-2-1.4-2 1.4z" />
      <path d="M9 8.5h6M9 12h6M9 15.5h3.5" />
    </g>
  ),
  'id-card': (
    <g {...S}>
      <rect x="3" y="5.5" width="18" height="13" rx="2.6" />
      <circle cx="8.5" cy="11" r="2" />
      <path d="M5.8 16c.5-1.5 1.5-2.3 2.7-2.3s2.2.8 2.7 2.3M14 10h4M14 13.5h4" />
    </g>
  ),
  sitemap: (
    <g {...S}>
      <rect x="9" y="3.5" width="6" height="4.5" rx="1.3" />
      <rect x="3" y="16" width="6" height="4.5" rx="1.3" />
      <rect x="15" y="16" width="6" height="4.5" rx="1.3" />
      <path d="M12 8v4M6 16v-2.5c0-.8.7-1.5 1.5-1.5h9c.8 0 1.5.7 1.5 1.5V16" />
    </g>
  ),
  box: (
    <g {...S}>
      <path d="m12 3.5 8 4.2v8.6l-8 4.2-8-4.2V7.7z" />
      <path d="m4 7.7 8 4.2 8-4.2M12 11.9v8.6" />
    </g>
  ),
  tag: (
    <g {...S}>
      <path d="M3.8 12.6V5.3c0-.8.7-1.5 1.5-1.5h7.3l8 8-8.8 8.8z" />
      <circle cx="8.3" cy="8.3" r="1.5" />
    </g>
  ),
  ruler: (
    <g {...S}>
      <rect x="2.8" y="8" width="18.4" height="8" rx="1.8" />
      <path d="M6.5 8v3M10 8v4.5M13.5 8v3M17 8v4.5" />
    </g>
  ),
  truck: (
    <g {...S}>
      <path d="M2.8 6.5h11v9.5h-11zM13.8 9.5h3.8l3.6 3.5v3h-7.4" />
      <circle cx="7" cy="17.5" r="1.9" />
      <circle cx="17" cy="17.5" r="1.9" />
    </g>
  ),
  building: (
    <g {...S}>
      <path d="M5 20.5V5c0-.8.7-1.5 1.5-1.5h7c.8 0 1.5.7 1.5 1.5v15.5M15 9.5h3.5c.8 0 1.5.7 1.5 1.5v9.5M3.5 20.5h17" />
      <path d="M8.5 7.5h3M8.5 11h3M8.5 14.5h3" />
    </g>
  ),
  shield: (
    <g {...S}>
      <path d="M12 3.3 19 6v5.6c0 4.3-2.9 7.6-7 9.1-4.1-1.5-7-4.8-7-9.1V6z" />
      <path d="m9 12 2.2 2.2L15.3 10" />
    </g>
  ),
  hash: (
    <g {...S}>
      <path d="M9.5 4 8 20M16 4l-1.5 16M4.5 9h16M3.5 15h16" />
    </g>
  ),
  sun: (
    <g {...S}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2.8v2.2M12 19v2.2M2.8 12H5M19 12h2.2M5.5 5.5l1.6 1.6M16.9 16.9l1.6 1.6M5.5 18.5l1.6-1.6M16.9 7.1l1.6-1.6" />
    </g>
  ),
};

const SQUIRCLE = 'M32 2c17.6 0 24.3 0 27.2 2.8C62 7.7 62 14.4 62 32s0 24.3-2.8 27.2C56.3 62 49.6 62 32 62s-24.3 0-27.2-2.8C2 56.3 2 49.6 2 32S2 7.7 4.8 4.8C7.7 2 14.4 2 32 2z';
const SQUIRCLE_EDGE = 'M32 2.6c17.3 0 23.9 0 26.7 2.7C61.4 8.1 61.4 14.7 61.4 32s0 23.9-2.7 26.7C55.9 61.4 49.3 61.4 32 61.4S8.1 61.4 5.3 58.7C2.6 55.9 2.6 49.3 2.6 32S2.6 8.1 5.3 5.3C8.1 2.6 14.7 2.6 32 2.6z';

/** Kachel im App-Stil. size in Pixeln; Farbe nach Bereich. */
export function AppIcon({ icon, app, size = 44, title }: { icon?: string; app: string; size?: number; title?: string }) {
  const id = useId().replace(/:/g, '');
  if (icon === 'kraken') return <KrakenLogo size={size} title={title} />;
  const [top, bottom] = appColors(app);
  const glyph = GLYPHS[icon ?? ''] ?? GLYPHS.folder;
  return (
    <svg className="app-icon" width={size} height={size} viewBox="0 0 64 64" role={title ? 'img' : undefined} aria-hidden={title ? undefined : true} aria-label={title}>
      <defs>
        <linearGradient id={`g${id}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={top} />
          <stop offset="1" stopColor={bottom} />
        </linearGradient>
        <linearGradient id={`h${id}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fff" stopOpacity=".42" />
          <stop offset=".55" stopColor="#fff" stopOpacity="0" />
        </linearGradient>
      </defs>
      {/* Squircle (Superellipse-Näherung) */}
      <path
        d="M32 2c17.6 0 24.3 0 27.2 2.8C62 7.7 62 14.4 62 32s0 24.3-2.8 27.2C56.3 62 49.6 62 32 62s-24.3 0-27.2-2.8C2 56.3 2 49.6 2 32S2 7.7 4.8 4.8C7.7 2 14.4 2 32 2z"
        fill={`url(#g${id})`}
      />
      <path
        d="M32 2c17.6 0 24.3 0 27.2 2.8C62 7.7 62 14.4 62 32H2C2 14.4 2 7.7 4.8 4.8 7.7 2 14.4 2 32 2z"
        fill={`url(#h${id})`}
      />
      <path
        d="M32 2.6c17.3 0 23.9 0 26.7 2.7C61.4 8.1 61.4 14.7 61.4 32s0 23.9-2.7 26.7C55.9 61.4 49.3 61.4 32 61.4S8.1 61.4 5.3 58.7C2.6 55.9 2.6 49.3 2.6 32S2.6 8.1 5.3 5.3C8.1 2.6 14.7 2.6 32 2.6z"
        fill="none"
        stroke="#fff"
        strokeOpacity=".28"
        strokeWidth="1.2"
      />
      <g transform="translate(12 12) scale(1.6667)" color="#fff" style={{ filter: 'drop-shadow(0 0.6px 0.6px rgb(0 0 0 / 0.25))' }}>
        {glyph}
      </g>
    </svg>
  );
}

function KrakenMascotShapes({ id }: { id: string }) {
  return (
    <>
      <defs>
    <linearGradient id={`b${id}`} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#8fe0df"/><stop offset="1" stopColor="#2c9696"/></linearGradient>
    <linearGradient id={`h${id}`} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#ffd95a"/><stop offset="1" stopColor="#f5a800"/></linearGradient>
  </defs>
  <g fill="none" strokeLinecap="round" strokeLinejoin="round">
    <g stroke="#17575a" strokeWidth="21">
      <path d="M80 126 C 54 132, 32 128, 24 112 C 18 100, 32 94, 38 104"/>
      <path d="M86 134 C 68 156, 46 166, 32 160 C 22 155, 28 144, 36 150"/>
      <path d="M95 138 C 92 162, 84 180, 70 184 C 60 186, 60 174, 68 176"/>
      <path d="M105 138 C 108 162, 116 180, 130 184 C 140 186, 140 174, 132 176"/>
      <path d="M114 134 C 132 156, 154 166, 168 160 C 178 155, 172 144, 164 150"/>
      <path d="M120 126 C 148 122, 166 104, 168 82 C 169 72, 158 72, 160 80"/>
    </g>
    <g stroke="#45b0b0" strokeWidth="14">
      <path d="M80 126 C 54 132, 32 128, 24 112 C 18 100, 32 94, 38 104"/>
      <path d="M86 134 C 68 156, 46 166, 32 160 C 22 155, 28 144, 36 150"/>
      <path d="M95 138 C 92 162, 84 180, 70 184 C 60 186, 60 174, 68 176"/>
      <path d="M105 138 C 108 162, 116 180, 130 184 C 140 186, 140 174, 132 176"/>
      <path d="M114 134 C 132 156, 154 166, 168 160 C 178 155, 172 144, 164 150"/>
      <path d="M120 126 C 148 122, 166 104, 168 82 C 169 72, 158 72, 160 80"/>
    </g>
  </g>
  <g fill="#d8f5f3">
    <circle cx="52" cy="131" r="2.6"/><circle cx="38" cy="124" r="2.4"/>
    <circle cx="60" cy="158" r="2.6"/><circle cx="46" cy="163" r="2.4"/>
    <circle cx="88" cy="166" r="2.6"/><circle cx="80" cy="179" r="2.4"/>
    <circle cx="112" cy="166" r="2.6"/><circle cx="120" cy="179" r="2.4"/>
    <circle cx="140" cy="158" r="2.6"/><circle cx="154" cy="163" r="2.4"/>
    <circle cx="150" cy="117" r="2.6"/><circle cx="161" cy="102" r="2.4"/>
  </g>
  <path d="M48 96 C 44 56, 70 30, 100 30 C 130 30, 156 56, 152 96 C 150 122, 130 138, 100 138 C 70 138, 50 122, 48 96 Z" fill={`url(#b${id})`} stroke="#17575a" strokeWidth="4"/>
  <path d="M58 86 C 58 74, 62 66, 68 61" fill="none" stroke="#fff" strokeOpacity=".55" strokeWidth="5" strokeLinecap="round"/>
  <path d="M60 54 C 62 24, 138 24, 140 54 Z" fill={`url(#h${id})`} stroke="#9a5a00" strokeWidth="3.5" strokeLinejoin="round"/>
  <path d="M100 27 V 52" stroke="#9a5a00" strokeWidth="3" strokeLinecap="round"/>
  <path d="M84 30 C 80 36, 79 44, 79 52 M116 30 C 120 36, 121 44, 121 52" stroke="#e39a00" strokeWidth="2.5" fill="none" strokeLinecap="round"/>
  <rect x="50" y="50" width="100" height="11" rx="5.5" fill="#ffb300" stroke="#9a5a00" strokeWidth="3.5"/>
  <circle cx="81" cy="90" r="15" fill="#fff" stroke="#17575a" strokeWidth="3.5"/>
  <circle cx="119" cy="90" r="15" fill="#fff" stroke="#17575a" strokeWidth="3.5"/>
  <circle cx="84" cy="93" r="7" fill="#16323a"/><circle cx="122" cy="93" r="7" fill="#16323a"/>
  <circle cx="86.5" cy="90" r="2.4" fill="#fff"/><circle cx="124.5" cy="90" r="2.4" fill="#fff"/>
  <ellipse cx="66" cy="110" rx="7" ry="4.5" fill="#ff7f9b" opacity=".55"/><ellipse cx="134" cy="110" rx="7" ry="4.5" fill="#ff7f9b" opacity=".55"/>
  <path d="M89 113 Q 100 123 111 113" fill="none" stroke="#16323a" strokeWidth="4" strokeLinecap="round"/>
    </>
  );
}

/** Kraken-Maskottchen: eigene Zeichnung (Krake mit Bauhelm in Firmenfarbe) */
export function KrakenMascot({ size = 120, title }: { size?: number; title?: string }) {
  const id = useId().replace(/:/g, '');
  return (
    <svg className="kraken-mascot" width={size} height={size} viewBox="0 0 200 200" role={title ? 'img' : undefined} aria-hidden={title ? undefined : true} aria-label={title}>
      <KrakenMascotShapes id={id} />
    </svg>
  );
}

/** App-Kachel mit Maskottchen (heller Grund wie bei den weißen Kacheln der Symbolsammlung) */
export function KrakenLogo({ size = 44, title }: { size?: number; title?: string }) {
  const id = useId().replace(/:/g, '');
  return (
    <svg className="app-icon" width={size} height={size} viewBox="0 0 64 64" role={title ? 'img' : undefined} aria-hidden={title ? undefined : true} aria-label={title}>
      <defs>
        <linearGradient id={`k${id}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#ffffff" />
          <stop offset="1" stopColor="#d4efee" />
        </linearGradient>
      </defs>
      <path d={SQUIRCLE} fill={`url(#k${id})`} />
      <path d={SQUIRCLE_EDGE} fill="none" stroke="#1f7a7a" strokeOpacity=".18" strokeWidth="1.2" />
      <svg x="3" y="5" width="58" height="58" viewBox="0 0 200 200">
        <KrakenMascotShapes id={id} />
      </svg>
    </svg>
  );
}
