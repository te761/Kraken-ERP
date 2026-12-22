import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { api, AttachmentMeta, fileToUpload, fileUrl } from '../api';
import { dropFailed, QueuedChange, queueList } from '../offline';

/** Fotos und Dateien am Datensatz. Fotos werden vor dem Hochladen verkleinert. */
const DEFAULT_ACCEPT = 'image/*,application/pdf,.xml,application/xml,text/xml,.x81,.x82,.x83,.x84,.x85,.x86';

/** `accept` = Dateiauswahl des Modells ('' = jede Datei, z. B. DATANORM.001) */
export function Attachments({ model, id, canWrite, accept }: { model: string; id: number; canWrite: boolean; accept?: string }) {
  const qc = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const key = ['attachments', model, id];
  const { data = [], isPending } = useQuery({ queryKey: key, queryFn: () => api<AttachmentMeta[]>(`/models/${model}/${id}/attachments`) });

  // ohne Netz aufgenommen: schon zeigen, wird übertragen, sobald wieder Netz da ist
  const [waiting, setWaiting] = useState<QueuedChange[]>([]);
  useEffect(() => {
    const read = () => void queueList().then((q) => setWaiting(q.filter((c) => !c.error && c.path === `/models/${model}/${id}/attachments`)));
    read();
    window.addEventListener('kraken:queue', read);
    return () => window.removeEventListener('kraken:queue', read);
  }, [model, id]);

  async function upload(files: FileList | null) {
    if (!files?.length) return;
    setBusy(true);
    setError('');
    try {
      for (const f of Array.from(files)) {
        await api(`/models/${model}/${id}/attachments`, { method: 'POST', body: await fileToUpload(f) });
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      // auch wenn eine Datei scheitert: die davor sind schon hochgeladen
      qc.invalidateQueries({ queryKey: key });
      qc.invalidateQueries({ queryKey: ['history', model, id] });
      setBusy(false);
      if (input.current) input.current.value = '';
    }
  }

  async function remove(a: AttachmentMeta) {
    if (!confirm(`„${a.name}“ löschen?`)) return;
    try {
      await api(`/attachments/${a.id}`, { method: 'DELETE' });
      qc.invalidateQueries({ queryKey: key });
      qc.invalidateQueries({ queryKey: ['history', model, id] });
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <section className="files" aria-label="Fotos und Dateien">
      <div className="files-head">
        <h2>Fotos und Dateien</h2>
        {canWrite && (
          <>
            <input
              ref={input}
              type="file"
              accept={(accept ?? DEFAULT_ACCEPT) || undefined}
              multiple
              hidden
              onChange={(e) => upload(e.target.files)}
            />
            <button type="button" className="btn small" disabled={busy} onClick={() => input.current?.click()}>
              {busy ? 'Lädt hoch …' : 'Foto oder Datei hinzufügen'}
            </button>
          </>
        )}
      </div>
      {error && <p className="field-error" role="alert">{error}</p>}
      {isPending ? <p className="muted">Lädt …</p> : !data.length && !waiting.length && <p className="muted">Noch keine Fotos oder Dateien.</p>}
      <ul className="files-grid">
        {data.map((a) => (
          <li key={a.id}>
            <FileTile a={a} />
            {canWrite && a.purpose !== 'signature' && (
              <button type="button" className="files-del" aria-label={`${a.name} löschen`} onClick={() => remove(a)}>
                ×
              </button>
            )}
          </li>
        ))}
        {waiting.map((c) => {
          const f = c.body as { name: string; mimeType: string; data: string };
          return (
            <li key={`w${c.id}`}>
              <div className="file-tile is-waiting">
                {f.mimeType.startsWith('image/') ? <img src={`data:${f.mimeType};base64,${f.data}`} alt={f.name} /> : <span className="file-ext">{f.name.split('.').pop()?.toUpperCase()}</span>}
                <span className="file-name">{f.name}</span>
                <span className="file-wait">wartet auf Netz</span>
              </div>
              <button type="button" className="files-del" aria-label={`${f.name} löschen`} onClick={() => confirm(`„${f.name}“ löschen?`) && void dropFailed(c.id!)}>
                ×
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function FileTile({ a }: { a: AttachmentMeta }) {
  const [src, setSrc] = useState<string | null>(null);
  const isImage = a.mimeType.startsWith('image/');
  useEffect(() => {
    if (!isImage) return;
    let url: string | null = null;
    fileUrl(`/attachments/${a.id}`)
      .then((u) => setSrc((url = u)))
      .catch(() => undefined);
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [a.id, isImage]);
  // XML (XRechnung/ZUGFeRD): lesbare Ansicht öffnen; ist es keine E-Rechnung, die Datei herunterladen.
  // SEPA-Dateien der Lastschrift- und Zahlungsläufe und GAEB-Leistungsverzeichnisse sind XML, aber keine E-Rechnung: gleich herunterladen
  const gaeb = a.purpose === 'gaeb' || /\.x8\d$/i.test(a.name);
  const isXml = /\.xml$/i.test(a.name) || /xml/.test(a.mimeType) || gaeb;
  const sepa = a.purpose === 'sepa';
  const einvoice = isXml && !sepa && !gaeb;
  const [viewError, setViewError] = useState('');
  const open = async () => {
    setViewError('');
    if (sepa || gaeb) return download();
    if (einvoice) {
      try {
        window.open(await fileUrl(`/attachments/${a.id}/view`), '_blank');
        return;
      } catch {
        setViewError('Keine E-Rechnung – Datei wird heruntergeladen');
      }
    }
    window.open(await fileUrl(`/attachments/${a.id}`), '_blank');
  };
  const download = async () => {
    const link = document.createElement('a');
    link.href = await fileUrl(`/attachments/${a.id}`);
    link.download = a.name;
    link.click();
  };
  return (
    <>
      <button
        type="button"
        className={`file-tile${a.purpose === 'signature' ? ' sig-tile' : ''}${isXml ? ' einvoice-tile' : ''}`}
        onClick={open}
        title={einvoice ? `${a.name} – Ansicht öffnen` : sepa || gaeb ? `${a.name} – herunterladen` : a.name}
      >
        {isImage ? (
          src ? <img src={src} alt={a.name} /> : <span className="file-ph" />
        ) : (
          <span className="file-ext">{sepa ? 'SEPA-Datei' : gaeb ? 'GAEB-Datei' : isXml ? 'E-Rechnung' : a.name.split('.').pop()?.toUpperCase()}</span>
        )}
        <span className="file-name">{a.purpose === 'signature' ? 'Unterschrift' : a.name}</span>
      </button>
      {isXml && (
        <button type="button" className="link-btn file-xml" onClick={download}>
          XML herunterladen
        </button>
      )}
      {viewError && <span className="field-error">{viewError}</span>}
    </>
  );
}
