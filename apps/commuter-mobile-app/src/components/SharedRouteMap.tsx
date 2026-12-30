import React, { useEffect, useRef } from 'react';
import L from 'leaflet';

export interface MapCoordinate {
  lat: number;
  lng: number;
}

export interface SharedMapMarker {
  lat: number;
  lng: number;
  label?: string;
  title?: string;
  color?: string;
}

export interface SharedHeatPoint {
  lat: number;
  lng: number;
  weight: number;
}

export interface SharedRouteMapProps {
  routePolyline?: MapCoordinate[];
  markers?: SharedMapMarker[];
  liveLocation?: (MapCoordinate & { heading?: number; accuracy?: number }) | null;
  liveLabel?: string;
  followLiveLocation?: boolean;
  recenterTrigger?: number;
  onMapClick?: (coord: MapCoordinate) => void;
  fitBoundsPadding?: {
    topLeft?: [number, number];
    bottomRight?: [number, number];
  };
  heatLayer?: SharedHeatPoint[];
  /** Self-hosted tile URL template (defaults to OSM / self-hosted tileserver-gl) */
  style?: string;
  heightClass?: string;
  roundedClass?: string;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Shared Reusable Map Component (Module 1 — Step 4.2 / Contract C10)
 */
export const SharedRouteMap: React.FC<SharedRouteMapProps> = ({
  routePolyline = [],
  markers = [],
  liveLocation = null,
  liveLabel,
  followLiveLocation = false,
  recenterTrigger = 0,
  onMapClick,
  fitBoundsPadding,
  heatLayer = [],
  style,
  heightClass = 'h-64',
  roundedClass = 'rounded-2xl',
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const layerGroupRef = useRef<L.LayerGroup | null>(null);
  const liveMarkerRef = useRef<L.Marker | null>(null);
  const accuracyCircleRef = useRef<L.Circle | null>(null);
  const hasCenteredLiveRef = useRef<boolean>(false);
  const lastFittedSigRef = useRef<string>('');
  const onMapClickRef = useRef<((coord: MapCoordinate) => void) | undefined>(onMapClick);
  onMapClickRef.current = onMapClick;

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = L.map(containerRef.current, {
      center: [6.904, 79.89],
      zoom: 12,
      zoomControl: false,
    });

    const resolvedTileUrl =
      style ||
      (import.meta as any).env?.VITE_SELF_HOSTED_TILES_URL ||
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}';

    L.tileLayer(resolvedTileUrl, {
      attribution: '&copy; OpenStreetMap contributors',
      maxZoom: 19,
    }).addTo(map);

    layerGroupRef.current = L.layerGroup().addTo(map);
    mapRef.current = map;

    map.on('click', (e: L.LeafletMouseEvent) => {
      if (onMapClickRef.current) {
        onMapClickRef.current({ lat: e.latlng.lat, lng: e.latlng.lng });
      }
    });

    const resizeObserver =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            map.invalidateSize();
          })
        : null;
    if (resizeObserver && containerRef.current) {
      resizeObserver.observe(containerRef.current);
    }

    const t = setTimeout(() => map.invalidateSize(), 150);

    return () => {
      clearTimeout(t);
      resizeObserver?.disconnect();
      map.remove();
      mapRef.current = null;
      layerGroupRef.current = null;
      liveMarkerRef.current = null;
      accuracyCircleRef.current = null;
    };
  }, [style]);

  // Render route polyline, static stop markers, and optional heat circles
  useEffect(() => {
    const map = mapRef.current;
    const group = layerGroupRef.current;
    if (!map || !group) return;

    group.clearLayers();
    const boundsPoints: [number, number][] = [];

    if (routePolyline.length >= 2) {
      const latLngs = routePolyline.map((p) => [p.lat, p.lng] as [number, number]);
      L.polyline(latLngs, { color: '#ffffff', weight: 8, opacity: 0.85 }).addTo(group);
      L.polyline(latLngs, { color: '#0d631b', weight: 5, opacity: 0.95 }).addTo(group);
      boundsPoints.push(...latLngs);
    }

    markers.forEach((m, idx) => {
      const color = m.color || (idx === 0 ? '#0d631b' : '#0284c7');
      const rawLabel = m.label || String(idx + 1);
      const isCompact = rawLabel.length <= 3;
      const badgeHtml = isCompact
        ? `<div style="width:26px;height:26px;border-radius:50%;background:${color};color:#fff;font-size:11px;font-weight:800;display:flex;align-items:center;justify-content:center;border:2.5px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,0.35);transform:translate(-50%,-50%);">${escapeHtml(rawLabel)}</div>`
        : `<div style="white-space:nowrap;padding:3px 8px;border-radius:9999px;background:${color};color:#fff;font-size:10px;font-weight:700;border:2px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,0.3);transform:translate(-50%,-50%);">${escapeHtml(rawLabel)}</div>`;

      const icon = L.divIcon({
        className: 'shared-map-pin',
        html: badgeHtml,
        iconSize: [0, 0],
      });
      const marker = L.marker([m.lat, m.lng], { icon });
      if (m.title || !isCompact) {
        marker.bindTooltip(escapeHtml(m.title || rawLabel), {
          direction: 'top',
          offset: [0, -12],
        });
      }
      marker.addTo(group);
      boundsPoints.push([m.lat, m.lng]);
    });

    heatLayer.forEach((pt) => {
      L.circleMarker([pt.lat, pt.lng], {
        radius: Math.max(8, Math.min(28, pt.weight * 4)),
        fillColor: '#f59e0b',
        color: '#d97706',
        weight: 1,
        fillOpacity: 0.35,
      }).addTo(group);
      boundsPoints.push([pt.lat, pt.lng]);
    });

    // Only refit route bounds when the route geometry endpoints meaningfully change,
    // never yanking the camera away while user pans or follows live GPS!
    if (boundsPoints.length > 0) {
      const first = boundsPoints[0];
      const last = boundsPoints[boundsPoints.length - 1];
      const sig = `${boundsPoints.length}:${first[0].toFixed(3)},${first[1].toFixed(3)}->${last[0].toFixed(3)},${last[1].toFixed(3)}`;
      if (sig !== lastFittedSigRef.current) {
        lastFittedSigRef.current = sig;
        map.invalidateSize();
        if (fitBoundsPadding?.topLeft || fitBoundsPadding?.bottomRight) {
          map.fitBounds(L.latLngBounds(boundsPoints), {
            paddingTopLeft: fitBoundsPadding.topLeft || [30, 30],
            paddingBottomRight: fitBoundsPadding.bottomRight || [30, 30],
            maxZoom: 15,
          });
        } else {
          map.fitBounds(L.latLngBounds(boundsPoints), { padding: [32, 32], maxZoom: 15 });
        }
      }
    }
  }, [routePolyline, markers, heatLayer, fitBoundsPadding]);

  // Render real device / vehicle GPS location dot + authentic GPS accuracy circle
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    if (!liveLocation) {
      if (liveMarkerRef.current) {
        map.removeLayer(liveMarkerRef.current);
        liveMarkerRef.current = null;
      }
      if (accuracyCircleRef.current) {
        map.removeLayer(accuracyCircleRef.current);
        accuracyCircleRef.current = null;
      }
      hasCenteredLiveRef.current = false;
      return;
    }

    const radiusM =
      typeof liveLocation.accuracy === 'number' && Number.isFinite(liveLocation.accuracy)
        ? Math.min(500, Math.max(8, liveLocation.accuracy))
        : 20;

    if (!accuracyCircleRef.current) {
      accuracyCircleRef.current = L.circle([liveLocation.lat, liveLocation.lng], {
        radius: radiusM,
        color: '#0284c7',
        weight: 1.5,
        opacity: 0.55,
        fillColor: '#38bdf8',
        fillOpacity: 0.14,
        interactive: false,
      }).addTo(map);
    } else {
      accuracyCircleRef.current.setLatLng([liveLocation.lat, liveLocation.lng]);
      accuracyCircleRef.current.setRadius(radiusM);
    }

    const labelPill = liveLabel
      ? `<div style="position:absolute;bottom:18px;left:50%;transform:translateX(-50%);white-space:nowrap;background:#0f172a;color:#fff;font-size:10px;font-weight:700;padding:2px 8px;border-radius:9999px;box-shadow:0 2px 6px rgba(0,0,0,0.3);border:1.5px solid #38bdf8;">${escapeHtml(liveLabel)}</div>`
      : '';

    const icon = L.divIcon({
      className: 'shared-live-marker',
      html: `<div style="position:relative;width:18px;height:18px;transform:translate(-50%,-50%);">${labelPill}<div style="width:18px;height:18px;border-radius:50%;background:#0284c7;border:3px solid #fff;box-shadow:0 2px 8px rgba(0,0,0,0.4);"></div></div>`,
      iconSize: [0, 0],
    });

    if (!liveMarkerRef.current) {
      liveMarkerRef.current = L.marker([liveLocation.lat, liveLocation.lng], {
        icon,
        zIndexOffset: 1000,
      }).addTo(map);
    } else {
      liveMarkerRef.current.setIcon(icon);
      liveMarkerRef.current.setLatLng([liveLocation.lat, liveLocation.lng]);
    }

    if (followLiveLocation) {
      if (!hasCenteredLiveRef.current) {
        hasCenteredLiveRef.current = true;
        map.setView([liveLocation.lat, liveLocation.lng], Math.max(map.getZoom(), 14), {
          animate: true,
        });
      } else if (!map.getBounds().pad(-0.15).contains([liveLocation.lat, liveLocation.lng])) {
        map.panTo([liveLocation.lat, liveLocation.lng], { animate: true });
      }
    }
  }, [liveLocation, liveLabel, followLiveLocation]);

  // Explicit user-triggered recenter onto real GPS position
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !liveLocation || recenterTrigger <= 0) return;
    map.setView([liveLocation.lat, liveLocation.lng], 16, { animate: true });
  }, [recenterTrigger]);

  return (
    <div
      className={`ecocommute-map-shell relative z-0 isolate w-full ${heightClass} ${roundedClass} overflow-hidden border border-outline-variant/30 bg-surface-container-low`}
    >
      <div ref={containerRef} className="w-full h-full" />
    </div>
  );
};
