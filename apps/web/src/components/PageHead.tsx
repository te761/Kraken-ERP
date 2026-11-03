import { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { AppIcon } from './AppIcon';

/**
 * Einheitlicher Seitenkopf für alle Ansichten: App-Kachel, Pfad (Bereich › Liste), Titel, Unterzeile, Werkzeugleiste.
 */
export function PageHead(props: {
  icon?: string;
  app: string;
  title: ReactNode;
  /** Pfad über dem Titel; letzter Eintrag ohne Link */
  crumbs?: { label: string; to?: string }[];
  sub?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header className="page-head">
      <div className="page-title">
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
