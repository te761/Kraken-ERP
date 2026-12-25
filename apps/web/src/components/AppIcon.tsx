/**
 * Kraken-Symbole: Linien-Symbol (Lucide, ISC) über zwei Farbflächen in der Farbe des Bereichs (iconFills.ts).
 * Die Krake bleibt Maskottchen der Anmeldung (KrakenMascot, eigene Zeichnung aus tools/kraken-art.py).
 */
import type { CSSProperties } from 'react';
import {
  Bell,
  BookOpen,
  Map as MapIcon,
  PlugZap,
  Zap,
  Boxes,
  BriefcaseMedical,
  Building2,
  CalendarClock,
  CalendarDays,
  CarFront,
  ClipboardCheck,
  ClipboardList,
  Clock,
  Columns3,
  Contact,
  createLucideIcon,
  FileSignature,
  FileText,
  FolderKanban,
  GraduationCap,
  Funnel,
  Hash,
  HardHat,
  HeartPulse,
  IdCard,
  Landmark,
  LayoutGrid,
  LayoutTemplate,
  LifeBuoy,
  List,
  type LucideIcon,
  Network,
  Package,
  PencilRuler,
  ReceiptEuro,
  Ruler,
  ScanLine,
  Settings,
  ShieldCheck,
  ShoppingCart,
  SquarePen,
  Sun,
  Tag,
  TriangleAlert,
  Truck,
  User,
  Users,
  Warehouse,
  Workflow,
  Wrench,
} from 'lucide-react';
import { ICON_FILLS, type IconFill, type IconName } from './iconFills';
import { KRAKEN_LOGO } from './krakenArt';

/** Säulen mit Platz für Farbe – bei Lucide sind sie nur einzelne Striche */
const WideChart = createLucideIcon('WideChart', [
  ['rect', { x: '3.5', y: '12', width: '4.5', height: '9', rx: '1', key: 'a' }],
  ['rect', { x: '9.75', y: '3', width: '4.5', height: '18', rx: '1', key: 'b' }],
  ['rect', { x: '16', y: '8', width: '4.5', height: '13', rx: '1', key: 'c' }],
]);

/** Symbolnamen aus den Modellbeschreibungen (icon: '…') → Linien-Symbol; jedes braucht seine Farbflächen in iconFills.ts */
const GLYPHS: Record<IconName, LucideIcon> = {
  kraken: LayoutGrid,
  bell: Bell,
  chart: WideChart,
  map: MapIcon,
  users: Users,
  contact: Contact,
  bank: Landmark,
  folder: FolderKanban,
  check: ClipboardCheck,
  columns: Columns3,
  calendar: CalendarDays,
  'calendar-clock': CalendarClock,
  clock: Clock,
  clipboard: ClipboardList,
  sun: Sun,
  'file-text': FileText,
  'file-signature': FileSignature,
  tape: PencilRuler,
  receipt: ReceiptEuro,
  'id-card': IdCard,
  sitemap: Network,
  box: Package,
  boxes: Boxes,
  tag: Tag,
  ruler: Ruler,
  truck: Truck,
  building: Building2,
  user: User,
  shield: ShieldCheck,
  hash: Hash,
  wrench: Wrench,
  crash: CarFront,
  alert: TriangleAlert,
  firstaid: BriefcaseMedical,
  heart: HeartPulse,
  plug: PlugZap,
  flow: Workflow,
  zap: Zap,
  scan: ScanLine,
  funnel: Funnel,
  cart: ShoppingCart,
  list: List,
  settings: Settings,
  edit: SquarePen,
  layout: LayoutTemplate,
  hardhat: HardHat,
  warehouse: Warehouse,
  lifebuoy: LifeBuoy,
  book: BookOpen,
  graduation: GraduationCap,
};

/** Farbe je Bereich (beide Flächen des Symbols sind daraus gemischt, styles.css) */
const APP_TONES: Record<string, string> = {
  Kontakte: '#2563eb',
  Vertrieb: '#7c3aed',
  Verträge: '#0284c7',
  Tickets: '#9333ea',
  Qualität: '#0f766e',
  Schulungen: '#b45309',
  Projekte: '#ea580c',
  Einsatzplanung: '#db2777',
  Außendienst: '#16a34a',
  Faktura: '#0d9488',
  Mitarbeiter: '#e11d48',
  Produkte: '#d97706',
  Einkauf: '#65a30d',
  Lager: '#a16207',
  Fuhrpark: '#4f46e5',
  Arbeitssicherheit: '#dc2626',
  Zeiterfassung: '#0891b2',
  Einstellungen: '#475569',
  Dashboards: '#c026d3',
};

export const appTone = (app: string) => APP_TONES[app] ?? '#2563eb';

/** Zweifarbiges Symbol: dunkle Linie über heller und kräftiger Fläche. size in Pixeln; Farbe nach Bereich. */
export function AppIcon({ icon, app, size = 44, title }: { icon?: string; app: string; size?: number; title?: string }) {
  const name: IconName = icon && Object.hasOwn(GLYPHS, icon) ? (icon as IconName) : 'kraken';
  const Glyph = GLYPHS[name];
  const fill: IconFill = ICON_FILLS[name];
  const style = { '--tone': appTone(app), width: size, height: size } as CSSProperties;
  const inner = Math.round(size * 0.86);
  return (
    <span className="app-icon" style={style} role={title ? 'img' : undefined} aria-hidden={title ? undefined : true} aria-label={title}>
      <svg width={inner} height={inner} viewBox="0 0 24 24" aria-hidden>
        {fill.soft && <path className="app-icon-soft" fillRule="evenodd" d={fill.soft} />}
        {fill.strong && <path className="app-icon-strong" fillRule="evenodd" d={fill.strong} />}
        <Glyph size={24} strokeWidth={size >= 40 ? 1.5 : 1.8} />
      </svg>
    </span>
  );
}

/** Kraken-Maskottchen (Anmeldung) */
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
      dangerouslySetInnerHTML={{ __html: KRAKEN_LOGO }}
    />
  );
}
