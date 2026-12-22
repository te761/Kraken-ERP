import { PageHead } from '../components/PageHead';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { DragEvent, KeyboardEvent, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api, FieldMeta, ListResult, ModelMeta, Rec } from '../api';
import { AdjustLink, ViewSwitch } from '../components/ViewSwitch';
import { formatValue, matches } from '../format';
import { useModel } from '../session';

/** Spalte des Boards: Datensatz des Ziels (Verknüpfung) oder Auswahlwert (z. B. Phasen eines eigenen Bereichs) */
type ColId = number | string;
interface Column {
  id: ColId;
  title: string;
  folded?: boolean;
  closed?: boolean;
}
/** Karten ohne Wert */
const NONE = '__none__';

/**
 * Kanban-Board: Spalten = Datensätze des groupBy-Ziels (z. B. Aufgabenphasen) oder die Werte eines Auswahlfelds
 * (die letzte gilt als erledigt), Karten = Datensätze.
 * Verschieben per Drag & Drop oder Tastatur (Alt + Pfeil links/rechts auf einer Karte).
 */
export function KanbanView({ def }: { def: ModelMeta }) {
  const kb = def.kanban!;
  const groupField = def.fields.find((f) => f.key === kb.groupBy)!;
  const bySelection = groupField.type === 'selection';
  const columnDef = useModel(bySelection ? undefined : groupField.relation);
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const q = params.get('q') ?? '';
  const [search, setSearch] = useState(q);
  const [message, setMessage] = useState<string | null>(null);
  const [dragId, setDragId] = useState<number | null>(null);
  const [overCol, setOverCol] = useState<ColId | null>(null);
  const [expanded, setExpanded] = useState<Set<ColId>>(new Set());

  useEffect(() => {
    if (search === q) return;
    const t = setTimeout(() => {
      const next = new URLSearchParams(params);
      if (search) next.set('q', search);
      else next.delete('q');
      setParams(next, { replace: true });
    }, 250);
    return () => clearTimeout(t);
  });

  const columnsQuery = useQuery({
    queryKey: ['list', groupField.relation, 'kanban-columns'],
    queryFn: () => api<ListResult>(`/models/${groupField.relation}?limit=200`),
    enabled: !bySelection && !!columnDef,
  });

  const include = kb.fields.filter((k) => def.fields.find((f) => f.key === k)?.type === 'many2many');
  const recordQuery = new URLSearchParams({ limit: '1000' });
  if (q) recordQuery.set('q', q);
  if (include.length) recordQuery.set('include', include.join(','));
  for (const [k, v] of params) if (k.startsWith('f.')) recordQuery.set(k, v);
  const listKey = ['list', def.name, 'kanban', recordQuery.toString()];
  const { data, error } = useQuery({
    queryKey: listKey,
    queryFn: () => api<ListResult>(`/models/${def.name}?${recordQuery}`),
  });

  const columns: Column[] = bySelection
    ? (groupField.options ?? []).map(([id, title], i, all) => ({ id, title, closed: i === all.length - 1 }))
    : (columnsQuery.data?.items ?? []).map((c) => ({ id: c.id, title: String(c[columnDef?.displayField ?? 'name'] ?? ''), folded: !!c.folded, closed: !!c.closed }));
  const cards = data?.items ?? [];
  const byColumn = useMemo(() => {
    const map = new Map<ColId, Rec[]>();
    for (const c of cards) {
      const key = (c[kb.groupBy] as ColId | null) ?? NONE;
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(c);
    }
    return map;
  }, [cards, kb.groupBy]);
  const closedIds = new Set(columns.filter((c) => c.closed).map((c) => c.id));
  const filtered = [...params.keys()].some((k) => k.startsWith('f.'));
  const canMove = def.access.write;

  async function move(card: Rec, columnId: ColId | null) {
    if ((card[kb.groupBy] ?? null) === columnId) return;
    const name = columns.find((c) => c.id === columnId)?.title;
    // sofort anzeigen, bei Fehler zurücknehmen
    const previous = qc.getQueryData<ListResult>(listKey);
    qc.setQueryData<ListResult>(listKey, (old) =>
      old && {
        ...old,
        items: old.items.map((r) =>
          r.id === card.id
            ? { ...r, [kb.groupBy]: columnId, ...(bySelection ? {} : { _display: { ...r._display, [kb.groupBy]: name } }) }
            : r,
        ),
      },
    );
    try {
      await api(`/models/${def.name}/${card.id}`, { method: 'PATCH', body: { [kb.groupBy]: columnId } });
      setMessage(null);
      qc.invalidateQueries({ queryKey: ['record', def.name, card.id] });
      qc.invalidateQueries({ queryKey: ['history', def.name, card.id] });
    } catch (err) {
      qc.setQueryData(listKey, previous);
      setMessage((err as Error).message);
    }
  }

  function onDrop(e: DragEvent, columnId: ColId | null) {
    e.preventDefault();
    const id = Number(e.dataTransfer.getData('text/plain'));
    const card = cards.find((c) => c.id === id);
    setDragId(null);
    setOverCol(null);
    if (card) move(card, columnId);
  }

  function onCardKey(e: KeyboardEvent, card: Rec) {
    if (e.key === 'Enter') navigate(`/m/${def.name}/${card.id}`);
    if (!canMove || !e.altKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
    e.preventDefault();
    const idx = columns.findIndex((c) => c.id === card[kb.groupBy]);
    const next = columns[idx + (e.key === 'ArrowRight' ? 1 : -1)];
    if (next) move(card, next.id).then(() => document.getElementById(`card-${card.id}`)?.focus());
  }

  const fieldOf = (key: string) => def.fields.find((f) => f.key === key);
  const newLink = (columnId?: ColId) => {
    const d = new URLSearchParams();
    if (columnId) d.set(`default.${kb.groupBy}`, String(columnId));
    for (const [k, v] of params) if (k.startsWith('f.') && v !== 'null') d.set(`default.${k.slice(2)}`, v);
    const qs = d.toString();
    return `/m/${def.name}/new${qs ? `?${qs}` : ''}`;
  };

  const renderColumn = (col: Column | null) => {
    const id = col ? col.id : NONE;
    const list = byColumn.get(id) ?? [];
    const folded = col ? !!col.folded && !expanded.has(col.id) : false;
    const title = col ? col.title : `Ohne ${groupField.label}`;
    if (folded) {
      return (
        <section key={id} className="kb-col folded" onDragOver={(e) => canMove && e.preventDefault()} onDrop={(e) => onDrop(e, col!.id)}>
          <button type="button" className="kb-fold" onClick={() => setExpanded(new Set(expanded).add(col!.id))} title={`${title} aufklappen`}>
            <span>{title}</span>
            <span className="num">{list.length}</span>
          </button>
        </section>
      );
    }
    return (
      <section
        key={id}
        className={`kb-col${overCol === id ? ' over' : ''}`}
        aria-label={title}
        onDragOver={(e) => {
          if (!canMove || dragId === null) return;
          e.preventDefault();
          setOverCol(id);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) setOverCol(null);
        }}
        onDrop={(e) => onDrop(e, col ? col.id : null)}
      >
        <header className="kb-head">
          <h2>{title}</h2>
          <span className="num muted">{list.length}</span>
          {col && !!col.folded && (
            <button type="button" className="link-btn" onClick={() => { const n = new Set(expanded); n.delete(col.id); setExpanded(n); }}>
              Einklappen
            </button>
          )}
          {def.access.create && col && (
            <Link className="kb-add" to={newLink(col.id)} aria-label={`${def.label} in „${title}“ anlegen`}>
              +
            </Link>
          )}
        </header>
        <div className="kb-cards">
          {list.map((card) => (
            <Card
              key={card.id}
              card={card}
              def={def}
              fieldOf={fieldOf}
              overdue={!closedIds.has(card[kb.groupBy] as ColId)}
              dragging={dragId === card.id}
              draggable={canMove}
              onDragStart={(e) => {
                e.dataTransfer.setData('text/plain', String(card.id));
                e.dataTransfer.effectAllowed = 'move';
                setDragId(card.id);
              }}
              onDragEnd={() => {
                setDragId(null);
                setOverCol(null);
              }}
              onKeyDown={(e) => onCardKey(e, card)}
              onOpen={() => navigate(`/m/${def.name}/${card.id}`)}
            />
          ))}
        </div>
      </section>
    );
  };

  return (
    <div className="page page-wide">
      <PageHead icon={def.icon} app={def.app} title={def.labelPlural}>
          <ViewSwitch def={def} current="kanban" />
          <AdjustLink def={def} />
          <input
            type="search"
            className="search"
            placeholder="Suchen …"
            aria-label={`${def.labelPlural} durchsuchen`}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {def.access.create && (
            <Link className="btn primary" to={newLink()}>
              Neu
            </Link>
          )}
      </PageHead>
      {filtered && (
        <p className="banner">
          Gefilterte Ansicht.{' '}
          <button type="button" className="link-btn" onClick={() => setParams(new URLSearchParams())}>
            Filter entfernen
          </button>
        </p>
      )}
      {(message || error) && <p className="banner error" role="alert">{message ?? (error as Error).message}</p>}
      {canMove && <p className="kb-hint">Karten zwischen Spalten ziehen – oder Karte auswählen und Alt + ← / → drücken.</p>}
      <div className="kb">
        {byColumn.has(NONE) && renderColumn(null)}
        {columns.map((c) => renderColumn(c))}
      </div>
      {data && data.total > data.items.length && (
        <p className="banner">Es werden {data.items.length} von {data.total} angezeigt. Suche oder Filter grenzen die Auswahl ein.</p>
      )}
    </div>
  );
}

