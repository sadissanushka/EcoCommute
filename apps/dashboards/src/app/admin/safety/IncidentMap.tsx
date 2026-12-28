import { memo, useEffect, useRef } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { Incident, Point } from '@/lib/monitoring';

function IncidentMap({ item, route, latest }: { item: Incident; route: Point[]; latest: Point | null }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!ref.current) return;
    const map = L.map(ref.current);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '© OpenStreetMap contributors',
    }).addTo(map);
    const bounds = L.latLngBounds([]);
    function mark(p: Point, text: string, color: string, radius = 7) {
      L.circleMarker(p, { radius, color, fillOpacity: 0.55 }).addTo(map).bindTooltip(text);
      bounds.extend(p);
    }
    if (route.length) {
      L.polyline(route, { color: '#005db7' }).addTo(map);
      route.forEach((point) => bounds.extend(point));
      mark(route[0], 'Start', '#0d631b');
      mark(route[route.length - 1], 'Destination', '#334155');
    }
    if (item.deviation_lat != null && item.deviation_lng != null)
      mark({ lat: item.deviation_lat, lng: item.deviation_lng }, 'Deviation', '#ea580c', 14);
    if (item.lat != null && item.lng != null)
      mark({ lat: item.lat, lng: item.lng }, 'Incident', '#ba1a1a', 10);
    if (latest) mark(latest, 'Latest position', '#005db7', 5);
    map.fitBounds(bounds, { padding: [24, 24], maxZoom: 16 });
    return () => {
      map.remove();
    };
  }, [item, route, latest]);
  if (!route.length && !latest && item.lat == null && item.deviation_lat == null)
    return <p>Location unavailable</p>;
  return (
    <div>
      <div ref={ref} className="h-64 rounded-xl isolate" />
      <p className="text-xs py-2">
        Blue vehicle · Red incident · Orange deviation · Green start · Slate destination
      </p>
    </div>
  );
}

export default memo(IncidentMap);
