import { useQuery } from '@tanstack/react-query';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, ListResult, ModelMeta, Rec } from '../api';
import { PageHead } from '../components/PageHead';
import { AdjustLink, ViewSwitch } from '../components/ViewSwitch';
import { useModel } from '../session';

/**
 * Organigramm: Baum über die Verknüpfung auf dasselbe Modell (z. B. übergeordnete Abteilung, Vorgesetzte/r).
 * Je Knoten optional die zugeordneten Datensätze (z. B. Mitarbeiter einer Abteilung).
 * Am Bildschirm von oben nach unten, auf dem Handy eingerückt untereinander.
 */
interface OrgNode {
  rec: Rec;
  children: OrgNode[];
  members: Rec[];
  /** Knoten oder ein Nachfahre passt zur Suche */
  hit: boolean;
  /** Knoten selbst (oder eines seiner Mitglieder) passt zur Suche */
  self: boolean;
}

const MEMBERS_SHOWN = 5;

export default function OrgChartView({ def }: { def: ModelMeta }) {
  const org = def.orgChart!;
  const memberDef = useModel(org.members?.relation ?? '');
  const [params, setParams] = useSearchParams();
  const q = (params.get('q') ?? '').trim().toLowerCase();
  // zugeklappte Knoten; null = Anfangszustand (große Bäume ab der dritten Ebene zu)
  const [foldedState, setFolded] = useState<Set<number> | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [openMembers, setOpenMembers] = useState<Set<number>>(new Set());

  const records = useQuery({
    queryKey: ['list', def.name, 'org'],
    queryFn: () => api<ListResult>(`/models/${def.name}?limit=2000`),
  });
  const members = useQuery({
    queryKey: ['list', org.members?.relation, 'org-members'],
    queryFn: () => api<ListResult>(`/models/${org.members!.relation}?limit=2000`),
    enabled: !!org.members && !!memberDef,
  });

  const display = (r: Rec, d: ModelMeta | undefined) => String(r[d?.displayField ?? 'name'] ?? r.name ?? `#${r.id}`);
  const sub = (r: Rec, key: string | undefined) => {
    if (!key) return '';
    const shown = (r._display as Record<string, string> | undefined)?.[key];
    return String(shown ?? r[key] ?? '');
  };

  const leadIsMember = !!org.members && def.fields.find((f) => f.key === org.subtitle)?.relation === org.members.relation;
  const roots = useMemo(() => {
    const items = records.data?.items ?? [];
    const byId = new Map<number, OrgNode>(items.map((r) => [r.id as number, { rec: r, children: [], members: [], hit: !q, self: false }]));
    if (org.members) {
      for (const m of members.data?.items ?? []) {
        const n = byId.get(m[org.members.inverse] as number);
        if (n) n.members.push(m);
      }
    }
    // Wurzel = ohne übergeordneten Knoten oder mit einem, der nicht sichtbar ist; Ringe brechen wir auf
    const out: OrgNode[] = [];
    for (const n of byId.values()) {
      let parent = byId.get(n.rec[org.parent] as number);
      for (let p = parent, seen = new Set([n.rec.id]); p; p = byId.get(p.rec[org.parent] as number)) {
        if (seen.has(p.rec.id)) {
          parent = undefined;
          break;
        }
        seen.add(p.rec.id);
      }
      (parent ? parent.children : out).push(n);
    }
    const name = (n: OrgNode) => display(n.rec, def);
    const mark = (n: OrgNode): boolean => {
      n.children.sort((a, b) => name(a).localeCompare(name(b), 'de'));
      // Leitung zuerst (wenn die Unterzeile auf ein Mitglied zeigt), dann nach Namen
      const lead = leadIsMember ? n.rec[org.subtitle!] : undefined;
      n.members.sort((a, b) => Number(b.id === lead) - Number(a.id === lead) || display(a, memberDef).localeCompare(display(b, memberDef), 'de'));
      const childHit = n.children.map(mark).some(Boolean);
      if (q) {
        const text = [name(n), sub(n.rec, org.subtitle), ...n.members.map((m) => `${display(m, memberDef)} ${sub(m, org.members?.subtitle)}`)];
        n.self = text.some((t) => t.toLowerCase().includes(q));
        n.hit = n.self || childHit;
      }
      return n.hit;
    };
    out.sort((a, b) => name(a).localeCompare(name(b), 'de'));
    out.forEach(mark);
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [records.data, members.data, q, def, memberDef]);

  const allIds = (ns: OrgNode[]): number[] => ns.flatMap((n) => (n.children.length ? [n.rec.id as number, ...allIds(n.children)] : []));
  const twoLevels = () => new Set(roots.flatMap((r) => allIds(r.children)));
  const total0 = records.data?.items.length ?? 0;
  const folded = foldedState ?? (total0 > 12 ? twoLevels() : new Set<number>());
  // breiter als der Bildschirm: mittig auf die oberste Ebene
  const loaded = !!records.data;
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && el.scrollWidth > el.clientWidth) el.scrollLeft = (el.scrollWidth - el.clientWidth) / 2;
  }, [loaded]);
  const total = records.data?.items.length ?? 0;
  const memberCount = members.data?.items.length ?? 0;

  const toggle = (set: Set<number>, id: number) => {
    const next = new Set(set);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  };

  const renderNode = (n: OrgNode, depth: number) => {
    const id = n.rec.id as number;
    if (!n.hit) return null;
    const kids = n.children.filter((c) => c.hit);
    const isFolded = folded.has(id) && !q;
    const subtitle = sub(n.rec, org.subtitle);
    const showAll = openMembers.has(id) || (!!q && n.self);
    const shownMembers = showAll ? n.members : n.members.slice(0, MEMBERS_SHOWN);
    return (
      <li key={id} className={depth === 0 ? 'org-root' : undefined}>
        <div className={`org-card${q && n.self ? ' is-hit' : ''}`}>
          <Link to={`/m/${def.name}/${id}`} className="org-name">
            {!org.members && <Initials name={display(n.rec, def)} />}
            <span>
              <strong>{display(n.rec, def)}</strong>
              {subtitle && <span className="org-sub">{subtitle}</span>}
            </span>
          </Link>
          {n.members.length > 0 && (
            <ol className="org-members" aria-label={`${memberDef?.labelPlural ?? 'Mitglieder'} in ${display(n.rec, def)}`}>
              {shownMembers.map((m) => {
                const text = `${display(m, memberDef)} ${sub(m, org.members?.subtitle)}`.toLowerCase();
                return (
                  <li key={m.id as number} className={[q && text.includes(q) ? 'is-hit' : '', leadIsMember && m.id === n.rec[org.subtitle!] ? 'is-lead' : ''].filter(Boolean).join(' ') || undefined}>
                    <Link to={`/m/${org.members!.relation}/${m.id}`}>
                      <Initials name={display(m, memberDef)} />
                      <span>
                        {display(m, memberDef)}
                        {org.members?.subtitle && sub(m, org.members.subtitle) && <span className="org-sub">{sub(m, org.members.subtitle)}</span>}
                      </span>
                    </Link>
                  </li>
                );
              })}
              {n.members.length > MEMBERS_SHOWN && !(q && n.self) && (
                <li>
                  <button type="button" className="org-more" onClick={() => setOpenMembers(toggle(openMembers, id))}>
                    {showAll ? 'Weniger zeigen' : `${n.members.length - MEMBERS_SHOWN} weitere zeigen`}
                  </button>
                </li>
              )}
            </ol>
          )}
          {kids.length > 0 && (
            <button
              type="button"
              className="org-fold"
              aria-expanded={!isFolded}
              title={isFolded ? 'Aufklappen' : 'Zuklappen'}
              onClick={() => setFolded(toggle(folded, id))}
            >
              {isFolded ? `+${countBelow(n)}` : '−'}
            </button>
          )}
        </div>
        {kids.length > 0 && !isFolded && <ul>{kids.map((c) => renderNode(c, depth + 1))}</ul>}
      </li>
    );
  };

  const anyHit = roots.some((r) => r.hit);

  return (
    <div className="page org-page">
      <PageHead
        icon={def.icon}
        app={def.app}
        title={def.labelPlural}
        sub={
          total
            ? `${total} ${total === 1 ? def.label : def.labelPlural}${org.members && memberDef ? `, ${memberCount} ${memberCount === 1 ? memberDef.label : memberDef.labelPlural}` : ''}`
            : undefined
        }
      >
        <ViewSwitch def={def} current="org" />
          <AdjustLink def={def} />
        <input
          type="search"
          className="search"
          placeholder="Im Organigramm suchen …"
          aria-label="Im Organigramm suchen"
          defaultValue={params.get('q') ?? ''}
          onChange={(e) => {
            const next = new URLSearchParams(params);
            if (e.target.value) next.set('q', e.target.value);
            else next.delete('q');
            setParams(next, { replace: true });
          }}
        />
        <div className="btn-group" role="group" aria-label="Ebenen">
          <button type="button" className="btn" onClick={() => setFolded(new Set())}>
            Alle aufklappen
          </button>
          <button type="button" className="btn" onClick={() => setFolded(twoLevels())}>
            Zuklappen
          </button>
        </div>
      </PageHead>

      {records.error ? (
        <p className="banner error">{String((records.error as Error).message)}</p>
      ) : records.isLoading ? (
        <p className="muted">Organigramm wird geladen …</p>
      ) : !total ? (
        <p className="muted">
          Noch keine {def.labelPlural}. <Link to={`/m/${def.name}/new`}>{def.label} anlegen</Link>
        </p>
      ) : !anyHit ? (
        <p className="muted">Nichts gefunden für „{params.get('q')}“.</p>
      ) : (
        <div className="org-scroll" ref={scroller}>
          <ul className="org-tree">{roots.map((r) => renderNode(r, 0))}</ul>
        </div>
      )}
    </div>
  );
}

const countBelow = (n: OrgNode): number => n.children.reduce((s, c) => s + 1 + countBelow(c), 0);

function Initials({ name }: { name: string }) {
  const text = name
    .split(/\s+/)
    .filter((w) => /^\p{L}/u.test(w))
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('');
  return (
    <span className="org-initials" aria-hidden>
      {text}
    </span>
  );
}
