import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import Modeler from 'bpmn-js/lib/Modeler';
import Viewer from 'bpmn-js/lib/NavigatedViewer';
import 'bpmn-js/dist/assets/diagram-js.css';
import 'bpmn-js/dist/assets/bpmn-js.css';
import 'bpmn-js/dist/assets/bpmn-font/css/bpmn.css';
import { Download, FileText, Image as ImageIcon, Maximize2, Save, Trash2, Upload } from 'lucide-react';
import { api, ApiError, openPdf } from '../api';
import { PageHead } from '../components/PageHead';

/**
 * Ablaufdiagramm eines QM-Prozesses in BPMN 2.0: Bearbeiten mit dem Editor von bpmn.io (bpmn-js), Anzeige für alle mit QM-Leserecht,
 * PDF mit dem Diagramm kommt vom Server (gespeicherter Stand).
 * Hinweis zur Lizenz: Das bpmn.io-Logo unten rechts im Editor muss sichtbar bleiben (Lizenzbedingung von bpmn-js).
 */
interface BpmnInfo {
  xml: string | null;
  updatedAt: string | null;
  updatedBy: string | null;
  canEdit: boolean;
}
interface ProcessInfo {
  id: number;
  name: string;
}

const BLANK = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" id="Definitions_1" targetNamespace="http://bpmn.io/schema/bpmn">
  <bpmn:process id="Process_1" isExecutable="false">
    <bpmn:startEvent id="StartEvent_1" name="Start" />
  </bpmn:process>
  <bpmndi:BPMNDiagram id="BPMNDiagram_1">
    <bpmndi:BPMNPlane id="BPMNPlane_1" bpmnElement="Process_1">
      <bpmndi:BPMNShape id="StartEvent_1_di" bpmnElement="StartEvent_1">
        <dc:Bounds x="180" y="160" width="36" height="36" />
        <bpmndi:BPMNLabel><dc:Bounds x="186" y="203" width="24" height="14" /></bpmndi:BPMNLabel>
      </bpmndi:BPMNShape>
    </bpmndi:BPMNPlane>
  </bpmndi:BPMNDiagram>
