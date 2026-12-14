'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ShieldAlert, Siren, MapPin, CheckCircle2, Radio, LogOut, RefreshCw } from 'lucide-react';
import { SafetyMap } from '@/components/SafetyMap';
import {
  AdminSession,
  Anomaly,
  LatLng,
  LiveTrip,
  SessionExpiredError,
  SosEvent,
  clearSession,
  loadSession,
  safetyAdminApi,
  safetyWsUrl,
  signIn,
} from '@/lib/safetyClient';

/**
 * Safety Center (Module 4 admin alert panel): fleet map of tracked trips and incidents, live SOS
 * queue with acknowledge/resolve, detector anomaly log, and a WebSocket feed of alerts for the
 * admin's company.
 */

/** Positions on the fleet map are re-read from safety-service this often (real fixes, no interpolation). */
const LIVE_TRIPS_POLL_MS = 15000;

const LEVEL_LABEL: Record<Anomaly['level'], string> = {
  warning: 'Route warning',
  admin_alert: 'Admin alert',
  auto_sos: 'Auto-SOS',
  stall: 'Stalled vehicle',
  trip_end: 'Trip completed',
  signal_lost: 'Signal lost',
  signal_restored: 'Signal restored',
  overdue: 'Trip overdue',
};

const LEVEL_STYLE: Record<Anomaly['level'], string> = {
  warning: 'bg-amber-100 text-amber-900 dark:bg-amber-900/40 dark:text-amber-200',
  admin_alert: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200',
  auto_sos: 'bg-red-600 text-white',
  stall: 'bg-amber-100 text-amber-900 dark:bg-amber-900/40 dark:text-amber-200',
  trip_end: 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-200',
  signal_lost: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200',
  signal_restored: 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-200',
  overdue: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200',
};

const fmtTime = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

const mapLink = (lat: number, lng: number) => `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lng}#map=17/${lat}/${lng}`;

interface FeedItem {
  key: string;
  at: string;
  text: string;
  severe: boolean;
}

function describeLive(msg: any): FeedItem | null {
  const at = msg.timestamp || new Date().toISOString();
  const key = `${msg.type}-${msg.eventId ?? msg.anomalyId ?? ''}-${at}`;
  switch (msg.type) {
    case 'sos_admin_alert':
      return {
        key, at, severe: true,
        text: `${msg.trigger === 'auto_anomaly' ? 'Automatic' : 'Manual'} SOS #${msg.eventId} from ${msg.userName ?? `user ${msg.userId}`}${msg.tripId ? ` on trip #${msg.tripId}` : ''}`,
      };
    case 'admin_alert':
      switch (msg.level) {
        case 'stall':
          return { key, at, severe: false, text: `Trip #${msg.tripId}: vehicle stationary for ${Math.round(msg.stationarySec / 60)} min` };
        case 'signal_lost':
          return { key, at, severe: true, text: `Trip #${msg.tripId}: no GPS from the vehicle for ${Math.round(msg.silentSec / 60)} min` };
        case 'signal_restored':
          return { key, at, severe: false, text: `Trip #${msg.tripId}: GPS signal back after ${Math.round(msg.gapSec / 60)} min` };
        case 'overdue':
          return { key, at, severe: true, text: `Trip #${msg.tripId}: ${msg.overdueMin} min past planned arrival and not at destination` };
        default:
          return { key, at, severe: true, text: `Trip #${msg.tripId}: vehicle ${Math.round(msg.distanceM)} m off the planned route` };
      }
    case 'sos_status':
      return { key, at, severe: false, text: `SOS #${msg.eventId} is now ${msg.status}` };
    case 'trip_end':
      return { key, at, severe: false, text: `Trip #${msg.tripId} completed at destination` };
    default:
      return null;
  }
}

/**
 * Shown instead of an empty state until the first successful load. On a safety console an empty
 * list means "all clear", so it must never be shown for data that was not fetched.
 */
function NotLoaded({ failed, what }: { failed: boolean; what: string }) {
  return (
    <p role="status" className="px-5 py-8 text-sm text-center text-slate-600 dark:text-slate-400">
      {failed ? `Could not load ${what}. Use Refresh to try again.` : `Loading ${what}…`}
    </p>
  );
}

