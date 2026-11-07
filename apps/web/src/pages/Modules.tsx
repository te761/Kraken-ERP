import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import { PageHead } from '../components/PageHead';

/**
 * Module ein- und ausschalten: Bereiche, die ein Betrieb nicht braucht, verschwinden aus Menü, Formularen und API.
 * Die Daten bleiben erhalten; wieder einschalten zeigt alles wie vorher.
 */
interface Mod {
  code: string;
  label: string;
  description: string;
  requires: string[];
  active: boolean;
}

export function Modules() {
  const qc = useQueryClient();
  const { data, error } = useQuery({ queryKey: ['modules'], queryFn: () => api<Mod[]>('/modules') });
  const toggle = useMutation({
    mutationFn: (m: Mod) => api<Mod>(`/modules/${m.code}`, { method: 'PUT', body: { active: !m.active } }),
    // Menü, Formulare und „Mein Tag“ neu aufbauen
    onSuccess: () => void qc.invalidateQueries(),
  });
  const label = new Map((data ?? []).map((m) => [m.code, m.label]));

  return (
    <div className="page modules">
      <PageHead icon="columns" app="Einstellungen" title="Module" sub="Was Ihr Betrieb nicht braucht, schalten Sie aus – die Daten bleiben erhalten" crumbs={[{ label: 'Einstellungen' }, { label: 'Module' }]} />
      {error && <p className="banner error">{(error as Error).message}</p>}
      {toggle.error && <p className="banner error">{(toggle.error as Error).message}</p>}
      <ul className="mod-list">
        {(data ?? []).map((m) => (
          <li key={m.code} className={`mod${m.active ? '' : ' is-off'}`}>
            <label className="mod-switch">
              <input type="checkbox" role="switch" checked={m.active} disabled={toggle.isPending} onChange={() => toggle.mutate(m)} />
              <span className="mod-text">
                <strong>{m.label}</strong>
                <span>{m.description}</span>
                {m.requires.length > 0 && <span className="muted">Braucht: {m.requires.map((r) => label.get(r) ?? r).join(', ')}</span>}
              </span>
            </label>
          </li>
        ))}
      </ul>
      <p className="muted pkg-note">Immer an: Kontakte, Projekte und Aufgaben, Mitarbeiter, Produkte, Angebote, Aufträge und Rechnungen, Einstellungen.</p>
    </div>
  );
}
