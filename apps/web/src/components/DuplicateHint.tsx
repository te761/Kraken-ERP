import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import { modelLink } from '../apps';

interface Hit {
  model: string;
  label: string;
  id: number;
  title: string;
  subtitle: string | null;
  reasons: string[];
}

const KEYS = ['name', 'companyName', 'contactName', 'email', 'phone', 'mobile'];

/**
 * Hinweis beim Anlegen/Ändern von Kontakten und Leads: gibt es das schon? (gleiche E-Mail, Telefonnummer, ähnlicher Name)
 * Nur ein Hinweis – speichern geht trotzdem. Bei Leads lässt sich ein gefundener Kontakt direkt übernehmen.
 */
export function DuplicateHint(props: {
  model: string;
  id?: number;
  values: Record<string, unknown>;
  /** nur prüfen, wenn diese Felder eingegeben/geändert wurden */
  touched: boolean;
  onUseContact?: (id: number, name: string) => void;
}) {
  const relevant = Object.fromEntries(KEYS.filter((k) => typeof props.values[k] === 'string' && props.values[k]).map((k) => [k, props.values[k]]));
  const key = JSON.stringify(relevant);
  const [debounced, setDebounced] = useState(key);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(key), 500);
    return () => clearTimeout(t);
  }, [key]);
  const res = useQuery({
    queryKey: ['duplicates', props.model, props.id, debounced],
    queryFn: () => api<Hit[]>('/search/duplicates', { method: 'POST', body: { model: props.model, id: props.id, values: JSON.parse(debounced) } }),
    enabled: props.touched && debounced !== '{}',
    staleTime: 30_000,
  });
  const hits = props.touched ? (res.data ?? []) : [];
  if (!hits.length) return null;
  return (
    <div className="banner warn duplicate-hint" role="status">
      <strong>Gibt es das schon?</strong>
      <ul>
        {hits.map((h) => (
          <li key={`${h.model}${h.id}`}>
            <span className="muted">{h.label}:</span>{' '}
            <a href={`${modelLink(h.model)}/${h.id}`} target="_blank" rel="noopener">
              {h.title}
            </a>
            {h.subtitle && <span className="muted"> ({h.subtitle})</span>} – {h.reasons.join(', ')}
            {h.model === 'partner' && props.model !== 'partner' && props.onUseContact && !props.values.partnerId && (
              <button type="button" className="link-btn" onClick={() => props.onUseContact!(h.id, h.title)}>
                diesen Kontakt verwenden
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
