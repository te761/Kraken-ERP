import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FormEvent, lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { BadgeCheck, BookOpen, ChevronRight, FileText, Send, GraduationCap, Pencil, ShieldAlert, Workflow } from 'lucide-react';
import { api, openPdf } from '../api';
import { PageHead } from '../components/PageHead';
import { RichView } from '../components/RichView';

const BpmnPreview = lazy(() => import('./ProcessDiagram').then((m) => ({ default: m.BpmnPreview })));

/** Prozesslandkarte: Führung oben, Kernprozesse als Kette vom Kunden zum Kunden, Unterstützung unten */
interface Proc {
  id: number;
  name: string;
  kind: 'management' | 'core' | 'support';
  purpose: string | null;
  owner: string | null;
  released: boolean;
  documents: number;
  children: { id: number; name: string }[];
}

const BANDS: { kind: Proc['kind']; title: string; hint: string }[] = [
  { kind: 'management', title: 'Führungsprozesse', hint: 'geben Richtung und Rahmen vor' },
  { kind: 'core', title: 'Kernprozesse', hint: 'schaffen den Wert für die Kunden' },
  { kind: 'support', title: 'Unterstützungsprozesse', hint: 'halten den Betrieb am Laufen' },
];

function Card({ p, chevron }: { p: Proc; chevron?: boolean }) {
  return (
    <Link to={`/qm/prozesse/${p.id}`} className={`pm-card${chevron ? ' chevron' : ''}`}>
      <strong>{p.name}</strong>
      {!p.released && <span className="rel-pill draft">Entwurf</span>}
      {p.owner && <small>{p.owner}</small>}
      {!!p.children.length && (
        <span className="pm-subs">
          {p.children.map((c) => (
            <span key={c.id}>{c.name}</span>
          ))}
        </span>
      )}
      {p.documents > 0 && (
        <small className="pm-docs">
          <BookOpen size={12} aria-hidden /> {p.documents} Dokument{p.documents === 1 ? '' : 'e'}
        </small>
      )}
    </Link>
  );
}

