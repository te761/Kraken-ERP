import { DuplicateHint } from '../components/DuplicateHint';
import { PageHead } from '../components/PageHead';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useBlocker, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ActionMeta, api, ApiError, download, FieldMeta, ListResult, ModelMeta, newRequestId, openPdf, Rec, transferBefore } from '../api';
import { draftDelete, draftGet, draftPut, type FormDraft } from '../offline';
import { ActionDialog } from '../components/ActionDialog';
import { Attachments } from '../components/Attachments';
import { FieldRow } from '../components/Fields';
import { FormDataInput, FormSchema, FormSchemaEditor } from '../components/FormBuilder';
import { AutomationEditor, AutomationSpec } from '../components/AutomationEditor';
import { ApprovalPanel, ApprovalRuleEditor, ApprovalSpec } from '../components/Approvals';
import { Dropdown } from '../components/Layout';
import { type DocumentSpec, PrintDocumentEditor } from '../components/PrintDocumentEditor';
import { PrintLayoutEditor, type PrintSpec } from '../components/PrintLayoutEditor';
import { FormLayout, FormLayoutEditor, ListLayout, ListLayoutEditor } from '../components/ViewEditor';
import { History, One2Many } from '../components/Related';
import { displayName, matches, relativeDay } from '../format';
import { useMeta, useModel, useSession } from '../session';
import { usePhone, useSections } from '../sections';

export function FormView() {
  const { model = '', id: idParam = '' } = useParams();
  const def = useModel(model);
  const { isPending: metaPending } = useMeta();
  if (!def) return <div className="page"><p className="muted">{metaPending ? 'Lädt …' : 'Diesen Bereich gibt es nicht oder Ihnen fehlen die Rechte.'}</p></div>;
  // key: beim Wechsel des Datensatzes Formularzustand zurücksetzen
  return <Form key={`${model}/${idParam}`} def={def} idParam={idParam} />;
}

/** nie auf dem Gerät ablegen */
const NOT_KEPT = new Set(['password', 'secret', 'signature']);
const restoredFmt = new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