function SignIn({ onSignedIn }: { onSignedIn: (s: AdminSession) => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      onSignedIn(await signIn(email.trim(), password));
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="max-w-sm mx-auto mt-12 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6">
      <div className="flex items-center gap-2 mb-1">
        <ShieldAlert className="w-5 h-5 text-green-700" />
        <h2 className="text-lg font-bold text-slate-900 dark:text-white">Safety Center sign-in</h2>
      </div>
      <p className="text-sm text-slate-600 dark:text-slate-400 mb-4">Company administrators only.</p>
      <form onSubmit={submit} className="flex flex-col gap-3">
        <input
          type="email" required autoComplete="username" placeholder="Admin email" value={email}
          onChange={(e) => setEmail(e.target.value)}
          className="h-10 px-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm text-slate-900 dark:text-white"
        />
        <input
          type="password" required autoComplete="current-password" placeholder="Password" value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="h-10 px-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm text-slate-900 dark:text-white"
        />
        {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
        <button disabled={busy} className="h-10 rounded-lg bg-green-700 hover:bg-green-800 text-white text-sm font-semibold disabled:opacity-60">
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </div>
  );
}

export default function SafetyCenterPage() {
  const [session, setSession] = useState<AdminSession | null>(null);
  const [ready, setReady] = useState(false);
  const [sos, setSos] = useState<SosEvent[]>([]);
  const [anomalies, setAnomalies] = useState<Anomaly[]>([]);
  const [liveTrips, setLiveTrips] = useState<LiveTrip[]>([]);
  const [selectedTrip, setSelectedTrip] = useState<number | null>(null);
  const [corridor, setCorridor] = useState<LatLng[] | null>(null);
  const [corridorNote, setCorridorNote] = useState<string | null>(null);
  const [levelFilter, setLevelFilter] = useState<string>('');
  const [feed, setFeed] = useState<FeedItem[]>([]);
  const [wsState, setWsState] = useState<'connecting' | 'live' | 'offline'>('offline');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // True once a refresh has succeeded for this session; until then empty lists mean "unknown".
  const [loaded, setLoaded] = useState(false);
  const [resolving, setResolving] = useState<{ id: number; note: string } | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setSession(loadSession());
    setReady(true);
  }, []);

  const signOut = useCallback((reason?: string) => {
    clearSession();
    setSession(null);
    setSos([]);
    setAnomalies([]);
    setLiveTrips([]);
    setSelectedTrip(null);
    setFeed([]);
    setLoaded(false);
    setError(reason ?? null);
  }, []);

  const handleError = useCallback(
    (err: unknown) => {
      if (err instanceof SessionExpiredError) signOut(err.message);
      else setError((err as Error).message);
    },
    [signOut]
  );

  const refresh = useCallback(async () => {
    if (!session) return;
    setLoading(true);
    try {
      const [events, logs, trips] = await Promise.all([
        safetyAdminApi.activeSos(session.token),
        safetyAdminApi.anomalies(session.token, levelFilter || undefined),
        safetyAdminApi.liveTrips(session.token),
      ]);
      setSos(events);
      setAnomalies(logs);
      setLiveTrips(trips);
      setLoaded(true);
      setError(null);
    } catch (err) {
      handleError(err);
    } finally {
      setLoading(false);
    }
  }, [session, levelFilter, handleError]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Fleet positions: admins are not in trip rooms, so the map re-reads the latest stored fixes.
  useEffect(() => {
    if (!session) return;
    const t = setInterval(() => {
      safetyAdminApi.liveTrips(session.token).then(setLiveTrips).catch(handleError);
    }, LIVE_TRIPS_POLL_MS);
    return () => clearInterval(t);
  }, [session, handleError]);

  // Planned corridor of the selected trip
  useEffect(() => {
    if (!session || selectedTrip === null) {
      setCorridor(null);
      setCorridorNote(null);
      return;
    }
    let stale = false;
    safetyAdminApi
      .corridor(session.token, selectedTrip)
      .then((coords) => {
        if (stale) return;
        setCorridor(coords);
        setCorridorNote(coords ? null : `No planned corridor is published for trip #${selectedTrip}: deviation detection is off.`);
      })
      .catch((err) => !stale && handleError(err));
    return () => {
      stale = true;
    };
  }, [session, selectedTrip, handleError]);

  // Live alert subscription for this admin's company
  useEffect(() => {
    if (!session) return;
    let ws: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;

    const connect = () => {
      setWsState('connecting');
      ws = new WebSocket(safetyWsUrl(), [`bearer.${session.token}`]);
      ws.onopen = () => ws?.send(JSON.stringify({ v: 1, type: 'subscribe_admin' }));
      ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'admin_subscribed') return setWsState('live');
        const item = describeLive(msg);
        if (!item) return;
        setFeed((f) => [item, ...f].slice(0, 50));
        // Coalesce bursts of alerts into one refresh of the tables
        if (refreshTimer.current) clearTimeout(refreshTimer.current);
        refreshTimer.current = setTimeout(() => refresh(), 400);
      };
      ws.onclose = (ev) => {
        setWsState('offline');
        if (stopped) return;
        // 4401: the admin's access token expired (15 min TTL). Retrying with it can never succeed,
        // so end the session and ask for a fresh sign-in instead of looping every 5 s.
        if (ev.code === 4401) {
          stopped = true;
          signOut('Your session expired. Sign in again to keep receiving live alerts.');
          return;
        }
        retry = setTimeout(connect, 5000); // reconnect after network drop or restart
      };
    };
    connect();

    return () => {
      stopped = true;
      if (retry) clearTimeout(retry);
      ws?.close();
    };
  }, [session, refresh, signOut]);

  const acknowledge = async (id: number) => {
    if (!session) return;
    setBusyId(id);
    try {
      await safetyAdminApi.acknowledge(session.token, id);
      await refresh();
    } catch (err) {
      handleError(err);
    } finally {
      setBusyId(null);
    }
  };

  const resolve = async () => {
    if (!session || !resolving) return;
    setBusyId(resolving.id);
    try {
      await safetyAdminApi.resolve(session.token, resolving.id, resolving.note.trim());
      setResolving(null);
      await refresh();
    } catch (err) {
      handleError(err);
    } finally {
      setBusyId(null);
    }
  };

  if (!ready) return null;
  if (!session) {
    return (
      <div>
        {error && <p className="max-w-sm mx-auto mt-6 text-sm text-red-600">{error}</p>}
        <SignIn onSignedIn={(s) => { setError(null); setSession(s); }} />
      </div>
    );
  }

  const openCount = sos.filter((e) => e.status === 'open').length;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 dark:text-white">Safety Center</h1>
          <p className="text-sm text-slate-600 dark:text-slate-400">
            SOS events, route deviations, stalls and trip completions for your company. Signed in as {session.name}.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold ${
              wsState === 'live'
                ? 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-200'
                : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
            }`}
          >
            <Radio className="w-3.5 h-3.5" />
            {wsState === 'live' ? 'Live alerts on' : wsState === 'connecting' ? 'Connecting…' : 'Live alerts offline (retrying)'}
          </span>
          <button onClick={refresh} disabled={loading} className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-white disabled:opacity-60">
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </button>
          <button onClick={() => signOut()} className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-white">
            <LogOut className="w-3.5 h-3.5" /> Sign out
          </button>
        </div>
      </div>

      {error && <div role="alert" className="rounded-xl border border-red-300 bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-200 text-sm px-4 py-3">{error}</div>}

      {/* Fleet map */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl">
        <header className="flex flex-wrap items-center justify-between gap-2 px-5 py-4 border-b border-slate-200 dark:border-slate-800">
          <div>
            <h2 className="font-semibold text-slate-900 dark:text-white">Fleet map</h2>
            <p className="text-xs text-slate-600 dark:text-slate-400">
              Latest fix of each tracked trip, open SOS and located alerts. Select a trip to show its planned corridor.
            </p>
          </div>
          <ul className="flex flex-wrap gap-3 text-xs text-slate-600 dark:text-slate-400">
            <li className="flex items-center gap-1.5"><span className="w-3 h-3 rounded-full bg-green-700" /> Tracking</li>
            <li className="flex items-center gap-1.5"><span className="w-3 h-3 rounded-full bg-slate-500" /> Signal lost</li>
            <li className="flex items-center gap-1.5"><span className="w-3 h-3 rounded-full bg-red-600" /> SOS / severe alert</li>
            <li className="flex items-center gap-1.5"><span className="w-3 h-3 rounded-full bg-amber-600" /> Warning / stall</li>
          </ul>
        </header>
        <div className="grid grid-cols-1 xl:grid-cols-3 gap-4 p-4">
          <div className="xl:col-span-2 flex flex-col gap-2">
            <SafetyMap
              trips={liveTrips}
              sos={sos}
              anomalies={anomalies}
              corridor={corridor}
              selectedTripId={selectedTrip}
              onSelectTrip={setSelectedTrip}
            />
            {corridorNote && <p className="text-xs text-amber-700 dark:text-amber-300">{corridorNote}</p>}
          </div>
          <div>
            <h3 className="text-xs font-semibold uppercase text-slate-500 mb-2">Tracked trips {loaded ? `(${liveTrips.length})` : ''}</h3>
            {!loaded ? (
              <NotLoaded failed={!!error && !loading} what="tracked trips" />
            ) : liveTrips.length === 0 ? (
              <p className="text-sm text-slate-600 dark:text-slate-400">No trips have streamed a GPS fix recently.</p>
            ) : (
              <ul className="flex flex-col gap-2 max-h-[390px] overflow-y-auto">
                {liveTrips.map((t) => (
                  <li key={t.tripId}>
                    <button
                      onClick={() => setSelectedTrip(t.tripId === selectedTrip ? null : t.tripId)}
                      className={`w-full text-left rounded-lg border px-3 py-2 text-sm ${
                        t.tripId === selectedTrip
                          ? 'border-green-700 bg-green-50 dark:bg-green-950/40'
                          : 'border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/60'
                      }`}
                    >
                      <span className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-slate-900 dark:text-white">
                          {t.routeName ?? `${t.kind === 'shuttle' ? 'Shuttle' : 'Carpool'} trip`} #{t.tripId}
                        </span>
                        <span
                          className={`text-[11px] font-bold px-1.5 py-0.5 rounded ${
                            t.stale ? 'bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-200' : 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-200'
                          }`}
                        >
                          {t.stale ? 'Signal lost' : 'Live'}
                        </span>
                      </span>
                      <span className="block text-xs text-slate-600 dark:text-slate-400">
                        {[t.plateNo, t.driverName ?? t.position.name].filter(Boolean).join(' · ')} · last fix{' '}
                        {t.silentSec < 90 ? `${t.silentSec} s` : `${Math.round(t.silentSec / 60)} min`} ago
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </section>

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-6">
        {/* SOS queue */}
        <section className="xl:col-span-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl">
          <header className="flex items-center justify-between px-5 py-4 border-b border-slate-200 dark:border-slate-800">
            <div className="flex items-center gap-2">
              <Siren className="w-5 h-5 text-red-600" />
              <h2 className="font-semibold text-slate-900 dark:text-white">Active SOS</h2>
            </div>
            {loaded && (
              <span className={`text-xs font-bold px-2 py-0.5 rounded-md ${openCount ? 'bg-red-600 text-white' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'}`}>
                {openCount} unacknowledged
              </span>
            )}
          </header>

          {!loaded ? (
            <NotLoaded failed={!!error && !loading} what="SOS events" />
          ) : sos.length === 0 ? (
            <div className="px-5 py-10 text-center text-sm text-slate-600 dark:text-slate-400">
              <CheckCircle2 className="w-8 h-8 mx-auto mb-2 text-green-700" />
              No open SOS events. New alerts appear here instantly.
            </div>
          ) : (
            <ul className="divide-y divide-slate-200 dark:divide-slate-800">
              {sos.map((e) => (
                <li key={e.id} className="px-5 py-4 flex flex-col gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={`text-[11px] font-bold uppercase px-2 py-0.5 rounded ${e.status === 'open' ? 'bg-red-600 text-white' : 'bg-amber-100 text-amber-900 dark:bg-amber-900/40 dark:text-amber-200'}`}>
                      {e.status}
                    </span>
                    <span className="font-semibold text-slate-900 dark:text-white">#{e.id} · {e.userName ?? `User ${e.userId}`}</span>
                    <span className="text-xs text-slate-600 dark:text-slate-400">
                      {e.trigger === 'auto_anomaly' ? 'Automatic (route deviation)' : 'Manual'} · {e.tripId ? `Trip #${e.tripId}` : 'No trip'} · {fmtTime(e.createdAt)}
                    </span>
                  </div>
                  {e.note && <p className="text-sm text-slate-700 dark:text-slate-300 whitespace-pre-line">{e.note}</p>}
                  <div className="flex flex-wrap items-center gap-2">
                    {e.lat !== null && e.lng !== null ? (
                      <a href={mapLink(e.lat, e.lng)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs font-semibold text-green-700 dark:text-green-400">
                        <MapPin className="w-3.5 h-3.5" /> {e.lat.toFixed(5)}, {e.lng.toFixed(5)}
                      </a>
                    ) : (
                      <span className="text-xs text-slate-500">No GPS position sent</span>
                    )}
                    <span className="flex-1" />
                    {e.status === 'open' && (
                      <button onClick={() => acknowledge(e.id)} disabled={busyId === e.id} className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-900 dark:bg-white text-white dark:text-slate-900 disabled:opacity-60">
                        Acknowledge
                      </button>
                    )}
                    <button onClick={() => setResolving({ id: e.id, note: '' })} className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-green-700 hover:bg-green-800 text-white">
                      Resolve…
                    </button>
                  </div>
                  {resolving?.id === e.id && (
                    <div className="flex flex-col sm:flex-row gap-2">
                      <input
                        autoFocus value={resolving.note} placeholder="What happened and how it was resolved (required)"
                        onChange={(ev) => setResolving({ id: e.id, note: ev.target.value })}
                        className="flex-1 h-9 px-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm text-slate-900 dark:text-white"
                      />
                      <button onClick={resolve} disabled={resolving.note.trim().length < 3 || busyId === e.id} className="px-3 h-9 rounded-lg text-xs font-semibold bg-green-700 text-white disabled:opacity-50">
                        Confirm resolve
                      </button>
                      <button onClick={() => setResolving(null)} className="px-3 h-9 rounded-lg text-xs font-semibold bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-white">
                        Cancel
                      </button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* Live feed */}
        <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl">
          <header className="px-5 py-4 border-b border-slate-200 dark:border-slate-800">
            <h2 className="font-semibold text-slate-900 dark:text-white">Live feed</h2>
            <p className="text-xs text-slate-600 dark:text-slate-400">Alerts received since this page opened</p>
          </header>
          {feed.length === 0 ? (
            <p className="px-5 py-8 text-sm text-center text-slate-600 dark:text-slate-400">Waiting for alerts…</p>
          ) : (
            <ul className="divide-y divide-slate-200 dark:divide-slate-800 max-h-[420px] overflow-y-auto">
              {feed.map((f) => (
                <li key={f.key} className="px-5 py-3 text-sm">
                  <span className={`block ${f.severe ? 'text-red-600 font-semibold' : 'text-slate-900 dark:text-slate-100'}`}>{f.text}</span>
                  <span className="text-xs text-slate-500">{new Date(f.at).toLocaleTimeString()}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      {/* Anomaly log */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl">
        <header className="flex flex-wrap items-center justify-between gap-2 px-5 py-4 border-b border-slate-200 dark:border-slate-800">
          <h2 className="font-semibold text-slate-900 dark:text-white">Detector log</h2>
          <select
            value={levelFilter} onChange={(e) => setLevelFilter(e.target.value)}
            className="h-8 px-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs text-slate-900 dark:text-white"
          >
            <option value="">All events</option>
            {Object.entries(LEVEL_LABEL).map(([k, v]) => (
              <option key={k} value={k}>{v}</option>
            ))}
          </select>
        </header>
        {!loaded ? (
          <NotLoaded failed={!!error && !loading} what="detector events" />
        ) : anomalies.length === 0 ? (
          <p className="px-5 py-8 text-sm text-center text-slate-600 dark:text-slate-400">
            No detector events recorded{levelFilter ? ' for this filter' : ''}.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs uppercase text-slate-500 border-b border-slate-200 dark:border-slate-800">
                  <th className="px-5 py-2 font-semibold">Time</th>
                  <th className="px-5 py-2 font-semibold">Event</th>
                  <th className="px-5 py-2 font-semibold">Trip</th>
                  <th className="px-5 py-2 font-semibold">Reported by</th>
                  <th className="px-5 py-2 font-semibold">Detail</th>
                  <th className="px-5 py-2 font-semibold">Location</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {anomalies.map((a) => (
                  <tr key={a.id} className="text-slate-900 dark:text-slate-100">
                    <td className="px-5 py-2 whitespace-nowrap">{fmtTime(a.createdAt)}</td>
                    <td className="px-5 py-2"><span className={`text-[11px] font-bold px-2 py-0.5 rounded ${LEVEL_STYLE[a.level]}`}>{LEVEL_LABEL[a.level]}</span></td>
                    <td className="px-5 py-2 whitespace-nowrap">#{a.tripId} {a.tripKind === 'shuttle' && a.shuttleTripId ? `(shuttle ${a.shuttleTripId})` : `(${a.tripKind})`}</td>
                    <td className="px-5 py-2">{a.userName ?? '—'}</td>
                    <td className="px-5 py-2 text-slate-600 dark:text-slate-400">
                      {a.level === 'stall'
                        ? `Stationary ${Math.round(Number(a.details?.stationarySec ?? 0) / 60)} min`
                        : a.distanceM !== null
                        ? `${Math.round(a.distanceM)} m ${a.level === 'trip_end' ? 'from terminus' : 'off route'}`
                        : '—'}
                    </td>
                    <td className="px-5 py-2">
                      {a.lat !== null && a.lng !== null ? (
                        <a href={mapLink(a.lat, a.lng)} target="_blank" rel="noreferrer" className="text-green-700 dark:text-green-400 font-semibold text-xs">Map</a>
                      ) : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
