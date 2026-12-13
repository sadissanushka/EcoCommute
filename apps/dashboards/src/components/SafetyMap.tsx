'use client';

import React, { useEffect, useRef, useState } from 'react';
import 'maplibre-gl/dist/maplibre-gl.css';
import type { GeoJSONSource, LngLatBoundsLike, Map as MapLibreMap, MapLayerMouseEvent, StyleSpecification } from 'maplibre-gl';
import type { Anomaly, LatLng, LiveTrip, SosEvent } from '@/lib/safetyClient';

/**
 * Safety Center fleet map (Module 4), rendered with MapLibre GL JS. Shows every active trip at the
 * latest fix of its tracked stream (grey once the stream is silent), open SOS incidents with a
 * position, located detector events, and the planned corridor of the selected trip.
 *
 * Base map: NEXT_PUBLIC_MAP_STYLE_URL (any MapLibre style, e.g. a self-hosted tileserver) or the
 * OpenStreetMap raster tiles. maplibre-gl is imported in the browser only, never during SSR.
 */

const OSM_STYLE: StyleSpecification = {
  version: 8,
  sources: {
    osm: {
      type: 'raster',
      tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
      tileSize: 256,
      maxzoom: 19,
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    },
  },
  layers: [{ id: 'osm', type: 'raster', source: 'osm' }],
};

const COLORS = {
  live: '#15803d',
  stale: '#64748b',
  sos: '#dc2626',
  severe: '#dc2626',
  caution: '#d97706',
  info: '#15803d',
  corridor: '#166534',
  outline: '#ffffff',
  selected: '#0f172a',
};

const SEVERE = new Set(['admin_alert', 'auto_sos', 'signal_lost', 'overdue']);
const CAUTION = new Set(['warning', 'stall']);

type FC = GeoJSON.FeatureCollection;
const point = (lng: number, lat: number, properties: Record<string, unknown>): GeoJSON.Feature => ({
  type: 'Feature',
  geometry: { type: 'Point', coordinates: [lng, lat] },
  properties,
});

function vehiclesFc(trips: LiveTrip[], selected: number | null): FC {
  return {
    type: 'FeatureCollection',
    features: trips.map((t) =>
      point(t.position.lng, t.position.lat, {
        tripId: t.tripId,
        color: t.stale ? COLORS.stale : COLORS.live,
        selected: t.tripId === selected,
      })
    ),
  };
}

function sosFc(sos: SosEvent[]): FC {
  return {
    type: 'FeatureCollection',
    features: sos
      .filter((e) => e.lat !== null && e.lng !== null)
      .map((e) => point(e.lng!, e.lat!, { id: e.id })),
  };
}

function anomaliesFc(anomalies: Anomaly[]): FC {
  return {
    type: 'FeatureCollection',
    features: anomalies
      .filter((a) => a.lat !== null && a.lng !== null)
      .map((a) =>
        point(a.lng!, a.lat!, {
          id: a.id,
          color: SEVERE.has(a.level) ? COLORS.severe : CAUTION.has(a.level) ? COLORS.caution : COLORS.info,
        })
      ),
  };
}

function corridorFc(corridor: LatLng[] | null): FC {
  return {
    type: 'FeatureCollection',
    features: corridor
      ? [{ type: 'Feature', geometry: { type: 'LineString', coordinates: corridor.map((c) => [c.lng, c.lat]) }, properties: {} }]
      : [],
  };
}

function boundsOf(coords: [number, number][]): LngLatBoundsLike | null {
  if (!coords.length) return null;
  let [minX, minY, maxX, maxY] = [coords[0][0], coords[0][1], coords[0][0], coords[0][1]];
  for (const [x, y] of coords) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  return [
    [minX, minY],
    [maxX, maxY],
  ];
}

