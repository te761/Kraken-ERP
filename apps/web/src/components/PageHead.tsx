import { ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { AppIcon } from './AppIcon';

/**
 * Einheitlicher Seitenkopf für alle Ansichten: Zurück, App-Kachel, Pfad (Bereich › Liste), Titel, Unterzeile, Werkzeugleiste.
 */
export function PageHead(props: {
  icon?: string;
  app: string;
  title: ReactNode;
  /** Pfad über dem Titel; letzter Eintrag ohne Link */
  crumbs?: { label: string; to?: string }[];
  sub?: ReactNode;
  children?: ReactNode;
  /** Ziel für „Zurück“, wenn es keine vorige Seite gibt (Standard: letzter Pfad-Eintrag mit Link, sonst Hauptmenü) */
  back?: string;
}) {
  return (
    <header className="page-head">
      <div className="page-title">
        <BackButton fallback={props.back ?? [...(props.crumbs ?? [])].reverse().find((c) => c.to)?.to ?? '/'} />
        <AppIcon icon={props.icon} app={props.app} size={44} />
        <div>
          <nav className="crumbs" aria-label="Pfad">
            {(props.crumbs ?? [{ label: props.app }]).map((c, i) => (
              <span key={i}>
                {i > 0 && <span className="crumb-sep" aria-hidden> › </span>}
                {c.to ? <Link to={c.to}>{c.label}</Link> : c.label}
              </span>
            ))}
          </nav>
          <h1>{props.title}</h1>
          {props.sub && <p className="page-sub">{props.sub}</p>}
        </div>
      </div>
      {props.children && <div className="toolbar">{props.children}</div>}
    </header>
  );
}

/** Zurück zur vorigen Seite in Kraken; kam man direkt (Link, Lesezeichen), dann eine Ebene nach oben */
export function BackButton({ fallback }: { fallback: string }) {
  const navigate = useNavigate();
  const inApp = ((window.history.state as { idx?: number } | null)?.idx ?? 0) > 0;
  return (
    <button type="button" className="back-btn" onClick={() => (inApp ? navigate(-1) : navigate(fallback))} title="Zurück" aria-label="Zurück">
      <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true">
        <path d="M12.5 4 6.5 10l6 6" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  );
}
