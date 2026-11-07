import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../api';
import { PageHead } from '../components/PageHead';

/**
 * Vorlagenpakete: Inhalte für eine Branche oder Arbeitsweise (Geschäftsbereiche, Projektvorlagen, Formulare,
 * eigene Felder …). Kraken bringt selbst keine Branchen-Inhalte mit – installiert wird, was der Betrieb braucht.
 */
interface Pkg {
  code: string;
  name: string;
  description: string;
  version: number;
  requires: string[];
  installed: boolean;
  installedAt: string | null;
  contents: Record<string, number>;
}

const PARTS: [string, string, string][] = [
  ['businessAreas', 'Geschäftsbereich', 'Geschäftsbereiche'],
  ['projectTemplates', 'Projektvorlage', 'Projektvorlagen'],
  ['formTemplates', 'Formular', 'Formulare'],
  ['customFields', 'eigenes Feld', 'eigene Felder'],
  ['deviceKinds', 'Geräte-Art', 'Geräte-Arten'],
  ['taxNotes', 'Steuerhinweis', 'Steuerhinweise'],
];

export function Packages() {
  const qc = useQueryClient();
  const { data, error } = useQuery({ queryKey: ['packages'], queryFn: () => api<Pkg[]>('/packages') });
  const [done, setDone] = useState<string | null>(null);
  const install = useMutation({
    mutationFn: (code: string) => api<{ message: string }>(`/packages/${code}/install`, { method: 'POST' }),
    onSuccess: (r) => {
      setDone(r.message);
      void qc.invalidateQueries();
    },
  });
  const names = new Map((data ?? []).map((p) => [p.code, p.name]));

  return (
    <div className="page packages">
      <PageHead icon="box" app="Einstellungen" title="Vorlagenpakete" sub="Inhalte für Ihre Branche – Kraken selbst bleibt neutral" crumbs={[{ label: 'Einstellungen' }, { label: 'Vorlagenpakete' }]} />
      {error && <p className="banner error">{(error as Error).message}</p>}
      {install.error && <p className="banner error">{(install.error as Error).message}</p>}
      {done && <p className="banner ok" role="status">{done}</p>}
      <ul className="pkg-list">
        {(data ?? []).map((p) => {
          const parts = PARTS.filter(([k]) => p.contents[k]).map(([k, one, many]) => `${p.contents[k]} ${p.contents[k] === 1 ? one : many}`);
          return (
            <li key={p.code} className="pkg">
              <div className="pkg-head">
                <h2>{p.name}</h2>
                {p.installed ? (
                  <span className="pkg-state">Installiert{p.installedAt ? ` am ${new Date(p.installedAt).toLocaleDateString('de-DE')}` : ''}</span>
                ) : (
                  <button type="button" className="btn primary" disabled={install.isPending} onClick={() => install.mutate(p.code)}>
                    {install.isPending && install.variables === p.code ? 'Wird installiert …' : 'Installieren'}
                  </button>
                )}
              </div>
              <p>{p.description}</p>
              {parts.length > 0 && <p className="pkg-parts">Enthält {parts.join(', ')}.</p>}
              {p.requires.length > 0 && <p className="muted">Installiert auch: {p.requires.map((r) => names.get(r) ?? r).join(', ')}</p>}
              {p.installed && (
                <button type="button" className="btn small" disabled={install.isPending} onClick={() => install.mutate(p.code)} title="Legt an, was seit der Installation hinzugekommen ist; Vorhandenes bleibt unverändert">
                  Fehlendes ergänzen
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {data && !data.length && <p className="muted">Keine Vorlagenpakete gefunden (Ordner packages).</p>}
      <p className="muted pkg-note">
        Installieren legt nur an, was noch fehlt – vorhandene Einträge mit gleichem Namen oder Kürzel bleiben, wie sie sind. Alles lässt sich danach in den
        Einstellungen ändern oder archivieren.
      </p>
    </div>
  );
}