</bpmn:definitions>`;

/** deutsche Beschriftungen für Werkzeugleiste, Kontextmenü und Elementtypen (nicht Übersetztes bleibt englisch) */
const DE: Record<string, string> = {
  'Activate the global connect tool': 'Verbindungswerkzeug',
  'Activate the hand tool': 'Hand-Werkzeug (verschieben)',
  'Activate the lasso tool': 'Auswahl-Rechteck',
  'Activate the create/remove space tool': 'Platz schaffen oder entfernen',
  'Create StartEvent': 'Start-Ereignis',
  'Create EndEvent': 'End-Ereignis',
  'Create Intermediate/Boundary Event': 'Zwischenereignis',
  'Create Gateway': 'Gateway (Verzweigung)',
  'Create Task': 'Aufgabe',
  'Create DataObjectReference': 'Datenobjekt',
  'Create DataStoreReference': 'Datenspeicher',
  'Create expanded SubProcess': 'Unterprozess (aufgeklappt)',
  'Create pool/participant': 'Pool / Teilnehmer',
  'Create group': 'Gruppe',
  'Append Task': 'Aufgabe anfügen',
  'Append EndEvent': 'End-Ereignis anfügen',
  'Append Gateway': 'Gateway anfügen',
  'Append Intermediate/Boundary Event': 'Zwischenereignis anfügen',
  'Append TextAnnotation': 'Anmerkung anfügen',
  'Add Lane above': 'Bahn oberhalb',
  'Add Lane below': 'Bahn unterhalb',
  'Divide into two Lanes': 'In zwei Bahnen teilen',
  'Divide into three Lanes': 'In drei Bahnen teilen',
  'Change element': 'Typ ändern',
  Remove: 'Entfernen',
  'Connect using Sequence/MessageFlow or Association': 'Verbinden (Sequenzfluss, Nachricht, Assoziation)',
  'Connect using DataInputAssociation': 'Mit Datenobjekt verbinden',
  Task: 'Aufgabe',
  'User Task': 'Benutzeraufgabe',
  'Service Task': 'Serviceaufgabe',
  'Send Task': 'Sendeaufgabe',
  'Receive Task': 'Empfangsaufgabe',
  'Manual Task': 'Manuelle Aufgabe',
  'Business Rule Task': 'Geschäftsregel',
  'Script Task': 'Skriptaufgabe',
  'Call Activity': 'Aufruf eines anderen Prozesses',
  'Sub Process (collapsed)': 'Unterprozess (eingeklappt)',
  'Sub Process (expanded)': 'Unterprozess (aufgeklappt)',
  'Start Event': 'Start-Ereignis',
  'End Event': 'End-Ereignis',
  'Intermediate Throw Event': 'Zwischenereignis (auslösend)',
  'Exclusive Gateway': 'Entweder-oder (XOR)',
  'Parallel Gateway': 'Parallel (UND)',
  'Inclusive Gateway': 'Einschließend (ODER)',
  'Event-based Gateway': 'Ereignisbasiert',
  'Complex Gateway': 'Komplexes Gateway',
  'Message Start Event': 'Start durch Nachricht',
  'Timer Start Event': 'Start durch Zeit',
  'Conditional Start Event': 'Start durch Bedingung',
  'Signal Start Event': 'Start durch Signal',
  'Message End Event': 'Ende mit Nachricht',
  'Terminate End Event': 'Ende (alles beenden)',
  'Error End Event': 'Ende mit Fehler',
  'Escalation End Event': 'Ende mit Eskalation',
  'Signal End Event': 'Ende mit Signal',
  'Message Intermediate Catch Event': 'Auf Nachricht warten',
  'Message Intermediate Throw Event': 'Nachricht senden',
  'Timer Intermediate Catch Event': 'Auf Zeit warten',
  'Sequence Flow': 'Sequenzfluss',
  'Message Flow': 'Nachrichtenfluss',
  Association: 'Assoziation',
  'Default flow': 'Standardfluss',
  'Conditional flow': 'Bedingter Fluss',
  'Text Annotation': 'Anmerkung',
  'Data Object Reference': 'Datenobjekt',
  'Data Store Reference': 'Datenspeicher',
  Group: 'Gruppe',
  'Parallel Multi Instance': 'Mehrfach (parallel)',
  'Sequential Multi Instance': 'Mehrfach (nacheinander)',
  'Loop': 'Schleife',
  'Toggle exclusive': 'Standardfluss umschalten',
};
const translate = (template: string, replacements?: Record<string, string>) =>
  (DE[template] ?? template).replace(/{([^}]+)}/g, (_, k: string) => replacements?.[k] ?? `{${k}}`);
const germanModule = { translate: ['value', translate] };

const errText = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : String(e));

/** Nur Anzeige (kleine Vorschau auf der Prozessseite) */
export function BpmnPreview({ xml }: { xml: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    if (!box.current) return;
    const v = new Viewer({ container: box.current, additionalModules: [germanModule] });
    v.importXML(xml)
      .then(() => (v.get('canvas') as { zoom: (z: string) => void }).zoom('fit-viewport'))
      .catch((e: unknown) => setErr(errText(e)));
    return () => v.destroy();
  }, [xml]);
  return (
    <>
      {err && <p className="banner error">{err}</p>}
      <div ref={box} className="bpmn-preview" aria-label="Ablaufdiagramm" />
    </>
  );
}

export default function ProcessDiagram() {
  const { id } = useParams();
  const qc = useQueryClient();
  const proc = useQuery({ queryKey: ['qm-process', id], queryFn: () => api<ProcessInfo>(`/qm/processes/${id}`) });
  const info = useQuery({ queryKey: ['qm-bpmn', id], queryFn: () => api<BpmnInfo>(`/qm/processes/${id}/bpmn`), refetchOnWindowFocus: false });
  const box = useRef<HTMLDivElement>(null);
  const modeler = useRef<Modeler | Viewer | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const canEdit = !!info.data?.canEdit;
  const loaded = info.data;

  useEffect(() => {
    if (!box.current || !loaded) return;
    const m = loaded.canEdit
      ? new Modeler({ container: box.current, keyboard: { bindTo: document }, additionalModules: [germanModule] })
      : new Viewer({ container: box.current, additionalModules: [germanModule] });
    modeler.current = m;
    m.importXML(loaded.xml ?? BLANK)
      .then(() => {
        (m.get('canvas') as { zoom: (z: string) => void }).zoom('fit-viewport');
        setDirty(false);
      })
      .catch((e: unknown) => setMsg({ kind: 'error', text: `Diagramm nicht lesbar: ${errText(e)}` }));
    (m as Modeler).on?.('commandStack.changed', () => setDirty(true));
    return () => {
      m.destroy();
      modeler.current = null;
    };
  }, [loaded]);

  useEffect(() => {
    if (!dirty) return;
    const h = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [dirty]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
    } catch (e) {
      setMsg({ kind: 'error', text: errText(e) });
    } finally {
      setBusy(false);
    }
  };

  const save = () =>
    run(async () => {
      const { xml } = await modeler.current!.saveXML({ format: true });
      await api(`/qm/processes/${id}/bpmn`, { method: 'PUT', body: { xml } });
      setDirty(false);
      setMsg({ kind: 'ok', text: 'Gespeichert – das PDF zeigt jetzt diesen Stand.' });
      void qc.invalidateQueries({ queryKey: ['qm-process', id] });
      void qc.invalidateQueries({ queryKey: ['qm-bpmn', id] });
    });

  const importFile = (file: File) =>
    run(async () => {
      const text = await file.text();
      if (dirty && !window.confirm('Das aktuelle Diagramm ist nicht gespeichert und wird ersetzt. Fortfahren?')) return;
      await modeler.current!.importXML(text);
      (modeler.current!.get('canvas') as { zoom: (z: string) => void }).zoom('fit-viewport');
      setDirty(true);
      setMsg({ kind: 'ok', text: `„${file.name}“ geladen – zum Übernehmen speichern.` });
    });

  const saveAs = (name: string, type: string, data: string) => {
    const url = URL.createObjectURL(new Blob([data], { type }));
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };
  const base = (proc.data?.name ?? 'Prozess').replace(/[\\/:*?"<>|]+/g, ' ').trim();

  const remove = () =>
    run(async () => {
      if (!window.confirm('Das gespeicherte Ablaufdiagramm dieses Prozesses entfernen?')) return;
      await api(`/qm/processes/${id}/bpmn`, { method: 'DELETE' });
      setDirty(false);
      void qc.invalidateQueries({ queryKey: ['qm-process', id] });
      await qc.invalidateQueries({ queryKey: ['qm-bpmn', id] });
      setMsg({ kind: 'ok', text: 'Diagramm entfernt.' });
    });

  return (
    <div className="page bpmn-page">
      <PageHead
        app="Qualität"
        icon="flow"
        title={proc.data ? `Ablauf: ${proc.data.name}` : 'Ablauf'}
        sub={loaded?.updatedAt ? `BPMN 2.0 · zuletzt gespeichert ${new Date(loaded.updatedAt).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short' })}${loaded.updatedBy ? ` von ${loaded.updatedBy}` : ''}` : 'BPMN 2.0'}
        crumbs={[{ label: 'Prozesslandkarte', to: '/qm/prozesse' }, { label: proc.data?.name ?? '…', to: `/qm/prozesse/${id}` }, { label: 'Ablauf' }]}
      >
        {canEdit && (
          <button className="btn primary" onClick={save} disabled={busy || !dirty}>
            <Save size={16} aria-hidden /> Speichern
          </button>
        )}
        <button className="btn" onClick={() => void run(() => openPdf(`/qm/processes/${id}/pdf`))} disabled={busy} title="PDF mit Beschreibung und Diagramm (gespeicherter Stand)">
          <FileText size={16} aria-hidden /> PDF
        </button>
      </PageHead>
      {info.isError && <p className="banner error">{errText(info.error)}</p>}
      {msg && <p className={`banner ${msg.kind === 'ok' ? 'success' : 'error'}`}>{msg.text}</p>}
      {dirty && <p className="banner">Ungespeicherte Änderungen – das PDF zeigt erst nach dem Speichern den neuen Stand.</p>}
      <div className="bpmn-bar">
        <button className="btn" onClick={() => (modeler.current?.get('canvas') as { zoom: (z: string) => void } | undefined)?.zoom('fit-viewport')}>
          <Maximize2 size={16} aria-hidden /> Einpassen
        </button>
        <button className="btn" onClick={() => void run(async () => saveAs(`${base}.bpmn`, 'application/xml', (await modeler.current!.saveXML({ format: true })).xml ?? ''))}>
          <Download size={16} aria-hidden /> .bpmn
        </button>
        <button className="btn" onClick={() => void run(async () => saveAs(`${base}.svg`, 'image/svg+xml', (await modeler.current!.saveSVG()).svg))}>
          <ImageIcon size={16} aria-hidden /> SVG
        </button>
        {canEdit && (
          <>
            <button className="btn" onClick={() => fileInput.current?.click()} disabled={busy}>
              <Upload size={16} aria-hidden /> .bpmn laden
            </button>
            <input ref={fileInput} type="file" accept=".bpmn,.xml,application/xml,text/xml" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void importFile(f); }} />
            {loaded?.xml && (
              <button className="btn danger" onClick={() => void remove()} disabled={busy}>
                <Trash2 size={16} aria-hidden /> Diagramm entfernen
              </button>
            )}
          </>
        )}
        {canEdit && <span className="muted bpmn-hint">Doppelklick auf ein Element ändert die Beschriftung; Elemente aus der Leiste links ziehen, Pfeile am Element ziehen zum Verbinden.</span>}
        {!canEdit && info.data && <span className="muted bpmn-hint">Nur Ansicht – Bearbeiten brauchen das Recht „Prozesse ändern“.</span>}
      </div>
      <div ref={box} className="bpmn-canvas" aria-label="Ablaufdiagramm" />
      <p className="muted">
        <Link to={`/qm/prozesse/${id}`}>Zurück zur Prozessbeschreibung</Link> · Dateien aus anderen BPMN-Werkzeugen (Camunda Modeler, bpmn.io, Signavio-Export als .bpmn) lassen sich laden; sie müssen Diagramm-Daten enthalten.
      </p>
    </div>
  );
}
