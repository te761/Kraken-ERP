import { Link, useSearchParams } from 'react-router-dom';
import type { ModelMeta } from '../api';

type View = 'list' | 'kanban' | 'planning';

/** Umschalter zwischen den Ansichten eines Modells; Filter bleiben erhalten. */
export function ViewSwitch({ def, current }: { def: ModelMeta; current: View }) {
  const [params] = useSearchParams();
  const views: [View, string][] = [];
  if (def.defaultView === 'planning') views.push(['planning', 'Plantafel']);
  if (def.kanban) views.push(['kanban', 'Board']);
  views.push(['list', 'Liste']);
  if (views.length < 2) return null;
  const href = (v: View) => {
    const next = new URLSearchParams();
    for (const [k, val] of params) if (k === 'q' || k.startsWith('f.')) next.set(k, val);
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
