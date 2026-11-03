import { useQueries } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, ListResult } from '../api';
import { groupByApp } from '../components/Layout';
import { useMeta, useSession } from '../session';

export function Home() {
  const { me } = useSession();
  const { data: models = [] } = useMeta();
  const visible = models.filter((m) => !m.hideInMenu);
  const counts = useQueries({
    queries: visible.map((m) => ({
      queryKey: ['count', m.name],
      queryFn: () => api<ListResult>(`/models/${m.name}?limit=1`),
    })),
  });
  const countOf = (name: string) => counts[visible.findIndex((m) => m.name === name)]?.data?.total;

  return (
    <div className="page">
      <header className="page-head">
        <h1>Guten Tag, {me?.name.split(' ')[0]}</h1>
      </header>
      <div className="home-apps">
        {groupByApp(models).map(([app, list]) => (
          <section className="home-app" key={app}>
            <h2>{app}</h2>
            <ul>
              {list.map((m) => (
                <li key={m.name}>
                  <Link to={`/m/${m.name}`}>
                    <span>{m.labelPlural}</span>
                    <span className="num">{countOf(m.name) ?? '–'}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}
