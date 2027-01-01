import { type ComponentType, lazy, Suspense, useEffect } from 'react';
import { Route, Routes, useLocation } from 'react-router-dom';
import { Layout } from './components/Layout';
import { FormView } from './pages/FormView';
import { Kiosk } from './pages/Kiosk';
import { Home } from './pages/Home';
import { ListView } from './pages/ListView';
import { Login } from './pages/Login';
import { NotFound } from './pages/NotFound';
import { MyDay } from './pages/MyDay';
import { useSession } from './session';

/*
 * Seiten werden erst geladen, wenn man sie öffnet (vorher war alles – samt Diagrammen, Editoren, Schulungen und
 * Verwaltung – im ersten Skript). Sofort da sind nur Anmeldung, Start, Liste, Formular, „Mein Tag“ und der Kiosk.
 * Damit der Außendienst ohne Netz trotzdem alles hat, lädt die App die übrigen Seiten im Leerlauf nach
 * (der Service Worker merkt sie sich, siehe public/sw.js).
 */
const pages = {
  MyLeave: () => import('./pages/MyLeave'),
  MyExpenses: () => import('./pages/MyExpenses'),
  MyFleet: () => import('./pages/MyFleet'),
  MyPerformance: () => import('./pages/MyPerformance'),
  MyOrders: () => import('./pages/MyOrders'),
  OrderPlanner: () => import('./pages/OrderPlanner'),
  PerformanceOverview: () => import('./pages/PerformanceOverview'),
  SystemStatus: () => import('./pages/SystemStatus'),
  ReviewDays: () => import('./pages/ReviewDays'),
  PayrollPreview: () => import('./pages/PayrollPreview'),
  MyTickets: () => import('./pages/MyTickets'),
  QmLibrary: () => import('./pages/QmLibrary'),
  MyTrainings: () => import('./pages/MyTrainings'),
  CoursePlayer: () => import('./pages/CoursePlayer'),
  TrainingSession: () => import('./pages/TrainingSession'),
  TrainingMatrix: () => import('./pages/TrainingMatrix'),
  ScormPackage: () => import('./pages/ScormPackage'),
  ProcessMap: () => import('./pages/ProcessMap'),
  RiskOverview: () => import('./pages/RiskOverview'),
  Notifications: () => import('./pages/Notifications'),
  Security: () => import('./pages/Security'),
  Scan: () => import('./pages/Scan'),
  ViewAdjust: () => import('./pages/ViewAdjust'),
  BankReconcile: () => import('./pages/BankReconcile'),
  AreaReport: () => import('./pages/AreaReport'),
  ProjectCosting: () => import('./pages/ProjectCosting'),
  Replenish: () => import('./pages/Replenish'),
  EquipmentChecks: () => import('./pages/EquipmentChecks'),
  Privacy: () => import('./pages/Privacy'),
  CalendarFeeds: () => import('./pages/CalendarFeeds'),
  LvView: () => import('./pages/LvView'),
  LeadReport: () => import('./pages/LeadReport'),
  Packages: () => import('./pages/Packages'),
  Modules: () => import('./pages/Modules'),
  MeasurementSheets: () => import('./pages/MeasurementSheets'),
  DashboardView: () => import('./pages/DashboardView'),
  Dashboards: () => import('./pages/Dashboards'),
  MapView: () => import('./pages/MapView'),
  ProcessDiagram: () => import('./pages/ProcessDiagram'),
  // Ansichten innerhalb der Liste (dort schon einzeln geladen)
  PlanningView: () => import('./pages/PlanningView'),
  CalendarView: () => import('./pages/CalendarView'),
  OrgChartView: () => import('./pages/OrgChartView'),
  RichText: () => import('./components/RichText'),
};

const fallback = (
  <div className="page">
    <p className="muted">Lädt …</p>
  </div>
);
/** Seite aus einem nachgeladenen Modul, mit Ladeanzeige */
function page<M, K extends keyof M>(load: () => Promise<M>, name: K) {
  const C = lazy(() => load().then((m) => ({ default: m[name] as unknown as ComponentType })));
  return function Page() {
    return (
      <Suspense fallback={fallback}>
        <C />
      </Suspense>
    );
  };
}

