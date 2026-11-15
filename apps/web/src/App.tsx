import { lazy, Suspense } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { Layout } from './components/Layout';
import { FormView } from './pages/FormView';
import { Kiosk } from './pages/Kiosk';
import { Home } from './pages/Home';
import { ListView } from './pages/ListView';
import { Login } from './pages/Login';
import { MyDay } from './pages/MyDay';
import { MyLeave } from './pages/MyLeave';
import { MyExpenses } from './pages/MyExpenses';
import { MyFleet } from './pages/MyFleet';
import { MyPerformance } from './pages/MyPerformance';
import { MyOrders } from './pages/MyOrders';
import { OrderPlanner } from './pages/OrderPlanner';
import { PerformanceOverview } from './pages/PerformanceOverview';
import { SystemStatus } from './pages/SystemStatus';
import { PayrollPreview } from './pages/PayrollPreview';
import { MyTicket, MyTickets } from './pages/MyTickets';
import { QmDocumentView, QmLibrary } from './pages/QmLibrary';
import { MyTrainings } from './pages/MyTrainings';
import { CoursePlayer } from './pages/CoursePlayer';
import { TrainingSession } from './pages/TrainingSession';
import { TrainingMatrix } from './pages/TrainingMatrix';
import { ScormPackage } from './pages/ScormPackage';
import { ProcessMap, ProcessView } from './pages/ProcessMap';
import { RiskOverview } from './pages/RiskOverview';
import { Notifications } from './pages/Notifications';
import { Scan } from './pages/Scan';
import { BankReconcile } from './pages/BankReconcile';
import { AreaReport } from './pages/AreaReport';
import { LeadReport } from './pages/LeadReport';
import { Packages } from './pages/Packages';
import { Modules } from './pages/Modules';
import { MeasurementSheets } from './pages/MeasurementSheets';
import { DashboardView } from './pages/DashboardView';
import { Dashboards, DataModel } from './pages/Dashboards';
import { useSession } from './session';

const MapView = lazy(() => import('./pages/MapView'));
const ProcessDiagram = lazy(() => import('./pages/ProcessDiagram'));

export function App() {
  const { me, loading } = useSession();
  // Der Stempel-Kiosk meldet sich mit dem API-Schlüssel des Geräts an, nicht mit einem Benutzer
  if (useLocation().pathname === '/kiosk') return <Kiosk />;
  if (loading) return <div className="boot">Lädt …</div>;
  if (!me) return <Login />;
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
        <Route path="karte" element={<Suspense fallback={<div className="page"><p className="muted">Karte wird geladen …</p></div>}><MapView /></Suspense>} />
        <Route path="auftraege" element={<OrderPlanner />} />
        <Route path="auftraege/meine" element={<MyOrders />} />
        <Route path="leistung/uebersicht" element={<PerformanceOverview />} />
        <Route path="lohn/vorschau" element={<PayrollPreview />} />
        <Route path="tickets" element={<MyTickets />} />
        <Route path="tickets/:id" element={<MyTicket />} />
        <Route path="qm" element={<QmLibrary />} />
        <Route path="qm/prozesse" element={<ProcessMap />} />
        <Route path="qm/prozesse/:id" element={<ProcessView />} />
        <Route path="qm/prozesse/:id/ablauf" element={<Suspense fallback={<div className="page"><p className="muted">Editor wird geladen …</p></div>}><ProcessDiagram /></Suspense>} />
        <Route path="qm/risiken" element={<RiskOverview />} />
        <Route path="qm/:id" element={<QmDocumentView />} />
        <Route path="schulungen" element={<MyTrainings />} />
        <Route path="schulungen/kurs/:id" element={<CoursePlayer />} />
        <Route path="schulungen/kurs/:id/scorm" element={<ScormPackage />} />
        <Route path="schulungen/termin/:id" element={<TrainingSession />} />
        <Route path="schulungen/matrix" element={<TrainingMatrix />} />
        <Route path="benachrichtigungen" element={<Notifications />} />
        <Route path="scan" element={<Scan />} />
        <Route path="bank" element={<BankReconcile />} />
        <Route path="geschaeftsbereiche" element={<AreaReport />} />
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
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}
