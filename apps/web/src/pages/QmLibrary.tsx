import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { CheckCircle2, Download, FileText } from 'lucide-react';
import { api, download, openPdf } from '../api';
import { PageHead } from '../components/PageHead';
import { RichView } from '../components/RichView';
import { formatDate } from '../format';

/**
 * QM-Handbuch für alle: gültige Dokumente suchen, lesen (Text oder PDF), Kenntnisnahme bestätigen.
 * Entwürfe und Freigaben bearbeitet die QM-Rolle unter Qualität › QM-Dokumente.
 */
interface Row {
  id: number;
  number: string;
  title: string;
  type: string;
  typeId: number;
  revision: number;
  validSince: string;
  kind: 'text' | 'file';
  open: boolean;
  chapters: string[];
}
interface Doc {
  id: number;
  number: string;
  title: string;
  purpose: string | null;
  type: string;
  validSince: string;
  nextReview: string | null;
  owner: string | null;
  revision: number;
  kind: 'text' | 'file';
  content: string | null;
  changeReason: string | null;
  pdf: { id: number; name: string } | null;
  original: { id: number; name: string } | null;
  receipt: { dueOn: string; confirmedAt: string | null } | null;
  chapters: { standard: string; code: string; title: string }[];
  history: { id: number; revision: number; state: string; validFrom: string; changeReason: string | null; approvedBy: string | null }[];
}