const MyLeave = page(pages.MyLeave, 'MyLeave');
const MyExpenses = page(pages.MyExpenses, 'MyExpenses');
const MyFleet = page(pages.MyFleet, 'MyFleet');
const MyPerformance = page(pages.MyPerformance, 'MyPerformance');
const MyOrders = page(pages.MyOrders, 'MyOrders');
const OrderPlanner = page(pages.OrderPlanner, 'OrderPlanner');
const PerformanceOverview = page(pages.PerformanceOverview, 'PerformanceOverview');
const SystemStatus = page(pages.SystemStatus, 'SystemStatus');
const ReviewDays = page(pages.ReviewDays, 'ReviewDays');
const PayrollPreview = page(pages.PayrollPreview, 'PayrollPreview');
const MyTicket = page(pages.MyTickets, 'MyTicket');
const MyTickets = page(pages.MyTickets, 'MyTickets');
const QmDocumentView = page(pages.QmLibrary, 'QmDocumentView');
const QmLibrary = page(pages.QmLibrary, 'QmLibrary');
const MyTrainings = page(pages.MyTrainings, 'MyTrainings');
const CoursePlayer = page(pages.CoursePlayer, 'CoursePlayer');
const TrainingSession = page(pages.TrainingSession, 'TrainingSession');
const TrainingMatrix = page(pages.TrainingMatrix, 'TrainingMatrix');
const ScormPackage = page(pages.ScormPackage, 'ScormPackage');
const ProcessMap = page(pages.ProcessMap, 'ProcessMap');
const ProcessView = page(pages.ProcessMap, 'ProcessView');
const RiskOverview = page(pages.RiskOverview, 'RiskOverview');
const Notifications = page(pages.Notifications, 'Notifications');
const Security = page(pages.Security, 'Security');
const Scan = page(pages.Scan, 'Scan');
const ViewAdjust = page(pages.ViewAdjust, 'ViewAdjust');
const BankReconcile = page(pages.BankReconcile, 'BankReconcile');
const AreaReport = page(pages.AreaReport, 'AreaReport');
const ProjectCosting = page(pages.ProjectCosting, 'ProjectCosting');
const ProjectCostingDetail = page(pages.ProjectCosting, 'ProjectCostingDetail');
const Replenish = page(pages.Replenish, 'Replenish');
const EquipmentChecks = page(pages.EquipmentChecks, 'EquipmentChecks');
const Privacy = page(pages.Privacy, 'Privacy');
const CalendarFeeds = page(pages.CalendarFeeds, 'CalendarFeeds');
const LvView = page(pages.LvView, 'LvView');
const LeadReport = page(pages.LeadReport, 'LeadReport');
const Packages = page(pages.Packages, 'Packages');
const Modules = page(pages.Modules, 'Modules');
const MeasurementSheets = page(pages.MeasurementSheets, 'MeasurementSheets');
const DashboardView = page(pages.DashboardView, 'DashboardView');
const Dashboards = page(pages.Dashboards, 'Dashboards');
const DataModel = page(pages.Dashboards, 'DataModel');
const MapView = page(pages.MapView, 'default');
const ProcessDiagram = page(pages.ProcessDiagram, 'default');

/** Übrige Seiten im Leerlauf nachladen – eine nach der anderen, nur mit Netz */
function usePrefetchPages() {
  useEffect(() => {
    if (!navigator.onLine) return;
    let stopped = false;
    const idle = (fn: () => void) => {
      if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(() => fn(), { timeout: 5000 });
      else window.setTimeout(fn, 2000);
    };
    const queue = Object.values(pages);
    const next = () => {
      const load = queue.shift();
      if (!load || stopped) return;
      load().then(() => idle(next), () => undefined);
    };
    const t = window.setTimeout(() => idle(next), 3000);
    return () => {
      stopped = true;
      window.clearTimeout(t);
    };
  }, []);
}

