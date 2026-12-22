/**
 * „Anpassen“ an Formular und Liste: zur Einrichtung des Bereichs unter Einstellungen › Formulare und Listen –
 * vorhandene öffnen oder neue mit dem Bereich vorbelegen. #liste springt zum Abschnitt „Liste“.
 */
import { useEffect, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { api, ListResult } from '../api';

export function ViewAdjust() {
  const { model = '' } = useParams();
  const { hash } = useLocation();
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<ListResult>(`/models/view_setting?f.model=${encodeURIComponent(model)}&limit=1`)
      .then((r) => {
        const id = r.items[0]?.id;
        navigate(id ? `/m/view_setting/${id}${hash}` : `/m/view_setting/new?default.model=${encodeURIComponent(model)}${hash}`, { replace: true });
      })
      .catch((e) => setError((e as Error).message));
  }, [model, hash, navigate]);
  return <div className="page">{error ? <p className="banner error">{error}</p> : <p className="muted">Lädt …</p>}</div>;
}
