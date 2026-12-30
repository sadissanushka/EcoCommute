'use client';
import { useEffect, useState } from 'react';
import dynamic from 'next/dynamic';
import { Shield, AlertTriangle, CheckCircle, RefreshCw, Radio, X } from 'lucide-react';
import { Incident, monitor, Snapshot } from '@/lib/monitoring';
import { useMonitor } from './useMonitor';

const IncidentMap = dynamic(() => import('./IncidentMap'), { ssr: false });
const cards = [
  ['active', 'Active emergencies'],
  ['pending', 'Unacknowledged SOS'],
  ['warnings', 'Route warnings'],
  ['alerts', 'Admin alerts'],
  ['today', 'Resolved today'],
] as const;
const input =
  'border border-outline-variant/60 rounded-xl bg-surface-container-lowest dark:bg-zinc-900 p-2 text-sm min-w-0';
const action = 'rounded-xl py-2 px-3 text-sm bg-primary text-white font-semibold disabled:opacity-50';
const PAGE_SIZE = 20;
const EMPTY_ROUTE: Array<{ lat: number; lng: number }> = [];
const date = (timestamp: string) => new Date(timestamp).toLocaleString();
const distance = (item: Incident) => (item.distance_m == null ? '—' : Math.round(item.distance_m) + ' m');
const label = { manual: 'Manual SOS', auto_anomaly: 'Automatic SOS', deviation: 'Route deviation' };
function Severity({ item }: { item: Incident }) {
  const resolved = item.status === 'resolved';
  const Icon = resolved || item.level === 'normal' ? CheckCircle : AlertTriangle;
  const color = resolved
    ? 'text-slate-600 bg-slate-100'
    : {
        normal: 'text-emerald-800 bg-emerald-50',
        warning: 'text-amber-800 bg-amber-50',
        admin_alert: 'text-orange-800 bg-orange-50',
        sos: 'text-red-800 bg-red-50',
      }[item.level];
  return (
    <span
      className={
        'inline-flex gap-1 items-center rounded-full px-2 py-1 uppercase text-xs font-semibold ' + color
      }
    >
      <Icon size={14} />
      {item.level.replace('_', ' ')}
    </span>
  );
}