export function App() {
  const { me, loading, unavailable, logout } = useSession();
  // Der Stempel-Kiosk meldet sich mit dem API-Schlüssel des Geräts an, nicht mit einem Benutzer
  if (useLocation().pathname === '/kiosk') return <Kiosk />;
  if (loading) return <div className="boot">Lädt …</div>;
  if (!me && unavailable) {
    return (
      <div className="boot">
        <div role="status">
          <p>Der Server ist gerade nicht erreichbar. Es geht von selbst weiter, sobald er wieder antwortet.</p>
          <button type="button" className="btn" onClick={() => logout({ expired: true })}>
            Neu anmelden
          </button>
        </div>
      </div>
    );
  }
  if (!me) return <Login />;
  return <AppRoutes />;
}

function AppRoutes() {
  usePrefetchPages();
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Home />} />
        <Route path="heute" element={<MyDay />} />
        <Route path="urlaub" element={<MyLeave />} />
        <Route path="spesen" element={<MyExpenses />} />
        <Route path="spesen/pruefen" element={<MyExpenses />} />
        <Route path="fuhrpark" element={<MyFleet />} />
        <Route path="leistung" element={<MyPerformance />} />
        <Route path="karte" element={<MapView />} />
        <Route path="auftraege" element={<OrderPlanner />} />
        <Route path="auftraege/meine" element={<MyOrders />} />
        <Route path="leistung/uebersicht" element={<PerformanceOverview />} />
        <Route path="zeiten/pruefen" element={<ReviewDays />} />
        <Route path="lohn/vorschau" element={<PayrollPreview />} />
        <Route path="tickets" element={<MyTickets />} />
        <Route path="tickets/:id" element={<MyTicket />} />
        <Route path="qm" element={<QmLibrary />} />
        <Route path="qm/prozesse" element={<ProcessMap />} />
        <Route path="qm/prozesse/:id" element={<ProcessView />} />
        <Route path="qm/prozesse/:id/ablauf" element={<ProcessDiagram />} />
        <Route path="qm/risiken" element={<RiskOverview />} />
        <Route path="qm/:id" element={<QmDocumentView />} />
        <Route path="schulungen" element={<MyTrainings />} />
        <Route path="schulungen/kurs/:id" element={<CoursePlayer />} />
        <Route path="schulungen/kurs/:id/scorm" element={<ScormPackage />} />
        <Route path="schulungen/termin/:id" element={<TrainingSession />} />
        <Route path="schulungen/matrix" element={<TrainingMatrix />} />
        <Route path="benachrichtigungen" element={<Notifications />} />
        <Route path="sicherheit" element={<Security />} />
        <Route path="kalender-abos" element={<CalendarFeeds />} />
        <Route path="scan" element={<Scan />} />
        <Route path="anpassen/:model" element={<ViewAdjust />} />
        <Route path="lager/nachbestellen" element={<Replenish />} />
        <Route path="pruefungen" element={<EquipmentChecks />} />
        <Route path="pruefungen/:id" element={<EquipmentChecks />} />
        <Route path="einstellungen/datenschutz" element={<Privacy />} />
        <Route path="bank" element={<BankReconcile />} />
        <Route path="geschaeftsbereiche" element={<AreaReport />} />
        <Route path="projekte/nachkalkulation" element={<ProjectCosting />} />
        <Route path="projekte/nachkalkulation/:id" element={<ProjectCostingDetail />} />
        <Route path="auftraege/lv/:id" element={<LvView />} />
        <Route path="vertrieb/auswertung" element={<LeadReport />} />
        <Route path="einstellungen/pakete" element={<Packages />} />
        <Route path="einstellungen/system" element={<SystemStatus />} />
        <Route path="einstellungen/module" element={<Modules />} />
        <Route path="aufmassblaetter" element={<MeasurementSheets />} />
        <Route path="aufmassblaetter/:id" element={<MeasurementSheets />} />
        <Route path="dashboards" element={<Dashboards />} />
        <Route path="dashboards/app/:app" element={<DashboardView />} />
        <Route path="dashboards/:id" element={<DashboardView />} />
        <Route path="datenmodell" element={<DataModel />} />
        <Route path="m/:model" element={<ListView />} />
        <Route path="m/:model/:id" element={<FormView />} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