/** Popup body built with textContent, so names from the database are never parsed as HTML. */
function popupNode(lines: string[]): HTMLElement {
  const div = document.createElement('div');
  div.style.fontSize = '12px';
  div.style.color = '#0f172a';
  lines.forEach((line, i) => {
    const p = document.createElement('div');
    p.textContent = line;
    if (i === 0) p.style.fontWeight = '700';
    div.appendChild(p);
  });
  return div;
}

const ago = (sec: number) => (sec < 90 ? `${sec} s ago` : `${Math.round(sec / 60)} min ago`);

interface Props {
  trips: LiveTrip[];
  sos: SosEvent[];
  anomalies: Anomaly[];
  corridor: LatLng[] | null;
  selectedTripId: number | null;
  onSelectTrip: (tripId: number) => void;
}

export function SafetyMap({ trips, sos, anomalies, corridor, selectedTripId, onSelectTrip }: Props) {
  const container = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [mapError, setMapError] = useState<string | null>(null);
  const fitted = useRef(false);
  // Latest data for click handlers registered once at load time.
  const data = useRef({ trips, sos, anomalies, onSelectTrip });
  data.current = { trips, sos, anomalies, onSelectTrip };

  useEffect(() => {
    let cancelled = false;
    let map: MapLibreMap | null = null;

    import('maplibre-gl')
      .then(({ default: maplibregl }) => {
        if (cancelled || !container.current) return;
        map = new maplibregl.Map({
          container: container.current,
          style: process.env.NEXT_PUBLIC_MAP_STYLE_URL || OSM_STYLE,
          center: [0, 0],
          zoom: 1,
          attributionControl: { compact: true },
        });
        mapRef.current = map;
        map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
        map.on('error', (e) => console.warn('[SafetyMap]', e.error?.message));

        map.on('load', () => {
          const m = map!;
          const empty: FC = { type: 'FeatureCollection', features: [] };
          for (const id of ['corridor', 'anomalies', 'sos', 'vehicles']) m.addSource(id, { type: 'geojson', data: empty });

          m.addLayer({
            id: 'corridor',
            type: 'line',
            source: 'corridor',
            layout: { 'line-join': 'round', 'line-cap': 'round' },
            paint: { 'line-color': COLORS.corridor, 'line-width': 4, 'line-opacity': 0.85 },
          });
          m.addLayer({
            id: 'anomalies',
            type: 'circle',
            source: 'anomalies',
            paint: {
              'circle-radius': 5,
              'circle-color': ['get', 'color'],
              'circle-stroke-color': COLORS.outline,
              'circle-stroke-width': 1,
            },
          });
          m.addLayer({
            id: 'vehicles',
            type: 'circle',
            source: 'vehicles',
            paint: {
              'circle-radius': ['case', ['get', 'selected'], 10, 8],
              'circle-color': ['get', 'color'],
              'circle-stroke-color': ['case', ['get', 'selected'], COLORS.selected, COLORS.outline],
              'circle-stroke-width': ['case', ['get', 'selected'], 3, 2],
            },
          });
          m.addLayer({
            id: 'sos',
            type: 'circle',
            source: 'sos',
            paint: { 'circle-radius': 10, 'circle-color': COLORS.sos, 'circle-stroke-color': COLORS.outline, 'circle-stroke-width': 3 },
          });

          const popup = (e: MapLayerMouseEvent, lines: string[]) =>
            new maplibregl.Popup({ closeButton: true, maxWidth: '260px' }).setLngLat(e.lngLat).setDOMContent(popupNode(lines)).addTo(m);

          m.on('click', 'vehicles', (e) => {
            const id = Number(e.features?.[0]?.properties?.tripId);
            const t = data.current.trips.find((x) => x.tripId === id);
            if (!t) return;
            data.current.onSelectTrip(id);
            popup(e, [
              t.routeName ? `${t.routeName} (trip #${t.tripId})` : `${t.kind === 'shuttle' ? 'Shuttle' : 'Carpool'} trip #${t.tripId}`,
              ...(t.plateNo ? [`Vehicle ${t.plateNo}`] : []),
              `Tracked: ${t.position.name}${t.driverName ? ' (driver)' : ''}`,
              `Last fix ${ago(t.silentSec)}${t.stale ? ' (signal lost)' : ''}`,
              ...(typeof t.position.speedMps === 'number' ? [`${Math.round(t.position.speedMps * 3.6)} km/h`] : []),
            ]);
          });
          m.on('click', 'sos', (e) => {
            const id = Number(e.features?.[0]?.properties?.id);
            const ev = data.current.sos.find((x) => x.id === id);
            if (!ev) return;
            popup(e, [
              `SOS #${ev.id} (${ev.status})`,
              ev.userName ?? `User ${ev.userId}`,
              ev.tripId ? `Trip #${ev.tripId}` : 'Not on a tracked trip',
              new Date(ev.createdAt).toLocaleString(),
            ]);
          });
          m.on('click', 'anomalies', (e) => {
            const id = Number(e.features?.[0]?.properties?.id);
            const a = data.current.anomalies.find((x) => x.id === id);
            if (!a) return;
            popup(e, [`${a.level.replace(/_/g, ' ')} · trip #${a.tripId}`, a.userName ?? '', new Date(a.createdAt).toLocaleString()]);
          });
          for (const layer of ['vehicles', 'sos', 'anomalies']) {
            m.on('mouseenter', layer, () => (m.getCanvas().style.cursor = 'pointer'));
            m.on('mouseleave', layer, () => (m.getCanvas().style.cursor = ''));
          }
          if (!cancelled) setLoaded(true);
        });
      })
      .catch((err) => setMapError(`Map could not be loaded: ${err.message}`));

    return () => {
      cancelled = true;
      map?.remove();
      mapRef.current = null;
    };
  }, []);

  // Push data into the map sources.
  useEffect(() => {
    const m = mapRef.current;
    if (!loaded || !m) return;
    (m.getSource('vehicles') as GeoJSONSource).setData(vehiclesFc(trips, selectedTripId));
    (m.getSource('sos') as GeoJSONSource).setData(sosFc(sos));
    (m.getSource('anomalies') as GeoJSONSource).setData(anomaliesFc(anomalies));

    if (!fitted.current) {
      const coords: [number, number][] = [
        ...trips.map((t) => [t.position.lng, t.position.lat] as [number, number]),
        ...sos.filter((e) => e.lat !== null).map((e) => [e.lng!, e.lat!] as [number, number]),
      ];
      const b = boundsOf(coords);
      if (b) {
        m.fitBounds(b, { padding: 60, maxZoom: 14, duration: 0 });
        fitted.current = true;
      }
    }
  }, [loaded, trips, sos, anomalies, selectedTripId]);

  useEffect(() => {
    const m = mapRef.current;
    if (!loaded || !m) return;
    (m.getSource('corridor') as GeoJSONSource).setData(corridorFc(corridor));
    const b = corridor ? boundsOf(corridor.map((c) => [c.lng, c.lat])) : null;
    if (b) m.fitBounds(b, { padding: 60, maxZoom: 15 });
  }, [loaded, corridor]);

  const nothingToShow = loaded && trips.length === 0 && !sos.some((e) => e.lat !== null) && !anomalies.some((a) => a.lat !== null);

  return (
    <div className="relative h-[420px] rounded-xl overflow-hidden border border-slate-200 dark:border-slate-800">
      <div ref={container} className="absolute inset-0" />
      {mapError && (
        <div className="absolute inset-0 flex items-center justify-center bg-slate-50 dark:bg-slate-900 text-sm text-red-600 p-4 text-center">
          {mapError}
        </div>
      )}
      {nothingToShow && (
        <div className="absolute left-3 top-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-600 dark:text-slate-300">
          No trips are being tracked and no incidents have a position right now.
        </div>
      )}
    </div>
  );
}