export default function SafetyPage() {
  const [data, setData] = useState<Snapshot>();
  const [filters, setFilters] = useState({ status: 'active', trigger: '', tripId: '', from: '', to: '' });
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision((v) => v + 1);
  const [toast, notify] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [selected, select] = useState<Incident>();
  const [context, setContext] = useState<Awaited<ReturnType<typeof monitor.context>>>();
  const [detailError, setDetailError] = useState(false);
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const { connection, position } = useMonitor(refresh, notify, selected?.trip_id);
  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => notify(''), 4000);
    return () => clearTimeout(id);
  }, [toast]);
  useEffect(() => {
    let current = true;
    setLoading(true);
    setError('');
    const params = new URLSearchParams({ offset: String(offset), limit: String(PAGE_SIZE) });
    for (const [key, value] of Object.entries(filters)) {
      if (!value) continue;
      if (key === 'from' || key === 'to') {
        const day = new Date(value + 'T00:00:00+05:30');
        if (key === 'to') day.setUTCDate(day.getUTCDate() + 1);
        params.set(key, day.toISOString());
      } else params.set(key, value);
    }
    monitor
      .snapshot(params)
      .then((result) => {
        if (current) setData(result);
      })
      .catch(() => {
        if (current) setError('Could not load incidents. Check your connection and filters.');
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [filters, offset, revision]);
  const key = selected?.key;
  useEffect(() => {
    if (!key) return;
    let current = true;
    setDetailError(false);
    monitor
      .snapshot(new URLSearchParams({ key, status: 'all' }))
      .then(async (result) => {
        const item = result.items[0];
        if (!item) throw Error();
        const details = item.trip_id ? await monitor.context(item.trip_id) : undefined;
        if (current) {
          select(item);
          setContext(details);
        }
      })
      .catch(() => {
        if (current) setDetailError(true);
      });
    return () => {
      current = false;
    };
  }, [key, revision]);
  function filter(field: string, value: string) {
    setOffset(0);
    setFilters((f) => ({ ...f, [field]: value }));
  }
  async function change(resolve: boolean) {
    if (!selected || saving) return;
    if (resolve && !window.confirm('Resolve SOS #' + selected.id + ' with this note?')) return;
    setSaving(true);
    try {
      await monitor.change(selected.id, resolve ? note.trim() : undefined);
      notify(resolve ? 'Incident resolved' : 'Incident acknowledged');
      setNote('');
      refresh();
    } catch {
      notify('Action failed. Check the incident status and retry.');
      refresh();
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="space-y-5 text-on-surface dark:text-zinc-100">
      <header className="flex gap-3 flex-wrap justify-between items-center">
        <div>
          <h1 className="font-bold text-2xl tracking-tight">Safety & Emergency Monitoring</h1>
          <p className="text-sm opacity-70">Company incidents and live route deviations</p>
        </div>
        <div className="flex gap-3 items-center text-sm">
          <Radio size={16} className={connection === 'Connected' ? 'text-green-600' : 'text-amber-600'} />
          {connection}
          <button aria-label="Refresh incidents" onClick={refresh}>
            <RefreshCw size={16} />
          </button>
        </div>
      </header>
      <div className="grid grid-cols-2 xl:grid-cols-5 gap-3">
        {cards.map(([key, title]) => (
          <div
            key={key}
            className="bg-white dark:bg-zinc-900 border border-outline-variant/30 rounded-2xl p-4 shadow-sm"
          >
            <div className="text-xs font-semibold opacity-75">{title}</div>
            <div className="flex items-center justify-between mt-3">
              <strong className="text-3xl">{data?.summary[key] ?? '—'}</strong>
              <Shield
                size={20}
                className={
                  key === 'today'
                    ? 'text-green-600'
                    : key === 'active' || key === 'pending'
                      ? 'text-error'
                      : 'text-amber-600'
                }
              />
            </div>
          </div>
        ))}
      </div>
      <section className="rounded-2xl bg-white dark:bg-zinc-900 border border-outline-variant/30 shadow-sm overflow-hidden">
        <div className="p-4 grid sm:grid-cols-2 xl:grid-cols-5 gap-3">
          <select
            aria-label="Incident status"
            className={input}
            value={filters.status}
            onChange={(e) => filter('status', e.target.value)}
          >
            {['active', 'all', 'open', 'acknowledged', 'resolved'].map((s) => (
              <option key={s} value={s}>
                {s === 'all' ? 'All incidents' : s[0].toUpperCase() + s.slice(1)}
              </option>
            ))}
          </select>
          <select
            aria-label="Incident type"
            className={input}
            value={filters.trigger}
            onChange={(e) => filter('trigger', e.target.value)}
          >
            <option value="">All types</option>
            {Object.entries(label).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
          <input
            aria-label="Trip ID"
            placeholder="Trip ID"
            type="number"
            min="1"
            className={input}
            value={filters.tripId}
            onChange={(e) => filter('tripId', e.target.value)}
          />
          {(['from', 'to'] as const).map((k) => (
            <label key={k} className={input + ' flex gap-1 capitalize'}>
              {k}
              <input
                className="min-w-0 bg-transparent"
                type="date"
                value={filters[k]}
                onChange={(e) => filter(k, e.target.value)}
              />
            </label>
          ))}
        </div>
        {loading && (
          <p role="status" className="px-4 text-sm">
            Loading incidents…
          </p>
        )}
        {error ? (
          <div role="alert" className="p-5">
            {error}{' '}
            <button onClick={refresh} className="underline">
              Retry
            </button>
          </div>
        ) : !data?.items.length ? (
          !loading && <p className="text-center py-14">No incidents match these filters.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left whitespace-nowrap text-sm">
              <thead className="bg-surface-container-low dark:bg-zinc-800">
                <tr>
                  {[
                    'Incident',
                    'Trip',
                    'Reported by',
                    'Type',
                    'Severity',
                    'Deviation',
                    'Reported',
                    'Status',
                    'Action',
                  ].map((h) => (
                    <th className="p-3 text-xs" key={h}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.items.map((i) => (
                  <tr key={i.key} className="border-t border-outline-variant/30 [&>td]:p-3">
                    <td>
                      {i.trigger === 'deviation' ? 'D' : 'SOS'} #{i.id}
                    </td>
                    <td>{i.trip_id ?? '—'}</td>
                    <td>{i.full_name ?? 'Unavailable'}</td>
                    <td>{label[i.trigger]}</td>
                    <td>
                      <Severity item={i} />
                    </td>
                    <td>{distance(i)}</td>
                    <td>{date(i.created_at)}</td>
                    <td className="capitalize">{i.status}</td>
                    <td>
                      <button
                        className="underline font-semibold"
                        onClick={() => {
                          setContext(undefined);
                          setNote('');
                          select(i);
                        }}
                      >
                        View
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <footer className="p-4 flex justify-end gap-4 text-sm">
          <button
            className="disabled:opacity-40"
            disabled={!offset}
            onClick={() => setOffset(offset - PAGE_SIZE)}
          >
            Previous
          </button>
          {offset / PAGE_SIZE + 1}
          <button
            className="disabled:opacity-40"
            disabled={data?.items.length !== PAGE_SIZE}
            onClick={() => setOffset(offset + PAGE_SIZE)}
          >
            Next
          </button>
        </footer>
      </section>
      {selected && (
        <div className="fixed inset-0 z-[55] bg-black/40 flex justify-end">
          <aside
            role="dialog"
            aria-label="Incident details"
            className="bg-white dark:bg-zinc-900 shadow-xl p-6 w-full max-w-lg overflow-auto space-y-4"
          >
            <header className="flex items-center justify-between">
              <h2 className="text-xl font-bold">
                {label[selected.trigger]} #{selected.id}
              </h2>
              <button aria-label="Close details" onClick={() => select(undefined)}>
                <X />
              </button>
            </header>
            <Severity item={selected} /> · {selected.status} · {distance(selected)}
            <p>
              {selected.full_name} · Trip {selected.trip_id ?? 'unavailable'}
            </p>
            {detailError ? (
              <button onClick={refresh}>Details unavailable · Retry</button>
            ) : (
              <IncidentMap
                item={selected}
                route={context?.route ?? EMPTY_ROUTE}
                latest={
                  position && position.tripId === selected.trip_id ? position : (context?.latest ?? null)
                }
              />
            )}
            <h3 className="font-semibold">Incident history</h3>
            <div className="border-l-2 border-primary pl-3 text-sm space-y-2 break-words">
              <p>Recorded · {date(selected.created_at)}</p>
              <p>{selected.note}</p>
              {selected.acknowledged_at && <p>Acknowledged · {date(selected.acknowledged_at)}</p>}
              {selected.resolved_at && (
                <p>
                  Resolved · {date(selected.resolved_at)}
                  <br />
                  {selected.resolution_note}
                </p>
              )}
            </div>
            {selected.trip_id && (
              <button
                className="underline"
                onClick={() => {
                  setOffset(0);
                  setFilters({
                    tripId: String(selected.trip_id),
                    status: 'all',
                    trigger: '',
                    from: '',
                    to: '',
                  });
                  select(undefined);
                }}
              >
                View trip history
              </button>
            )}
            {selected.level === 'sos' && selected.status !== 'resolved' && (
              <div className="space-y-3">
                {selected.status === 'open' && (
                  <button disabled={saving} className={action} onClick={() => change(false)}>
                    Acknowledge
                  </button>
                )}
                <textarea
                  className={input + ' w-full'}
                  rows={3}
                  placeholder="Resolution notes (3–1000 characters)"
                  maxLength={1000}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                />
                <button
                  className={action}
                  disabled={saving || note.trim().length < 3}
                  onClick={() => change(true)}
                >
                  Resolve incident
                </button>
              </div>
            )}
          </aside>
        </div>
      )}
      {toast && (
        <div
          role="status"
          className="fixed bottom-6 right-4 z-[60] rounded-xl shadow-lg bg-zinc-900 text-white p-4 text-sm"
        >
          {toast}
        </div>
      )}
    </div>
  );
}
