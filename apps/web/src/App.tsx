import { Navigate, Route, Routes } from 'react-router-dom';
import { Layout } from './components/Layout';
import { FormView } from './pages/FormView';
import { Home } from './pages/Home';
import { ListView } from './pages/ListView';
import { Login } from './pages/Login';
import { useSession } from './session';

export function App() {
  const { me, loading } = useSession();
  if (loading) return <div className="boot">Lädt …</div>;
  if (!me) return <Login />;
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Home />} />
        <Route path="m/:model" element={<ListView />} />
        <Route path="m/:model/:id" element={<FormView />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}
