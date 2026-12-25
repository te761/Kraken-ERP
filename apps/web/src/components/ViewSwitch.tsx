import { Link, useSearchParams } from 'react-router-dom';
import type { ModelMeta } from '../api';
import { useModel } from '../session';

type View = 'list' | 'kanban' | 'planning' | 'calendar' | 'org';

/** „Anpassen“: Formular und Liste des Bereichs für alle einrichten – nur für alle, die das dürfen (Administratoren); in Listen ein Eintrag unter „Mehr“ */
export function AdjustLink({ def, list }: { def: ModelMeta; list?: boolean }) {
  const vs = useModel('view_setting');
  if (!vs || !(vs.access.create || vs.access.write) || def.name === 'view_setting') return null;
  return (
    <Link className={list ? undefined : 'btn'} to={`/anpassen/${def.name}${list ? '#liste' : ''}`} title="Formular und Liste für alle anpassen: Felder anordnen, ausblenden, Pflichtfelder, Spalten, Sortierung">
      Anpassen
    </Link>
  );
}

/** Umschalter zwischen den Ansichten eines Modells; Filter bleiben erhalten. */
export function ViewSwitch({ def, current }: { def: ModelMeta; current: View }) {
  const [params] = useSearchParams();
  const views: [View, string][] = [];
  if (def.defaultView === 'planning') views.push(['planning', 'Plantafel']);
  if (def.kanban) views.push(['kanban', 'Board']);
  if (def.calendar) views.push(['calendar', 'Kalender']);
  views.push(['list', 'Liste']);
  if (def.orgChart) views.push(['org', 'Organigramm']);
  if (views.length < 2) return null;
  const href = (v: View) => {
    const next = new URLSearchParams();
    // Filter mitnehmen, aber keine Zeitraum-Filter des Kalenders
    for (const [k, val] of params) if (k === 'q' || (k.startsWith('f.') && !/__(gte|lt)$/.test(k))) next.set(k, val);
    if (v !== def.defaultView) next.set('view', v);
    const qs = next.toString();
    return `/m/${def.name}${qs ? `?${qs}` : ''}`;
  };
  return (
    <nav className="viewswitch" aria-label="Ansicht">
      {views.map(([v, label]) => (
        <Link key={v} to={href(v)} aria-current={v === current ? 'page' : undefined}>
          {label}
        </Link>
      ))}
    </nav>
  );
}
