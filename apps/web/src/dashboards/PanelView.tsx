import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowDownRight, ArrowUpRight, GripVertical, Minus, Pencil, Trash2 } from 'lucide-react';
import { api } from '../api';
import { modelLink } from '../apps';
import { EChart, themeColors } from './EChart';
import { formatBucket, formatCell, formatNumber, type Panel, type QueryResult, type Range, SERIES_DARK, SERIES_LIGHT } from './types';

/**
 * Ein Panel: lädt seine Daten (gespeichert über Dashboard + Panel, sonst direkt) und zeigt Kennzahl, Diagramm,
 * Tabelle oder Liste. Im Bearbeiten-Modus mit Griff zum Verschieben, Bearbeiten und Entfernen.
 */
export function PanelView(props: {
  panel: Panel;
  range: Range;
  /** oben gewählter Geschäftsbereich (null = alle) */
  area?: number | null;
  /** gespeichertes Panel dieses Dashboards (sonst wird das Panel selbst geschickt, z. B. in der Vorschau) */
  dashboardId?: number;
  editing?: boolean;
  onEdit?: () => void;
  onRemove?: () => void;
}) {
  const { panel, range } = props;
  const area = props.area ?? null;
  const stored = props.dashboardId !== undefined;
  const q = useQuery({
    queryKey: stored ? ['panel', props.dashboardId, panel.id, range, area] : ['panel-adhoc', JSON.stringify(panel), range, area],
    queryFn: () =>
      api<QueryResult>('/dashboards/query', {
        method: 'POST',
        body: stored ? { dashboardId: props.dashboardId, panelId: panel.id, range, businessAreaId: area } : { panel, range, businessAreaId: area },
      }),
    retry: false,
    staleTime: 60_000,
  });
  const navigate = useNavigate();
  const link = panel.options.link;

  return (
    <section className={`dash-panel type-${panel.type}${link && !props.editing ? ' has-link' : ''}`} aria-label={panel.title || 'Panel'}>
      <header className="dash-panel-head">
        {props.editing && <GripVertical size={16} className="drag-grip" aria-hidden />}
        <h3 title={panel.options.description}>
          {link && !props.editing ? <Link to={link}>{panel.title || 'Ohne Titel'}</Link> : panel.title || 'Ohne Titel'}
        </h3>
        {q.data?.allCompanies && (
          <span className="dash-area-ignored" title="Diese SQL-Abfrage schränkt nicht auf deine Unternehmen ein – sie zeigt die Daten aller Unternehmen">
            alle Unternehmen
          </span>
        )}
        {q.data?.areaIgnored && (
          <span className="dash-area-ignored" title="Dieser Bereich kennt keinen Geschäftsbereich – das Panel zeigt alle">
            alle Bereiche
          </span>
        )}
        {props.editing && (
          <span className="dash-panel-tools">
            <button type="button" className="icon-btn" onClick={props.onEdit} aria-label={`${panel.title} bearbeiten`} title="Bearbeiten">
              <Pencil size={15} />
            </button>
            <button type="button" className="icon-btn" onClick={props.onRemove} aria-label={`${panel.title} entfernen`} title="Entfernen">
              <Trash2 size={15} />
            </button>
          </span>
        )}
      </header>
      <div className="dash-panel-body" onClick={() => link && !props.editing && panel.type === 'stat' && navigate(link)}>
        {q.isLoading ? (
          <div className="dash-skeleton" aria-label="Lädt" />
        ) : q.isError ? (
          <p className="dash-error">{(q.error as Error).message}</p>
        ) : q.data ? (
          <PanelBody panel={panel} data={q.data} />
        ) : null}
      </div>
    </section>
  );
}

function PanelBody({ panel, data }: { panel: Panel; data: QueryResult }) {
  const unit = panel.options.unit;
  switch (panel.type) {
    case 'stat':
      return <Stat panel={panel} data={data} />;
    case 'table':
      return <Table data={data} unit={unit} />;
    case 'list':
      return <RecordList data={data} unit={unit} />;
    default:
      return <Chart panel={panel} data={data} />;
  }
}

function Stat({ panel, data }: { panel: Panel; data: QueryResult }) {
  const value = Number(data.rows[0]?.[0] ?? 0);
  const prev = data.previous;
  let delta: { pct: number | null; good: boolean | null } | null = null;
  if (prev !== undefined && prev !== null) {
    const diff = value - prev;
    const pct = prev === 0 ? null : (diff / Math.abs(prev)) * 100;
    delta = { pct, good: diff === 0 ? null : (diff > 0) !== !!panel.options.lowerIsBetter };
  }
  const Icon = !delta || delta.good === null ? Minus : (value > (prev ?? 0)) ? ArrowUpRight : ArrowDownRight;
  return (
    <div className="dash-stat">
      <strong className="num">{formatNumber(value, panel.options.unit)}</strong>
      {delta && (
        <span className={`dash-delta ${delta.good === null ? 'same' : delta.good ? 'good' : 'bad'}`}>
          <Icon size={15} aria-hidden />
          {delta.pct === null ? (prev === 0 && value !== 0 ? 'neu' : '±0') : `${delta.pct > 0 ? '+' : ''}${delta.pct.toLocaleString('de-DE', { maximumFractionDigits: 1 })} %`}
          <span className="muted"> ggü. Vorzeitraum ({formatNumber(prev, panel.options.unit)})</span>
        </span>
      )}
    </div>
  );
}

