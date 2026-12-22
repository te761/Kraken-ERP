import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, download } from '../api';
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
  ['areas', 'eigener Bereich', 'eigene Bereiche'],
  ['businessAreas', 'Geschäftsbereich', 'Geschäftsbereiche'],
  ['projectTemplates', 'Projektvorlage', 'Projektvorlagen'],
  ['formTemplates', 'Formular', 'Formulare'],
  ['customFields', 'eigenes Feld', 'eigene Felder'],
  ['deviceKinds', 'Geräte-Art', 'Geräte-Arten'],
  ['taxNotes', 'Steuerhinweis', 'Steuerhinweise'],
  ['terms', 'eigene Bezeichnung', 'eigene Bezeichnungen'],
  ['ticketCategories', 'Ticketkategorie', 'Ticketkategorien'],
  ['documents', 'Dokumentvorlage', 'Dokumentvorlagen'],
  ['automations', 'Automatisierung (ausgeschaltet)', 'Automatisierungen (ausgeschaltet)'],
  ['views', 'angepasster Bereich (Formular, Liste)', 'angepasste Bereiche (Formular, Liste)'],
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
  const [exportName, setExportName] = useState('Eigene Einrichtung');
  const [fileError, setFileError] = useState<string | null>(null);
  const upload = useMutation({
    mutationFn: (pkg: unknown) => api<{ message: string }>('/packages/upload', { method: 'POST', body: pkg }),
    onSuccess: (r) => {
      setDone(r.message);
      void qc.invalidateQueries();
    },
  });
  async function pick(file: File | undefined) {
    setFileError(null);
    if (!file) return;
    try {
      upload.mutate(JSON.parse(await file.text()));
    } catch {
      setFileError(`${file.name} ist keine Paketdatei (JSON)`);
    }
  }
  const slug = exportName.toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'eigene-einrichtung';

  return (
    <div className="page packages">
      <PageHead icon="box" app="Einstellungen" title="Vorlagenpakete" sub="Inhalte für Ihre Branche – Kraken selbst bleibt neutral" crumbs={[{ label: 'Einstellungen' }, { label: 'Vorlagenpakete' }]} />
      {error && <p className="banner error">{(error as Error).message}</p>}
      {install.error && <p className="banner error">{(install.error as Error).message}</p>}
      {upload.error && <p className="banner error">{(upload.error as Error).message}</p>}
      {fileError && <p className="banner error">{fileError}</p>}
      {done && <p className="banner ok" role="status">{done}</p>}
      <section className="pkg pkg-own">
        <div className="pkg-head">
          <h2>Eigene Einrichtung</h2>
        </div>
        <p>
          Eigene Bereiche und Felder, eigene Bezeichnungen, angepasste Formulare und Listen, Automatisierungen, Geschäftsbereiche, Projekt- und Formularvorlagen, Geräte-Arten,
          Steuerhinweise und Ticketkategorien als Paketdatei – zum
          Sichern oder um sie in einem anderen Kraken (z. B. vom Test- ins Livesystem) zu installieren. Geschäftsdaten wie Kunden oder Rechnungen sind nicht enthalten.
        </p>
        <div className="pkg-own-row">
          <label>
            Name des Pakets
            <input value={exportName} onChange={(e) => setExportName(e.target.value)} maxLength={120} />
          </label>
          <button type="button" className="btn" onClick={() => void download(`/packages/export?code=${encodeURIComponent(slug)}&name=${encodeURIComponent(exportName)}`)}>
            Exportieren
          </button>
          <label className="btn">
            {upload.isPending ? 'Wird installiert …' : 'Paketdatei installieren …'}
            <input type="file" accept="application/json,.json" hidden onChange={(e) => void pick(e.target.files?.[0]).finally(() => (e.target.value = ''))} />
          </label>
        </div>
      </section>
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