export function ProcessMap() {
  const q = useQuery({ queryKey: ['qm-processes'], queryFn: () => api<{ canEdit: boolean; processes: Proc[] }>('/qm/processes') });
  const ps = q.data?.processes ?? [];
  return (
    <div className="page pm">
      <PageHead app="Qualität" icon="flow" title="Prozesslandkarte" sub="Wie das Unternehmen arbeitet – mit den gültigen Dokumenten und Schulungen je Prozess" crumbs={[{ label: 'Prozesslandkarte' }]}>
        {q.data?.canEdit && (
          <Link className="btn" to="/m/qm_process">
            <Pencil size={16} aria-hidden /> Prozesse bearbeiten
          </Link>
        )}
      </PageHead>
      {q.isError && <p className="banner error">{(q.error as Error).message}</p>}
      {q.data && !ps.length && <p className="muted">Noch keine Prozesse beschrieben.{q.data.canEdit ? ' Legen Sie unter „Prozesse bearbeiten“ die ersten an.' : ''}</p>}
      {!!ps.length && (
        <div className="pm-map">
          {BANDS.map((b) => {
            const list = ps.filter((p) => p.kind === b.kind);
            return (
              <section key={b.kind} className={`pm-band ${b.kind}`} aria-label={b.title}>
                <header>
                  <h2>{b.title}</h2>
                  <span>{b.hint}</span>
                </header>
                {b.kind === 'core' ? (
                  <div className="pm-chain">
                    <span className="pm-edge">Anforderungen der Kunden</span>
                    <ol>
                      {list.map((p) => (
                        <li key={p.id}>
                          <Card p={p} chevron />
                        </li>
                      ))}
                    </ol>
                    <span className="pm-edge">Zufriedene Kunden</span>
                  </div>
                ) : (
                  <ul className="pm-row">
                    {list.map((p) => (
                      <li key={p.id}>
                        <Card p={p} />
                      </li>
                    ))}
                    {!list.length && <li className="muted">–</li>}
                  </ul>
                )}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}

interface Detail {
  id: number;
  name: string;
  kind: Proc['kind'];
  purpose: string | null;
  description: string | null;
  inputs: string | null;
  outputs: string | null;
  kpis: string | null;
  hasDiagram: boolean;
  /** verknüpfte Automatisierungen (Feld am Prozess); nur mit Leserecht auf Automatisierungen */
  automations: { id: number; name: string; enabled: boolean }[];
  canSeeAutomations: boolean;
  owner: string | null;
  department: string | null;
  parent: { id: number; name: string } | null;
  children: { id: number; name: string; purpose: string | null }[];
  documents: { id: number; number: string; title: string }[];
  courses: { id: number; title: string; kind: string }[];
  assessments: { id: number; number: string; title: string; kind: string; maxRisk: number | null }[];
  canEdit: boolean;
  stand: 'freigegeben' | 'arbeitsstand' | 'nicht_freigegeben';
  release: Release;
}
interface Release {
  state: 'never' | 'draft' | 'review' | 'approval' | 'rejected' | 'released' | 'changed' | 'withdrawn';
  documentId: number | null;
  documentNumber: string | null;
  released: { versionId: number; revision: number; validFrom: string | null; approvedBy: string | null } | null;
  open: { versionId: number; revision: number; state: string; reviewer: string | null; approver: string | null; comment: string | null } | null;
  nextReview: string | null;
}
const de = (d: string | null | undefined) => (d ? new Date(d.length === 10 ? `${d}T12:00:00Z` : d).toLocaleDateString('de-DE', { timeZone: 'Europe/Berlin' }) : '');
const KIND_DE = { management: 'Führungsprozess', core: 'Kernprozess', support: 'Unterstützungsprozess' };
const LEVEL = (r: number | null) => (r == null ? null : r <= 4 ? ['low', 'gering'] : r <= 9 ? ['medium', 'mittel'] : r <= 15 ? ['high', 'hoch'] : ['critical', 'sehr hoch']);

const REL_TEXT: Record<Release['state'], string> = {
  never: 'Noch nie freigegeben',
  draft: 'Fassung in Arbeit',
  review: 'In Prüfung',
  approval: 'Wartet auf Freigabe',
  rejected: 'Zurückgewiesen',
  released: 'Freigegeben',
  changed: 'Geändert seit der Freigabe',
  withdrawn: 'Außer Kraft gesetzt',
};

function ReleaseDialog({ id, first, onClose, onDone }: { id: number; first: boolean; onClose: () => void; onDone: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const info = useQuery({ queryKey: ['qm-release', id], queryFn: () => api<{ candidates: { id: number; name: string }[] }>(`/qm/processes/${id}/release`) });
  const [reviewerId, setReviewerId] = useState('');
  const [approverId, setApproverId] = useState('');
  const [changeReason, setChangeReason] = useState('');
  const [validFrom, setValidFrom] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => ref.current?.showModal(), []);
  const people = info.data?.candidates ?? [];
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr('');
    try {
      await api(`/qm/processes/${id}/release`, { method: 'POST', body: { reviewerId: reviewerId || null, approverId: approverId || null, changeReason, validFrom: validFrom || null } });
      ref.current?.close();
      onDone();
    } catch (e2) {
      setErr((e2 as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <dialog ref={ref} className="dlg" onClose={onClose}>
      <form onSubmit={submit} noValidate>
        <h2 className="dlg-title">Zur Prüfung und Freigabe einreichen</h2>
        <p className="muted">Der aktuelle Stand (Beschreibung und Diagramm) wird als PDF festgehalten und als neue Fassung des QM-Dokuments geprüft und freigegeben. Bis dahin sehen alle ohne Änderungsrecht die bisher gültige Fassung.</p>
        <div className="field">
          <label htmlFor="rel-reviewer">Prüft (optional)</label>
          <select id="rel-reviewer" value={reviewerId} onChange={(e) => setReviewerId(e.target.value)}>
            <option value="">Keine Prüfung, gleich zur Freigabe</option>
            {people.map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="rel-approver">Gibt frei</label>
          <select id="rel-approver" value={approverId} onChange={(e) => setApproverId(e.target.value)} required>
            <option value="">– bitte wählen –</option>
            {people.map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="rel-reason">Änderungsgrund{first ? ' (optional)' : ''}</label>
          <textarea id="rel-reason" rows={3} value={changeReason} onChange={(e) => setChangeReason(e.target.value)} placeholder={first ? 'z. B. Erstfassung' : 'Was hat sich geändert und warum?'} />
        </div>
        <div className="field">
          <label htmlFor="rel-from">Gültig ab (optional)</label>
          <input id="rel-from" type="date" value={validFrom} onChange={(e) => setValidFrom(e.target.value)} />
        </div>
        {err && <p className="form-error" role="alert">{err}</p>}
        <div className="dlg-actions">
          <button type="button" className="btn" onClick={() => ref.current?.close()}>Abbrechen</button>
          <button className="btn primary" disabled={busy}>{busy ? 'Bitte warten …' : 'Einreichen'}</button>
        </div>
      </form>
    </dialog>
  );
}

function ReleaseBox({ p, onSubmit, stand, setStand }: { p: Detail; onSubmit: () => void; stand: string; setStand: (s: string) => void }) {
  const r = p.release;
  const canSubmit = p.canEdit && !['review', 'approval'].includes(r.state) && r.state !== 'released';
  return (
    <section>
      <h3>
        <BadgeCheck size={16} aria-hidden /> Prüfung und Freigabe
      </h3>
      <p>
        <span className={`rel-pill ${r.state}`}>{REL_TEXT[r.state]}</span>
        {r.released && <span className="muted"> Fassung {r.released.revision}</span>}
      </p>
      {r.state === 'released' && r.released && (
        <p className="muted">
          Gültig seit {de(r.released.validFrom)}, freigegeben von {r.released.approvedBy ?? '–'}.{r.nextReview ? ` Nächste Prüfung ${de(r.nextReview)}.` : ''}
        </p>
      )}
      {r.state === 'changed' && <p className="muted">Der Arbeitsstand weicht von der gültigen Fassung {r.released?.revision} ab. Alle ohne Änderungsrecht sehen weiter die gültige Fassung.</p>}
      {r.state === 'never' && <p className="muted">Noch keine freigegebene Fassung{p.canEdit && ' – es wird der Arbeitsstand gezeigt'}.</p>}
      {r.open && r.state === 'review' && <p className="muted">Fassung {r.open.revision} wird von {r.open.reviewer} geprüft, danach gibt {r.open.approver} frei.</p>}
      {r.open && r.state === 'approval' && <p className="muted">Fassung {r.open.revision} ist geprüft; {r.open.approver} gibt frei.</p>}
      {r.state === 'rejected' && r.open?.comment && <p className="muted">Rückmeldung: „{r.open.comment}“</p>}
      {r.documentId && (
        <p>
          <Link to={`/qm/${r.documentId}`}>QM-Dokument {r.documentNumber}</Link>
        </p>
      )}
      {p.canEdit && r.released && (
        <div className="rel-switch" role="group" aria-label="Welcher Stand wird gezeigt">
          <button className={`btn${stand === 'arbeitsstand' || (!stand && p.stand === 'arbeitsstand') ? ' primary' : ''}`} onClick={() => setStand('arbeitsstand')}>Arbeitsstand</button>
          <button className={`btn${p.stand === 'freigegeben' ? ' primary' : ''}`} onClick={() => setStand('freigegeben')}>Gültige Fassung</button>
        </div>
      )}
      {canSubmit && (
        <p>
          <button className="btn primary" onClick={onSubmit}>
            <Send size={16} aria-hidden /> {r.state === 'rejected' ? 'Überarbeitet erneut einreichen' : 'Zur Prüfung und Freigabe einreichen'}
          </button>
        </p>
      )}
    </section>
  );
}

export function ProcessView() {
  const { id } = useParams();
  const qc = useQueryClient();
  const [stand, setStand] = useState('');
  const [releasing, setReleasing] = useState(false);
  const q = useQuery({ queryKey: ['qm-process', id, stand], queryFn: () => api<Detail>(`/qm/processes/${id}${stand ? `?stand=${stand}` : ''}`) });
  const p = q.data;
  const bpmn = useQuery({ queryKey: ['qm-bpmn', id, p?.stand], queryFn: () => api<{ xml: string | null }>(`/qm/processes/${id}/bpmn?stand=${p?.stand}`), enabled: !!p?.hasDiagram, refetchOnWindowFocus: false });
  const [pdfErr, setPdfErr] = useState('');
  return (
    <div className="page pm-detail">
      <PageHead
        app="Qualität"
        icon="flow"
        title={p?.name ?? 'Prozess'}
        sub={p ? [KIND_DE[p.kind], p.owner && `verantwortlich: ${p.owner}`, p.department].filter(Boolean).join(' · ') : undefined}
        crumbs={[{ label: 'Prozesslandkarte', to: '/qm/prozesse' }, ...(p?.parent ? [{ label: p.parent.name, to: `/qm/prozesse/${p.parent.id}` }] : []), { label: p?.name ?? '…' }]}
      >
        {p && (
          <button className="btn" onClick={() => openPdf(`/qm/processes/${p.id}/pdf?stand=${p.canEdit ? 'freigegeben' : ''}`).catch((e: Error) => setPdfErr(e.message))} title="Prozessbeschreibung mit Ablaufdiagramm als PDF – die freigegebene Fassung, wenn es eine gibt">
            <FileText size={16} aria-hidden /> PDF
          </button>
        )}
        {p?.canEdit && (
          <button className="btn" onClick={() => openPdf(`/qm/processes/${p.id}/pdf?stand=arbeitsstand`).catch((e: Error) => setPdfErr(e.message))} title="Aktueller Stand mit Hinweis „nicht freigegeben“">
            <FileText size={16} aria-hidden /> PDF Arbeitsstand
          </button>
        )}
        {p && (p.hasDiagram || p.canEdit) && (
          <Link className="btn" to={`/qm/prozesse/${p.id}/ablauf`}>
            <Workflow size={16} aria-hidden /> {p.canEdit ? (p.hasDiagram ? 'Ablauf bearbeiten' : 'Ablauf zeichnen') : 'Ablauf'}
          </Link>
        )}
        {p?.canEdit && (
          <Link className="btn" to={`/m/qm_process/${p.id}`}>
            <Pencil size={16} aria-hidden /> Bearbeiten
          </Link>
        )}
      </PageHead>
      {q.isError && <p className="banner error">{(q.error as Error).message}</p>}
      {pdfErr && <p className="banner error">{pdfErr}</p>}
      {p?.canEdit && p.stand === 'freigegeben' && <p className="banner">Sie sehen die gültige, freigegebene Fassung. Änderungen machen Sie im Arbeitsstand.</p>}
      {p && !p.canEdit && p.release.state !== 'never' && p.stand === 'arbeitsstand' && <p className="banner">Diese Beschreibung ist noch nicht freigegeben (Arbeitsstand).</p>}
      {p && p.stand === 'nicht_freigegeben' && <p className="banner">Dieser Prozess ist noch nicht freigegeben – die Beschreibung erscheint hier nach der Freigabe.</p>}
      {p && (
        <div className="pm-grid">
          <article className="pm-main">
            {p.purpose && <p className="pm-purpose">{p.purpose}</p>}
            {(p.inputs || p.outputs) && (
              <div className="pm-io">
                <div>
                  <h3>Eingaben</h3>
                  <p>{p.inputs || '–'}</p>
                </div>
                <ChevronRight size={22} aria-hidden />
                <div>
                  <h3>Ergebnisse</h3>
                  <p>{p.outputs || '–'}</p>
                </div>
              </div>
            )}
            {p.hasDiagram && bpmn.data?.xml && (
              <>
                <h3>Ablaufdiagramm (BPMN)</h3>
                <Suspense fallback={<p className="muted">Diagramm wird geladen …</p>}>
                  <BpmnPreview xml={bpmn.data.xml} />
                </Suspense>
                <p>
                  <Link to={`/qm/prozesse/${p.id}/ablauf`}>Groß ansehen{p.canEdit ? ' oder bearbeiten' : ''}</Link>
                </p>
              </>
            )}
            {p.description && (
              <>
                <h3>Ablauf</h3>
                <RichView html={p.description} />
              </>
            )}
            {p.kpis && (
              <>
                <h3>Kennzahlen</h3>
                <p className="pre">{p.kpis}</p>
              </>
            )}
            {!!p.children.length && (
              <>
                <h3>Teilprozesse</h3>
                <ul className="pm-list">
                  {p.children.map((c) => (
                    <li key={c.id}>
                      <Link to={`/qm/prozesse/${c.id}`}>{c.name}</Link>
                      {c.purpose && <small className="muted">{c.purpose}</small>}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </article>
          <aside className="pm-side">
            <ReleaseBox p={p} onSubmit={() => setReleasing(true)} stand={stand} setStand={setStand} />
            <section>
              <h3>
                <BookOpen size={16} aria-hidden /> Dokumente
              </h3>
              {p.documents.length ? (
                <ul className="pm-list">
                  {p.documents.map((d) => (
                    <li key={d.id}>
                      <Link to={`/qm/${d.id}`}>
                        {d.number} {d.title}
                      </Link>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted">Keine gültigen Dokumente verknüpft.</p>
              )}
            </section>
            <section>
              <h3>
                <GraduationCap size={16} aria-hidden /> Schulungen
              </h3>
              {p.courses.length ? (
                <ul className="pm-list">
                  {p.courses.map((c) => (
                    <li key={c.id}>{['online', 'scorm'].includes(c.kind) ? <Link to={`/schulungen/kurs/${c.id}`}>{c.title}</Link> : c.title}</li>
                  ))}
                </ul>
              ) : (
                <p className="muted">Keine Schulungen verknüpft.</p>
              )}
            </section>
            {!!p.assessments.length && (
              <section>
                <h3>
                  <ShieldAlert size={16} aria-hidden /> Gefährdungen und Risiken
                </h3>
                <ul className="pm-list">
                  {p.assessments.map((a) => {
                    const lv = LEVEL(a.maxRisk);
                    return (
                      <li key={a.id}>
                        <Link to={`/m/qm_assessment/${a.id}`}>
                          {a.number} {a.title}
                        </Link>
                        {lv && <span className={`risk-pill ${lv[0]}`}>höchstes Risiko {lv[1]}</span>}
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}
            {p.automations.length > 0 && (
              <section>
                <h3>
                  <Workflow size={16} aria-hidden /> Automatisiert
                </h3>
                <ul>
                  {p.automations.map((a) => (
                    <li key={a.id}>
                      {p.canSeeAutomations ? <Link to={`/m/automation/${a.id}`}>{a.name}</Link> : a.name}
                      {!a.enabled && <span className="muted"> (ausgeschaltet)</span>}
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </aside>
        </div>
      )}
      {releasing && p && (
        <ReleaseDialog
          id={p.id}
          first={!p.release.documentId}
          onClose={() => setReleasing(false)}
          onDone={() => {
            setReleasing(false);
            void qc.invalidateQueries({ queryKey: ['qm-process', id] });
            void qc.invalidateQueries({ queryKey: ['qm-release', id] });
          }}
        />
      )}
    </div>
  );
}