function Form({ def, idParam }: { def: ModelMeta; idParam: string }) {
  const { me } = useSession();
  const isNew = idParam === 'new';
  const id = isNew ? null : Number(idParam);
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [params] = useSearchParams();
  const { data: models } = useMeta();
  // „Anpassen“: wer Formulare und Listen einrichten darf
  const viewSetting = useModel('view_setting');
  const adjust = !!viewSetting && (viewSetting.access.create || viewSetting.access.write);

  const { data: record, error: loadError } = useQuery({
    queryKey: ['record', def.name, id],
    queryFn: () => api<Rec>(`/models/${def.name}/${id}`),
    enabled: !isNew,
  });

  const initialDraft = useMemo(() => {
    if (!isNew) return {};
    const d: Record<string, unknown> = {};
    for (const f of def.fields) if (f.default !== undefined) d[f.key] = f.type === 'date' ? relativeDay(f.default) : f.default;
    for (const [k, v] of params) {
      if (!k.startsWith('default.')) continue;
      const f = def.fields.find((x) => x.key === k.slice(8));
      if (f) d[f.key] = ['many2one', 'int'].includes(f.type) ? Number(v) : f.type === 'many2many' ? v.split(',').map(Number) : f.type === 'bool' ? v === 'true' : v;
    }
    return d;
  }, [isNew, def, params]);

  const [draft, setDraft] = useState<Record<string, unknown>>(initialDraft);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const [draftDisplay, setDraftDisplay] = useState<Record<string, unknown>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<{ kind: 'error' | 'ok'; text: string } | null>(null);
  const location = useLocation();
  // Meldung einer Aktion, die hierher weitergeleitet hat (z. B. „Rechnungsentwurf erstellt“)
  useEffect(() => {
    const flash = (location.state as { flash?: string } | null)?.flash;
    setMessage(flash ? { kind: 'ok', text: flash } : null);
  }, [location.key]); // eslint-disable-line react-hooks/exhaustive-deps
  const [dialog, setDialog] = useState<ActionMeta | null>(null);

  // Anzeigenamen für vorbelegte Verknüpfungen (z. B. "Gehört zu" beim Anlegen eines Ansprechpartners) nachladen
  useEffect(() => {
    if (!isNew) return;
    for (const f of def.fields) {
      const v = initialDraft[f.key];
      if (f.type === 'many2many' && Array.isArray(v) && v.length) {
        const shownM2m = models?.find((m) => m.name === f.relation)?.displayField ?? 'name';
        api<ListResult>(`/models/${f.relation}?f.id=${v.join(',')}`)
          .then((r) => setDraftDisplay((d) => ({ ...d, [f.key]: r.items.map((x) => ({ id: x.id, name: String(x[shownM2m] ?? `#${x.id}`) })) })))
          .catch(() => undefined);
        continue;
      }
      if (f.type !== 'many2one' || typeof v !== 'number') continue;
      const shown = models?.find((m) => m.name === f.relation)?.displayField ?? 'name';
      api<Rec>(`/models/${f.relation}/${v}`)
        .then((r) => setDraftDisplay((d) => ({ ...d, [f.key]: r[shown] ?? `#${v}` })))
        .catch(() => undefined);
    }
  }, [isNew, def, initialDraft, models]);

  const values: Record<string, unknown> = { ...(record ?? {}), ...draft };
  const display: Record<string, unknown> = { ...(record?._display ?? {}), ...draftDisplay };
  const dirty = Object.keys(draft).some((k) => isNew || !sameValue(draft[k], record?.[k]));
  const locked = !isNew && !!def.readonlyIf && !!record && matches(def.readonlyIf, record);
  const canEdit = (isNew ? def.access.create : def.access.write) && !locked;

  // eigene Eingaben (Vorbelegungen eines neuen Datensatzes zählen nicht)
  const unsaved = isNew ? Object.keys(draft).some((k) => !sameValue(draft[k], initialDraft[k])) : dirty;
  // nach dem Speichern bzw. Löschen geht es ohne Nachfrage weiter
  const leaving = useRef(false);
  /*
   * Entwurf auf dem Gerät: Nicht gespeicherte Eingaben überstehen Neuladen, Absturz und leeren Akku. Kennwörter und
   * Unterschriften werden dabei nie abgelegt. Gelöscht wird er beim Speichern, Verwerfen und bewussten Verlassen.
   */
  const draftKey = useMemo(() => {
    const preset = [...params].filter(([k]) => k.startsWith('default.')).map(([k, v]) => `${k}=${v}`).sort().join('&');
    return `/models/${def.name}/${idParam}${isNew && preset ? `?${preset}` : ''}`;
  }, [def.name, idParam, isNew, params]);
  const [restored, setRestored] = useState<{ at: string; outdated: boolean } | null>(null);
  const [draftReady, setDraftReady] = useState(false);
  /** Anlegen schon geschickt, aber keine Antwort: Nummer und Inhalt des ersten Versuchs */
  const attempt = useRef<FormDraft['attempt']>(undefined);
  const loaded = isNew || !!record;
  useEffect(() => {
    if (!loaded) return;
    let gone = false;
    void draftGet(draftKey).then((d) => {
      if (gone) return;
      const known = new Set(def.fields.filter((f) => !f.readonly && !NOT_KEPT.has(f.type)).map((f) => f.key));
      const kept = Object.entries(d?.draft ?? {}).filter(([k, v]) => known.has(k) && !sameValue(v, isNew ? initialDraft[k] : record?.[k]));
      if (d && kept.length && canEdit) {
        // schon Eingetipptes geht vor
        setDraft((cur) => ({ ...cur, ...Object.fromEntries(kept.filter(([k]) => !(k in cur) || sameValue(cur[k], initialDraft[k]))) }));
        setDraftDisplay((cur) => ({ ...d.display, ...cur }));
        attempt.current = d.attempt;
        setRestored({ at: d.at, outdated: !isNew && !!d.updatedAt && d.updatedAt !== record?.updatedAt });
      }
      setDraftReady(true);
    });
    return () => {
      gone = true;
    };
  }, [draftKey, loaded]); // eslint-disable-line react-hooks/exhaustive-deps

  const keepDraft = () => {
    const keep = Object.fromEntries(Object.entries(draftRef.current).filter(([k]) => !NOT_KEPT.has(def.fields.find((f) => f.key === k)?.type ?? '')));
    return draftPut(draftKey, { draft: keep, display: draftDisplay, at: new Date().toISOString(), updatedAt: record?.updatedAt as string | undefined, attempt: attempt.current });
  };
  useEffect(() => {
    if (!draftReady || leaving.current) return;
    if (!unsaved) {
      setRestored(null);
      void draftDelete(draftKey);
      return;
    }
    const t = window.setTimeout(() => !leaving.current && void keepDraft(), 400);
    return () => window.clearTimeout(t);
  }, [draftReady, unsaved, draft, draftDisplay, draftKey]); // eslint-disable-line react-hooks/exhaustive-deps

  /** angelegt, gelöscht oder bewusst verlassen: den Entwurf nicht behalten */
  const leave = () => {
    leaving.current = true;
    void draftDelete(draftKey);
  };

  /** Anlegen; nach einer verlorenen Antwort mit derselben Nummer – inzwischen Geändertes kommt dann als Änderung hinterher */
  async function create(body: Record<string, unknown>): Promise<Rec> {
    const first = attempt.current;
    attempt.current = first ?? { id: newRequestId(), body };
    await keepDraft();
    let rec: Rec;
    try {
      rec = await api<Rec>(`/models/${def.name}`, { method: 'POST', body, requestId: attempt.current.id });
    } catch (err) {
      // abgelehnt: es gibt nichts, was der Server schon hätte
      if ((err as ApiError).status >= 400 && (err as ApiError).status < 500) attempt.current = undefined;
      throw err;
    }
    const later = first ? [...new Set([...Object.keys(first.body), ...Object.keys(body)])].filter((k) => !sameValue(first.body[k], body[k])) : [];
    if (!later.length) return rec;
    return api<Rec>(`/models/${def.name}/${rec.id}`, { method: 'PATCH', body: Object.fromEntries(later.map((k) => [k, body[k] ?? null])) });
  }

  const blocker = useBlocker(({ currentLocation, nextLocation }) => unsaved && !leaving.current && currentLocation.pathname !== nextLocation.pathname);
  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    if (window.confirm('Die Eingaben sind noch nicht gespeichert. Seite trotzdem verlassen?')) {
      leave();
      blocker.proceed();
    }
    else blocker.reset();
  }, [blocker]);

  useEffect(() => {
    if (!unsaved) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [unsaved]);

  const save = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      isNew
        ? create(body)
        : api<Rec>(`/models/${def.name}/${id}`, { method: 'PATCH', body }),
    onSuccess: (rec, body) => {
      qc.setQueryData(['record', def.name, rec.id], rec);
      qc.invalidateQueries({ queryKey: ['list'] });
      qc.invalidateQueries({ queryKey: ['count'] });
      qc.invalidateQueries({ queryKey: ['history', def.name, rec.id] });
      // Änderung nach einer Freigabe macht sie ungültig
      qc.invalidateQueries({ queryKey: ['approvals', def.name, rec.id] });
      if (def.reloadsMeta) qc.invalidateQueries({ queryKey: ['meta'] });
      if (def.reloadsMeta) qc.invalidateQueries({ queryKey: ['viewbase'] });
      // Was während des Speicherns weiter eingegeben wurde, bleibt stehen (nur Gesendetes und Unverändertes verwerfen)
      setDraft((d) => Object.fromEntries(Object.entries(d).filter(([k, v]) => !(k in body && sameValue(v, body[k])) && !sameValue(v, rec[k]))));
      // Namen gewählter Verknüpfungen nur für diese weiter gebraucht
      setDraftDisplay((d) => Object.fromEntries(Object.entries(d).filter(([k]) => k in draftRef.current && !(k in body && sameValue(draftRef.current[k], body[k])))));
      setFieldErrors({});
      if (isNew) {
        leave();
        navigate(`/m/${def.name}/${rec.id}`, { replace: true, state: { flash: `${def.label} angelegt` } });
      }
      else if ('active' in body && Object.keys(body).length === 1) setMessage({ kind: 'ok', text: body.active ? 'Wiederhergestellt' : 'Archiviert' });
      else if ((rec as Rec & { _offline?: boolean })._offline) setMessage({ kind: 'ok', text: 'Ohne Netz gespeichert – wird übertragen, sobald wieder Netz da ist' });
      else setMessage({ kind: 'ok', text: 'Gespeichert' });
    },
    onError: (err) => {
      setFieldErrors((err as ApiError).fields ?? {});
      setMessage({ kind: 'error', text: (err as Error).message });
      if ((err as ApiError).status !== 0) return;
      void keepDraft().then((kept) => {
        if (kept) setMessage({ kind: 'error', text: 'Keine Verbindung – noch nicht gespeichert. Ihre Eingaben bleiben auf diesem Gerät; bitte noch einmal speichern, sobald wieder Netz da ist.' });
      });
    },
  });

  const remove = useMutation({
    mutationFn: () => api(`/models/${def.name}/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['list'] });
      qc.invalidateQueries({ queryKey: ['count'] });
      if (def.reloadsMeta) qc.invalidateQueries({ queryKey: ['meta'] });
      leave();
      navigate(`/m/${def.name}`, { replace: true });
    },
    onError: (err) => setMessage({ kind: 'error', text: (err as Error).message }),
  });

  async function runAction(a: ActionMeta, input: Record<string, unknown>) {
    await transferBefore(`/models/${def.name}/${id}`);
    const res = await api<{ message: string; record: Rec; open?: { model: string; id: number }; download?: number; url?: string }>(`/models/${def.name}/${id}/actions/${a.key}`, { method: 'POST', body: input });
    qc.setQueryData(['record', def.name, id], res.record);
    qc.invalidateQueries({ queryKey: ['history', def.name, id] });
    qc.invalidateQueries({ queryKey: ['attachments', def.name, id] });
    qc.invalidateQueries({ queryKey: ['list'] });
    qc.invalidateQueries({ queryKey: ['record'] });
    qc.invalidateQueries({ queryKey: ['approvals', def.name, id] });
    // Aktion hat einen neuen Beleg erzeugt (z. B. Rechnung aus Auftrag): direkt dorthin
    if (res.download) download(`/attachments/${res.download}`).catch(() => undefined);
    if (res.open) navigate(`/m/${res.open.model}/${res.open.id}`, { state: { flash: res.message } });
    // eigene Seite (z. B. Unterschriftenliste) oder PDF der API
    else if (res.url?.startsWith('/api/')) openPdf(res.url.slice(4)).catch((e) => setMessage({ kind: 'error', text: (e as Error).message }));
    else if (res.url) navigate(res.url, { state: { flash: res.message } });
    else setMessage({ kind: 'ok', text: res.message });
  }

  const running = useRef(false);
  const [runningKey, setRunning] = useState<string | null>(null);

  function startAction(a: ActionMeta) {
    if (a.input.length) return setDialog(a);
    if (a.confirm && !confirm(a.confirm)) return;
    // Doppelklick führt die Aktion nicht zweimal aus (z. B. zwei Rechnungen aus einem Auftrag)
    if (running.current) return;
    running.current = true;
    setRunning(a.key);
    runAction(a, {})
      .catch((err) => setMessage({ kind: 'error', text: (err as Error).message }))
      .finally(() => {
        running.current = false;
        setRunning(null);
      });
  }

  function submit(e?: FormEvent) {
    e?.preventDefault();
    if (!dirty || save.isPending) return;
    const body: Record<string, unknown> = {};
    // Nur lesbare Felder (z. B. Status „Entwurf“) stehen beim Anlegen als Vorgabe im Formular; der Server setzt sie selbst und nimmt sie nicht an
    const fixed = new Set(def.fields.filter((f) => f.readonly).map((f) => f.key));
    for (const [k, v] of Object.entries(draft)) if (isNew ? !fixed.has(k) : !sameValue(v, record?.[k])) body[k] = v;
    save.mutate(body);
  }

  // Strg+S speichert
  const submitRef = useRef(submit);
  submitRef.current = submit;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 's') {
        e.preventDefault();
        submitRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  function change(key: string, value: unknown, disp?: unknown) {
    setDraft((d) => ({ ...d, [key]: value }));
    if (disp !== undefined || display[key] !== undefined) setDraftDisplay((d) => ({ ...d, [key]: disp }));
    // Formularinhalt: Fehler der darin geänderten Felder („data.feld“) mit entfernen
    setFieldErrors(({ [key]: _, ...rest }) =>
      key === 'data' && value && typeof value === 'object'
        ? Object.fromEntries(Object.entries(rest).filter(([k]) => !(k.startsWith('data.') && (value as Record<string, unknown>)[k.slice(5)] !== (values.data as Record<string, unknown> | undefined)?.[k.slice(5)])))
        : rest,
    );
    setMessage(null);
  }

  const phone = usePhone();
  // Handy: nach einer Ablehnung zum ersten bemängelten Feld, sonst steht der Hinweis außerhalb des Bildes
  useEffect(() => {
    if (phone && Object.keys(fieldErrors).length) document.querySelector('#record-form .field-error')?.closest('.field, .sheet-section')?.scrollIntoView({ block: 'center' });
  }, [phone, fieldErrors]);
  const folding = useSections(def.name, isNew);
  const [unfolded, setUnfolded] = useState<string[]>([]); // Abschnitte, die auch leere Felder zeigen

  if (loadError) {
    return (
      <div className="page">
        <p className="banner error">{(loadError as Error).message}</p>
        <Link to={`/m/${def.name}`}>Zur Übersicht {def.labelPlural}</Link>
      </div>
    );
  }
  if (!isNew && !record) return <div className="page"><p className="muted">Lädt …</p></div>;

  // Felder mit Feldrecht, die der Benutzer nicht sehen darf, nur zeigen, wenn es der eigene Datensatz ist (dann kommen Werte mit)
  const ownRecord = (f: FieldMeta) => !!f.restricted?.self && values[f.restricted.self] === me?.id;
  const visible = (f: FieldMeta) =>
    !f.hidden && !f.formHidden &&
    // Liste eines Bereichs ohne Leserecht: One2Many zeigt nichts, übrig bliebe eine Überschrift ohne Inhalt
    (f.type !== 'one2many' || !models || models.some((m) => m.name === f.relation)) &&
    (!f.restricted || f.restricted.canSee || ownRecord(f)) && matches(f.showIf, values) && matches(f.viewIf, values);
  const sections = buildSections(def).map((s) => ({ ...s, fields: s.fields.filter(visible) })).filter((s) => s.fields.length);
  // Handy: Abschnitte lassen sich zuklappen. Ganz leere sind es von selbst (Listen und Editoren nie: ob etwas drin ist, wissen
  // nur sie). Maßgeblich ist der gespeicherte Stand, damit beim Ausfüllen nichts zugeht; ein Abschnitt mit Fehler ist immer offen.
  const blank = (f: FieldMeta) => !['one2many', 'json', 'signature', 'password', 'secret'].includes(f.type) && (record?.[f.key] == null || record[f.key] === '' || record[f.key] === false || (Array.isArray(record[f.key]) && !(record[f.key] as unknown[]).length));
  // Beim Anlegen am Handy: Was erst das System füllt (Nummer, „Freigegeben am“, „Mängel 0“), fehlt noch ganz und kostet nur Weg
  const pending = (f: FieldMeta) => {
    const v = values[f.key];
    return isNew && phone && !!f.readonly && !fieldErrors[f.key] && !['one2many', 'json', 'signature'].includes(f.type) && (v == null || v === '' || v === false || Number(v) === 0);
  };
  const shown = sections.map((s) => ({ ...s, fields: s.fields.filter((f) => !pending(f)) })).filter((s) => s.fields.length);
  const foldable = phone && shown.length > 1;
  const view = shown.map((s) => {
    const empty = !isNew && s.fields.every(blank);
    const wrong = s.fields.some((f) => Object.keys(fieldErrors).some((k) => k === f.key || k.startsWith(`${f.key}.`)));
    const typed = !isNew && s.fields.some((f) => f.key in draft);
    const can = foldable && !!s.label;
    // Leeres, das man nicht ausfüllen kann, kostet am Handy nur Weg. Ja/Nein bleibt (auch „Nein“ ist eine Angabe), ebenso ein
    // Abschnitt, in dem sonst nichts stünde.
    const idle = phone && !isNew ? s.fields.filter((f) => f.type !== 'bool' && (!canEdit || f.readonly) && blank(f) && !(f.key in draft) && !fieldErrors[f.key]) : [];
    const spare = idle.length < s.fields.length ? idle : [];
    const fields = unfolded.includes(s.key) ? s.fields : s.fields.filter((f) => !spare.includes(f));
    return { ...s, fields, spare: spare.length, empty, can, open: !can || wrong || folding.isOpen(s.key, !empty || typed) };
  });
  const canFold = view.filter((s) => s.can);
  const anyOpen = canFold.some((s) => s.open);
  const title = isNew ? `${def.label} anlegen` : displayName(record, def.displayField);
  // Editor für Formulare und Listen braucht die volle Breite (Verlauf darunter)
  const wide = def.fields.some((f) => f.widget === 'formlayout' || f.widget === 'printlayout' || f.widget === 'printdocument');

  const mayArchive = !isNew && !!def.archivable && def.access.write;
  const archive = mayArchive && record?.active !== false;
  const mayAdjust = adjust && def.name !== 'view_setting';
  const mayDelete = !isNew && def.access.delete && !locked;

  /** 0 = Standard-PDF des Bereichs, sonst Dokumentvorlage */
  const print = (document: number) =>
    openPdf(`/models/${def.name}/${id}/pdf${document ? `?document=${document}` : ''}`).catch((err) => setMessage({ kind: 'error', text: (err as Error).message }));

  // Handy: Mehr als eine Zeile Knöpfe schiebt den Inhalt aus dem Bild. Dann bleibt der wichtigste stehen, der Rest geht unter „Mehr“.
  const actions = isNew ? [] : def.actions.filter((a) => matches(a.visibleIf, record));
  const crowded = phone && !isNew && actions.length + (archive || mayAdjust || mayDelete ? 1 : 0) > 2;
  const kept = actions.find((a) => a.primary) ?? actions[0];
  const tucked = (a: ActionMeta) => crowded && a !== kept && a.key !== runningKey;
  const actionButton = (a: ActionMeta, className?: string) => (
    <button
      key={a.key}
      type="button"
      className={className}
      disabled={dirty || runningKey !== null}
      aria-busy={runningKey === a.key || undefined}
      title={dirty ? 'Erst speichern' : a.approval ? 'Braucht unter Umständen eine Freigabe – siehe Freigabe-Leiste' : undefined}
      onClick={() => startAction(a)}
    >
      {runningKey === a.key ? 'Bitte warten …' : a.label}
    </button>
  );

  const saveButtons = canEdit && (
    <>
      <button type="submit" form="record-form" className="btn primary" disabled={!dirty || save.isPending}>
        {save.isPending ? 'Speichert …' : 'Speichern'}
      </button>
      {dirty && !isNew && (
        <button type="button" className="btn" onClick={() => { setDraft({}); setDraftDisplay({}); setFieldErrors({}); setMessage(null); }}>
          Verwerfen
        </button>
      )}
    </>
  );

  return (
    <div className="page form-page">
      <PageHead
        icon={def.icon}
        app={def.app}
        crumbs={[{ label: def.app }, { label: def.labelPlural, to: `/m/${def.name}` }]}
        title={
          <>
            {title}
            {record?.active === false && <span className="badge">Archiviert</span>}
            {locked && <span className="badge lock">Gesperrt</span>}
          </>
        }
      >
          {actions.filter((a) => !tucked(a)).map((a) => actionButton(a, `btn${a.primary ? ' primary' : ''}`))}
          {!phone && saveButtons}
          {!isNew &&
            !crowded &&
            (def.documents?.length ? (
              <Dropdown className="btn-menu print-menu" closeOnPick label="Drucken" disabled={dirty} title={dirty ? 'Erst speichern' : 'Welches Dokument?'}>
                {[{ id: 0, name: 'Standard' }, ...def.documents].map((d) => (
                  <button key={d.id} type="button" onClick={() => print(d.id)}>
                    {d.name}
                  </button>
                ))}
              </Dropdown>
            ) : (
              <button type="button" className="btn" disabled={dirty} title={dirty ? 'Erst speichern' : 'Als PDF (DIN 5008)'} onClick={() => print(0)}>
                Drucken
              </button>
            ))}
          {mayArchive && record?.active === false && (
            <button type="button" className="btn" disabled={dirty || save.isPending} onClick={() => save.mutate({ active: true })}>
              Wiederherstellen
            </button>
          )}
          {/* Seltenes und Endgültiges nicht neben die täglichen Knöpfe */}
          {(archive || mayAdjust || mayDelete || crowded) && (
            <Dropdown className="btn-menu record-more" closeOnPick label="Mehr" title="Weitere Aktionen">
              {actions.filter(tucked).map((a) => actionButton(a))}
              {crowded &&
                [{ id: 0, name: '' }, ...(def.documents ?? [])].map((d) => (
                  <button key={d.id} type="button" disabled={dirty} title={dirty ? 'Erst speichern' : undefined} onClick={() => print(d.id)}>
                    {d.name ? `Drucken: ${d.name}` : 'Drucken'}
                  </button>
                ))}
              {archive && (
                <button type="button" disabled={dirty || save.isPending} title={dirty ? 'Erst speichern' : undefined} onClick={() => save.mutate({ active: false })}>
                  Archivieren
                </button>
              )}
              {mayAdjust && (
                <Link to={`/anpassen/${def.name}`} title="Formular für alle anpassen: Felder anordnen, ausblenden, Pflichtfelder, Vorbelegungen">
                  Anpassen
                </Link>
              )}
              {mayDelete && (
                <button
                  type="button"
                  className="danger"
                  disabled={remove.isPending}
                  onClick={() => confirm(`„${title}“ endgültig löschen? Das lässt sich nicht rückgängig machen.`) && remove.mutate()}
                >
                  Löschen
                </button>
              )}
            </Dropdown>
          )}
      </PageHead>

      {message && (
        <p className={`banner form-message ${message.kind}`} role={message.kind === 'error' ? 'alert' : 'status'}>
          {message.text}
        </p>
      )}

      {restored && unsaved && (
        <p className="banner ok" role="status">
          Nicht gespeicherte Eingaben vom {restoredFmt.format(new Date(restored.at))} wiederhergestellt.
          {restored.outdated && ' Der Datensatz wurde inzwischen geändert – bitte vor dem Speichern vergleichen.'}{' '}
          <button
            type="button"
            className="link-btn"
            onClick={async () => {
              // erst löschen, dann anzeigen: Sonst wäre Verworfenes nach sofortigem Neuladen wieder da
              await draftDelete(draftKey);
              attempt.current = undefined;
              setDraft(initialDraft);
              setDraftDisplay({});
              setFieldErrors({});
              setMessage(null);
            }}
          >
            Verwerfen
          </button>
        </p>
      )}

      {!isNew && def.actions.some((a) => a.approval) && (
        <ApprovalPanel
          model={def.name}
          id={Number(id)}
          dirty={dirty}
          onMessage={setMessage}
          onChanged={() => {
            qc.invalidateQueries({ queryKey: ['history', def.name, id] });
            qc.invalidateQueries({ queryKey: ['record', def.name, id] });
          }}
        />
      )}

      {def.duplicateCheck && canEdit && (
        <DuplicateHint
          model={def.name}
          id={isNew ? undefined : (id ?? undefined)}
          values={values}
          touched={['name', 'companyName', 'contactName', 'email', 'phone', 'mobile'].some((k) => k in draft)}
          onUseContact={def.fields.some((f) => f.key === 'partnerId') ? (pid, name) => change('partnerId', pid, name) : undefined}
        />
      )}

      <div className={`form-layout${wide ? ' wide' : ''}`}>
        <form id="record-form" className="sheet" onSubmit={submit} noValidate inert={isNew && save.isPending}>
          {canFold.length > 2 && (
            <button type="button" className="link-btn fold-all" onClick={() => folding.set(canFold.map((s) => s.key), !anyOpen)}>
              {anyOpen ? 'Alle zuklappen' : 'Alle aufklappen'}
            </button>
          )}
          {view.map((s) => (
            <section key={s.key} className={`sheet-section${s.open ? '' : ' is-closed'}${s.fields.some((f) => f.type === 'one2many' || f.type === 'json') ? ' full' : ''}`}>
              {s.label && (
                <h2>
                  {s.can ? (
                    <button type="button" className="fold" aria-expanded={s.open} onClick={() => folding.set([s.key], !s.open)}>
                      {s.label}
                      {s.empty && !s.open && <span className="fold-note">leer</span>}
                      <svg width="14" height="14" viewBox="0 0 10 10" aria-hidden="true">
                        <path d="M1.5 3.5 5 7l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                      </svg>
                    </button>
                  ) : (
                    s.label
                  )}
                </h2>
              )}
              {s.fields.map((f) =>
                f.type === 'one2many' ? (
                  <One2Many key={f.key} field={f} parentId={id} readOnly={locked || !!f.readonly} />
                ) : f.type === 'json' && f.widget === 'formdata' ? (
                  <FormDataInput
                    key={f.key}
                    record={values}
                    value={values[f.key] as Record<string, unknown> | undefined}
                    readOnly={!canEdit}
                    errors={fieldErrors}
                    onChange={(v) => change(f.key, v)}
                  />
                ) : f.type === 'json' && f.widget === 'formschema' ? (
                  <FormSchemaEditor key={f.key} value={values[f.key] as FormSchema | undefined} readOnly={!canEdit} error={fieldErrors[f.key]} onChange={(v) => change(f.key, v)} />
                ) : f.type === 'json' && f.widget === 'formlayout' ? (
                  <FormLayoutEditor
                    key={f.key}
                    model={values.model as string | undefined}
                    value={values[f.key] as FormLayout | null | undefined}
                    readOnly={!canEdit}
                    error={fieldErrors[f.key]}
                    onChange={(v) => change(f.key, v)}
                  />
                ) : f.type === 'json' && f.widget === 'listlayout' ? (
                  <ListLayoutEditor
                    key={f.key}
                    model={values.model as string | undefined}
                    value={values[f.key] as ListLayout | null | undefined}
                    readOnly={!canEdit}
                    error={fieldErrors[f.key]}
                    onChange={(v) => change(f.key, v)}
                  />
                ) : f.type === 'json' && f.widget === 'printlayout' ? (
                  <PrintLayoutEditor
                    key={f.key}
                    value={values[f.key] as PrintSpec | null | undefined}
                    companyId={(values.companyId as number | null | undefined) ?? null}
                    readOnly={!canEdit}
                    error={fieldErrors[f.key]}
                    onChange={(v) => change(f.key, v)}
                  />
                ) : f.type === 'json' && f.widget === 'printdocument' ? (
                  <PrintDocumentEditor
                    key={f.key}
                    value={values[f.key] as DocumentSpec | null | undefined}
                    model={String(values.model ?? '')}
                    name={String(values.name ?? '')}
                    readOnly={!canEdit}
                    error={fieldErrors[f.key]}
                    onChange={(v) => change(f.key, v)}
                  />
                ) : f.type === 'json' && f.widget === 'approval' ? (
                  <ApprovalRuleEditor
                    key={f.key}
                    record={values}
                    value={values[f.key] as Partial<ApprovalSpec> | null | undefined}
                    readOnly={!canEdit}
                    error={fieldErrors[f.key]}
                    onChange={(v) => change(f.key, v)}
                    onAction={(k) => change('action', k)}
                  />
                ) : f.type === 'json' && f.widget === 'automation' ? (
                  <AutomationEditor
                    key={f.key}
                    record={{ ...values, id }}
                    value={values[f.key] as Partial<AutomationSpec> | undefined}
                    readOnly={!canEdit}
                    dirty={dirty}
                    error={fieldErrors[f.key]}
                    onChange={(v) => change(f.key, v)}
                  />
                ) : (
                  <FieldRow
                    key={f.key}
                    field={f}
                    value={values[f.key]}
                    display={display[f.key]}
                    readOnly={!canEdit || f.readonly}
                    error={fieldErrors[f.key]}
                    onChange={(v, d) => change(f.key, v, d)}
                    record={values}
                  />
                ),
              )}
              {s.spare > 0 && (
                <button
                  type="button"
                  className="link-btn spare-fields"
                  aria-expanded={unfolded.includes(s.key)}
                  onClick={() => setUnfolded((u) => (u.includes(s.key) ? u.filter((k) => k !== s.key) : [...u, s.key]))}
                >
                  {s.spare === 1 ? '1 leeres Feld' : `${s.spare} leere Felder`} {unfolded.includes(s.key) ? 'ausblenden' : 'anzeigen'}
                </button>
              )}
            </section>
          ))}
          {!isNew && id && (
            <div className="sheet-section full">
              <Attachments model={def.name} id={id} canWrite={def.access.write && !locked} accept={def.attachAccept} />
            </div>
          )}
        </form>
        {!isNew && id && <History def={def} id={id} canNote={(def.access.note ?? def.access.write) && !locked} />}
        {dialog && <ActionDialog action={dialog} record={{ ...values, id: Number(id) }} defaultsUrl={`/models/${def.name}/${id}/actions/${dialog.key}/defaults`} onRun={(input) => runAction(dialog, input)} onClose={() => setDialog(null)} />}
      </div>
      {/* Handy: Speichern bleibt am unteren Rand, statt nach langem Ausfüllen wieder nach oben zu müssen */}
      {phone && saveButtons && (isNew || dirty) && <div className="save-bar">{saveButtons}</div>}
    </div>
  );
}

function buildSections(def: ModelMeta) {
  if (!def.groups.length) return [{ key: 'main', label: '', fields: def.fields }];
  const first = def.groups[0].key;
  return def.groups.map((g) => ({
    key: g.key,
    label: g.label,
    fields: def.fields.filter((f) => (f.group ?? first) === g.key),
  }));
}

function sameValue(a: unknown, b: unknown) {
  const n = (v: unknown) => (v === '' || v === undefined ? null : v);
  return JSON.stringify(n(a)) === JSON.stringify(n(b));
}