function Card(props: {
  card: Rec;
  def: ModelMeta;
  fieldOf: (k: string) => FieldMeta | undefined;
  overdue: boolean;
  dragging: boolean;
  draggable: boolean;
  onDragStart: (e: DragEvent) => void;
  onDragEnd: () => void;
  onKeyDown: (e: KeyboardEvent) => void;
  onOpen: () => void;
}) {
  const { card, def, fieldOf } = props;
  const kb = def.kanban!;
  const show = (k: string) => kb.fields.includes(k) && card[k] !== null && card[k] !== undefined && card[k] !== '';
  const dateKey = kb.date ?? 'deadline';
  const peopleKey = kb.people ?? 'assigneeIds';
  const date = card[dateKey] as string | undefined;
  const done = !props.overdue || (!!kb.doneIf && matches(kb.doneIf, card));
  // Zeitpunkt (z. B. Lösungsfrist) genau vergleichen, Datum tageweise
  const late = !!date && !done && (date.length > 10 ? new Date(date) < new Date() : date < new Date().toLocaleDateString('sv-SE'));
  // dringend = höchste Stufe der Priorität (Aufgaben: 0/1, Tickets: 0–3)
  const prio = def.fields.find((f) => f.key === 'priority')?.options;
  const urgent = card.priority != null && !!prio?.length && card.priority === prio[prio.length - 1][0];
  // Personen: Mehrfachauswahl liefert [{id, name}], eine Verknüpfung nur den Namen
  const shown = card._display?.[peopleKey] as { id: number; name: string }[] | string | undefined;
  const people = !kb.fields.includes(peopleKey) ? [] : Array.isArray(shown) ? shown : shown ? [{ id: card[peopleKey] as number, name: shown }] : [];
  const meta = kb.fields.filter((k) => !['number', 'priority', dateKey, peopleKey].includes(k) && show(k));

  return (
    <article
      id={`card-${card.id}`}
      className={`kb-card${props.dragging ? ' dragging' : ''}${urgent ? ' urgent' : ''}`}
      tabIndex={0}
      draggable={props.draggable}
      onDragStart={props.onDragStart}
      onDragEnd={props.onDragEnd}
      onKeyDown={props.onKeyDown}
      onClick={props.onOpen}
      aria-label={String(card[def.displayField] ?? '')}
    >
      <div className="kb-card-top">
        {show('number') && <span className="kb-num num">{String(card.number)}</span>}
        {urgent && <span className="kb-urgent">Dringend</span>}
      </div>
      <h3>{String(card[def.displayField] ?? `#${card.id}`)}</h3>
      {meta.map((k) => (
        <p key={k} className="kb-meta">
          {formatValue(fieldOf(k), card[k], card._display?.[k])}
        </p>
      ))}
      {(show(dateKey) || people.length > 0) && (
        <div className="kb-card-foot">
          {show(dateKey) && (
            <span className={`kb-date${late ? ' late' : ''}`} title={`${fieldOf(dateKey)?.label ?? 'Frist'}${late ? ' – überschritten' : ''}`}>
              {formatValue(fieldOf(dateKey), date)}
            </span>
          )}
          <span className="kb-people">
            {people.slice(0, 4).map((p) => (
              <span key={p.id} className="avatar" title={p.name}>
                {initials(p.name)}
              </span>
            ))}
            {people.length > 4 && <span className="avatar more">+{people.length - 4}</span>}
          </span>
        </div>
      )}
    </article>
  );
}

function initials(name: string) {
  const parts = name.trim().split(/\s+/);
  return ((parts[0]?.[0] ?? '') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
}
