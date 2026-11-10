import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useLocation, useNavigate } from 'react-router-dom';
import { Search, X } from 'lucide-react';
import { api } from '../api';
import { modelLink } from '../apps';
import { AppIcon } from './AppIcon';

interface Group {
  model: string;
  label: string;
  app: string;
  icon?: string;
  more: boolean;
  items: { id: number; title: string; subtitle: string | null }[];
}

/**
 * Suche über alles (Menüleiste): Strg+K oder „/“ öffnet. Treffer je Bereich, Tippfehler und Umlaute egal
 * (Server: src/search/search.ts). Pfeiltasten wählen, Enter öffnet, Esc schließt.
 */
export function GlobalSearch() {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [term, setTerm] = useState('');
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const location = useLocation();

  useEffect(() => {
    const t = setTimeout(() => setTerm(q.trim()), 180);
    return () => clearTimeout(t);
  }, [q]);
  useEffect(() => setOpen(false), [location.pathname, location.search]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLElement && (e.target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName));
      if ((e.key === 'k' && (e.ctrlKey || e.metaKey)) || (e.key === '/' && !typing)) {
        e.preventDefault();
        setOpen(true);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => {
    if (open) setTimeout(() => input.current?.select(), 0);
  }, [open]);

  const res = useQuery({
    queryKey: ['search', term],
    queryFn: () => api<Group[]>(`/search?q=${encodeURIComponent(term)}`),
    enabled: open && term.length >= 2,
    staleTime: 10_000,
  });
  const groups = useMemo(() => res.data ?? [], [res.data]);
  const flat = useMemo(() => groups.flatMap((g) => g.items.map((i) => ({ g, i }))), [groups]);
  useEffect(() => setActive(0), [term]);

  const go = (model: string, id: number) => {
    setOpen(false);
    navigate(`${modelLink(model)}/${id}`);
  };

  return (
    <>
      <button type="button" className="topbar-search" onClick={() => setOpen(true)} title="Suchen (Strg+K)" aria-label="Suchen">
        <Search size={17} aria-hidden />
        <span className="topbar-search-label">Suchen …</span>
        <kbd>Strg K</kbd>
      </button>
      {open && (
        <div className="search-overlay" onMouseDown={(e) => e.target === e.currentTarget && setOpen(false)}>
          <div className="search-panel" role="dialog" aria-label="Suche über alles">
            <div className="search-field">
              <Search size={18} aria-hidden />
              <input
                ref={input}
                type="text"
                autoComplete="off"
                value={q}
                placeholder="Kunden, Rechnungen, Verträge, Aufgaben, Geräte …"
                aria-label="Suchbegriff"
                aria-controls="search-results"
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setOpen(false);
                  else if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setActive((a) => Math.min(a + 1, flat.length - 1));
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setActive((a) => Math.max(a - 1, 0));
                  } else if (e.key === 'Enter' && flat[active]) go(flat[active].g.model, flat[active].i.id);
                }}
              />
              <button type="button" className="icon-btn" onClick={() => setOpen(false)} aria-label="Schließen">
                <X size={18} />
              </button>
            </div>
            <div className="search-results" id="search-results">
              {term.length < 2 ? (
                <p className="muted search-hint">Mindestens zwei Zeichen. Tippfehler und Umlaute sind egal – „Muller“ findet „Müller“.</p>
              ) : res.isError ? (
                <p className="banner error">{(res.error as Error).message}</p>
              ) : res.isLoading ? (
                <p className="muted search-hint">Sucht …</p>
              ) : !groups.length ? (
                <p className="muted search-hint">Nichts gefunden zu „{term}“.</p>
              ) : (
                groups.map((g) => (
                  <section key={g.model} className="search-group">
                    <h3>
                      <AppIcon icon={g.icon} app={g.app} size={22} />
                      <span>{g.label}</span>
                      {g.more && (
                        <button type="button" className="link-btn" onClick={() => (setOpen(false), navigate(`/m/${g.model}?q=${encodeURIComponent(term)}`))}>
                          alle anzeigen
                        </button>
                      )}
                    </h3>
                    <ul>
                      {g.items.map((i) => {
                        const idx = flat.findIndex((f) => f.g === g && f.i === i);
                        return (
                          <li key={i.id}>
                            <button type="button" className={idx === active ? 'is-active' : undefined} onMouseEnter={() => setActive(idx)} onClick={() => go(g.model, i.id)}>
                              <strong>{i.title}</strong>
                              {i.subtitle && <span className="muted">{i.subtitle}</span>}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
