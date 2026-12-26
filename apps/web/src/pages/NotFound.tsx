import { Link } from 'react-router-dom';
import { PageHead } from '../components/PageHead';

/** Unbekannte Adresse oder ein Bereich, den es nicht gibt bzw. den man nicht sehen darf */
export function NotFound({ area }: { area?: boolean }) {
  return (
    <div className="page">
      <PageHead app="Kraken" title={area ? 'Bereich nicht gefunden' : 'Seite nicht gefunden'} />
      <p>{area ? 'Diesen Bereich gibt es nicht oder Ihnen fehlen die Rechte.' : 'Diese Adresse gibt es in Kraken nicht. Vielleicht ist sie veraltet oder hat einen Tippfehler.'}</p>
      <Link className="btn" to="/">
        Zur Startseite
      </Link>
    </div>
  );
}