function Table({ data, unit }: { data: QueryResult; unit?: Panel['options']['unit'] }) {
  if (!data.rows.length) return <p className="dash-empty">Keine Daten im Zeitraum.</p>;
  return (
    <div className="dash-table-wrap">
      <table className="dash-table">
        <thead>
          <tr>
            {data.columns.map((c) => (
              <th key={c.key} className={c.type === 'number' ? 'right' : undefined}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.rows.map((r, i) => (
            <tr key={i}>
              {r.map((v, j) => (
                <td key={j} className={data.columns[j]?.type === 'number' ? 'right num' : undefined}>
                  {formatCell(v, data.columns[j]?.type ?? 'text', unit)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function RecordList({ data, unit }: { data: QueryResult; unit?: Panel['options']['unit'] }) {
  if (!data.rows.length) return <p className="dash-empty">Keine Einträge.</p>;
  return (
    <ul className="dash-list">
      {data.rows.map((r, i) => {
        const id = data.links?.ids[i];
        const body = (
          <>
            <span className="dash-list-title">{String(r[0] ?? '')}</span>
            <span className="muted num">{formatCell(r[1], data.columns[1]?.type ?? 'text')}</span>
            {r.length > 2 && <span className="num dash-list-value">{formatCell(r[2], 'number', unit)}</span>}
          </>
        );
        return <li key={i}>{data.links && id ? <Link to={`${modelLink(data.links.model)}/${id}`}>{body}</Link> : <span>{body}</span>}</li>;
      })}
    </ul>
  );
}

function Chart({ panel, data }: { panel: Panel; data: QueryResult }) {
  const option = useMemo(() => buildOption(panel, data), [panel, data]);
  if (!data.rows.length) return <p className="dash-empty">Keine Daten im Zeitraum.</p>;
  return <EChart option={option} label={`${panel.title}: Diagramm`} />;
}

function buildOption(panel: Panel, data: QueryResult) {
  const t = themeColors();
  const palette = t.dark ? SERIES_DARK : SERIES_LIGHT;
  const unit = panel.options.unit;
  const font = { fontFamily: 'Barlow, system-ui, sans-serif', color: t.ink2, fontSize: 12 };
  const tooltip = {
    backgroundColor: t.surface,
    borderColor: t.line,
    textStyle: { ...font, color: t.ink, fontSize: 13 },
    valueFormatter: (v: unknown) => formatNumber(v, unit),
  };
  if (panel.type === 'pie') {
    const items = data.rows.map((r) => ({ name: String(r[0] ?? '—'), value: Number(r[1] ?? 0) }));
    return {
      color: palette,
      textStyle: font,
      tooltip: { ...tooltip, trigger: 'item' },
      legend: { type: 'scroll', orient: 'vertical', right: 0, top: 'middle', textStyle: font, icon: 'circle', itemWidth: 9, itemHeight: 9 },
      series: [
        {
          type: 'pie',
          radius: ['52%', '78%'],
          center: ['35%', '50%'],
          itemStyle: { borderColor: t.surface, borderWidth: 2, borderRadius: 4 },
          label: { show: false },
          data: items,
        },
      ],
    };
  }
  const x = data.rows.map((r) => r[0]);
  const isTime = data.columns[0]?.type === 'date' || data.columns[0]?.type === 'datetime';
  const labels = isTime ? x.map((v) => formatBucket(v, x)) : x.map((v) => String(v ?? '—'));
  const series = data.columns.slice(1).map((c, i) => ({
    name: c.label,
    type: panel.type === 'line' ? 'line' : 'bar',
    data: data.rows.map((r) => Number(r[i + 1] ?? 0)),
    stack: panel.options.stacked ? 'all' : undefined,
    smooth: false,
    showSymbol: panel.type === 'line' && data.rows.length <= 14,
    symbolSize: 8,
    lineStyle: { width: 2 },
    barMaxWidth: 36,
    itemStyle: panel.type === 'bar' ? { borderRadius: panel.options.stacked ? 0 : [4, 4, 0, 0], borderColor: t.surface, borderWidth: panel.options.stacked ? 1 : 0 } : undefined,
    emphasis: { focus: 'series' },
  }));
  // Balken ohne Zeitachse und mit langen Beschriftungen liegen besser waagerecht
  const horizontal = panel.type === 'bar' && !isTime && labels.some((l) => l.length > 10);
  const catAxis = {
    type: 'category',
    data: horizontal ? [...labels].reverse() : labels,
    axisLine: { lineStyle: { color: t.line } },
    axisTick: { show: false },
    axisLabel: { ...font, hideOverlap: true, width: horizontal ? 130 : undefined, overflow: 'truncate' },
  };
  const valAxis = {
    type: 'value',
    splitLine: { lineStyle: { color: t.line, type: 'dashed' } },
    axisLabel: { ...font, formatter: (v: number) => formatNumber(v, unit, true) },
  };
  return {
    color: palette,
    textStyle: font,
    grid: { left: 8, right: 16, top: series.length > 1 ? 34 : 12, bottom: 4, containLabel: true },
    tooltip: { ...tooltip, trigger: 'axis', axisPointer: { type: panel.type === 'line' ? 'line' : 'shadow', lineStyle: { color: t.ink3 } } },
    legend: series.length > 1 ? { top: 0, left: 0, textStyle: font, icon: 'roundRect', itemWidth: 12, itemHeight: 4 } : undefined,
    xAxis: horizontal ? valAxis : catAxis,
    yAxis: horizontal ? catAxis : valAxis,
    series: horizontal ? series.map((s) => ({ ...s, data: [...s.data].reverse(), itemStyle: { ...s.itemStyle, borderRadius: [0, 4, 4, 0] } })) : series,
  };
}