export function QmLibrary() {
  const [term, setTerm] = useState('');
  const [type, setType] = useState('');
  const q = useQuery({
    queryKey: ['qm-library', term, type],
    queryFn: () => api<{ items: Row[]; types: { id: number; name: string }[] }>(`/qm/library?q=${encodeURIComponent(term)}&type=${type}`),
  });
  const reads = useQuery({ queryKey: ['qm-reads'], queryFn: () => api<{ documentId: number; number: string; title: string; revision: number; dueOn: string }[]>('/qm/my-reads') });
  const groups = new Map<string, Row[]>();
  for (const r of q.data?.items ?? []) groups.set(r.type, [...(groups.get(r.type) ?? []), r]);
  return (
    <div className="page qm-lib">
      <PageHead app="Qualität" icon="book" title="QM-Handbuch" sub="Gültige Anweisungen, Prozessbeschreibungen und Formulare" crumbs={[{ label: 'QM-Handbuch' }]} />
      {!!reads.data?.length && (
        <section className="qm-todo" aria-label="Bitte lesen">
          <h2>Bitte lesen und bestätigen</h2>
          <ul>
            {reads.data.map((r) => (
              <li key={r.documentId}>
                <Link to={`/qm/${r.documentId}`}>
                  <strong>{r.number}</strong> {r.title} <span className="muted">· Fassung {r.revision} · bis {formatDate(r.dueOn)}</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}
      <div className="qm-filter">
        <input type="search" value={term} onChange={(e) => setTerm(e.target.value)} placeholder="Suchen in Nummer, Titel und Text …" aria-label="QM-Handbuch durchsuchen" />
        <select value={type} onChange={(e) => setType(e.target.value)} aria-label="Dokumentart">
          <option value="">Alle Arten</option>
          {q.data?.types.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
      </div>
      {q.isError && <p className="banner error">{(q.error as Error).message}</p>}
      {q.data && !q.data.items.length && <p className="muted">Keine gültigen Dokumente gefunden.</p>}
      {[...groups].map(([name, rows]) => (
        <section key={name} className="qm-group">
          <h2>{name}</h2>
          <ul className="qm-list">
            {rows.map((r) => (
              <li key={r.id}>
                <Link to={`/qm/${r.id}`} className="qm-row">
                  <FileText size={18} aria-hidden />
                  <span className="qm-num">{r.number}</span>
                  <span className="qm-title">{r.title}</span>
                  <span className="muted qm-meta">
                    Fassung {r.revision} · seit {formatDate(r.validSince)}
                  </span>
                  {r.open && <span className="pill tone-warn">bitte lesen</span>}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

export function QmDocumentView() {
  const { id } = useParams();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['qm-doc', id], queryFn: () => api<Doc>(`/qm/documents/${id}`) });
  const confirm = useMutation({
    mutationFn: () => api<{ message: string }>(`/qm/documents/${id}/confirm`, { method: 'POST' }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['qm-doc', id] });
      void qc.invalidateQueries({ queryKey: ['qm-reads'] });
      void qc.invalidateQueries({ queryKey: ['qm-library'] });
    },
  });
  const d = q.data;
  return (
    <div className="page qm-doc">
      <PageHead
        app="Qualität"
        icon="book"
        title={d ? d.title : 'Dokument'}
        sub={d ? `${d.number} · ${d.type} · Fassung ${d.revision} · gültig seit ${formatDate(d.validSince)}` : undefined}
        crumbs={[{ label: 'QM-Handbuch', to: '/qm' }, { label: d?.number ?? '…' }]}
      >
        {d?.pdf && (
          <button type="button" className="btn" onClick={() => void openPdf(`/qm/documents/${d.id}/file`)}>
            <FileText size={16} aria-hidden /> PDF
          </button>
        )}
        {d?.original && (
          <button type="button" className="btn" onClick={() => void download(`/qm/documents/${d.id}/file?kind=original`)}>
            <Download size={16} aria-hidden /> {d.original.name}
          </button>
        )}
      </PageHead>
      {q.isError && <p className="banner error">{(q.error as Error).message}</p>}
      {d && (
        <div className="qm-doc-grid">
          <article className="card qm-body">
            {d.purpose && <p className="qm-purpose">{d.purpose}</p>}
            {d.kind === 'text' ? (
              <RichView html={d.content} />
            ) : (
              <p>
                Dieses Dokument liegt als Datei vor{d.pdf ? ' – „PDF“ oben öffnet die gültige Fassung.' : ` (${d.original?.name ?? 'Datei'}) – bitte oben herunterladen.`}
              </p>
            )}
          </article>
          <aside className="qm-side">
            {d.receipt && (
              <div className={`card qm-receipt${d.receipt.confirmedAt ? ' done' : ''}`}>
                {d.receipt.confirmedAt ? (
                  <p>
                    <CheckCircle2 size={18} aria-hidden /> Gelesen und bestätigt am {formatDate(d.receipt.confirmedAt.slice(0, 10))}
                  </p>
                ) : (
                  <>
                    <p>Bitte lesen und bis {formatDate(d.receipt.dueOn)} bestätigen.</p>
                    <button type="button" className="btn primary wide" disabled={confirm.isPending} onClick={() => confirm.mutate()}>
                      Gelesen und verstanden
                    </button>
                  </>
                )}
              </div>
            )}
            <div className="card">
              <dl className="qm-facts">
                {d.owner && (
                  <>
                    <dt>Verantwortlich</dt>
                    <dd>{d.owner}</dd>
                  </>
                )}
                {d.nextReview && (
                  <>
                    <dt>Nächste Prüfung</dt>
                    <dd>{formatDate(d.nextReview)}</dd>
                  </>
                )}
                {!!d.chapters.length && (
                  <>
                    <dt>Normkapitel</dt>
                    <dd>
                      {d.chapters.map((c) => (
                        <div key={c.standard + c.code}>
                          {c.standard} {c.code} {c.title}
                        </div>
                      ))}
                    </dd>
                  </>
                )}
              </dl>
            </div>
            <div className="card">
              <h3>Änderungen</h3>
              <ol className="qm-history">
                {d.history.map((h) => (
                  <li key={h.id}>
                    <strong>Fassung {h.revision}</strong> <span className="muted">· {formatDate(h.validFrom)}{h.approvedBy ? ` · freigegeben von ${h.approvedBy}` : ''}</span>
                    {h.changeReason && <div>{h.changeReason}</div>}
                  </li>
                ))}
              </ol>
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}
