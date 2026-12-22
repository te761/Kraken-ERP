/**
 * Kraken-Symbole: Linien-Symbol (Lucide, ISC) auf einem hell getönten Quadrat in der Farbe des Bereichs.
 * Die Krake bleibt Maskottchen der Anmeldung (KrakenMascot, eigene Zeichnung aus tools/kraken-art.py).
 */
import type { CSSProperties } from 'react';
import {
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
  ChartColumn,
  ClipboardCheck,
  ClipboardList,
  Clock,
  Columns3,
  Contact,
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
import { KRAKEN_LOGO } from './krakenArt';

/** Symbolnamen aus den Modellbeschreibungen (icon: '…') → Linien-Symbol */
const GLYPHS: Record<string, LucideIcon> = {
  kraken: LayoutGrid,
  chart: ChartColumn,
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

/** Farbe je Bereich (Symbol in voller Farbe, Grund daraus hell getönt) */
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

/** Symbol auf getöntem Quadrat. size in Pixeln; Farbe nach Bereich. */
export function AppIcon({ icon, app, size = 44, title }: { icon?: string; app: string; size?: number; title?: string }) {
  const Glyph = (icon && GLYPHS[icon]) || LayoutGrid;
  const style = { '--tone': appTone(app), width: size, height: size, borderRadius: Math.round(size * 0.28) } as CSSProperties;
  return (
    <span className="app-icon" style={style} role={title ? 'img' : undefined} aria-hidden={title ? undefined : true} aria-label={title}>
      <Glyph size={Math.round(size * 0.5)} strokeWidth={size >= 40 ? 1.8 : 2} aria-hidden />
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
