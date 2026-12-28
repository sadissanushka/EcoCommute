import { useState, useEffect, useRef } from 'react';
import { monitor, Point } from '@/lib/monitoring';

export function useMonitor(
  refresh: () => void,
  notify: (text: string) => void,
  selectedTrip?: number | null
) {
  const [connection, setConnection] = useState('Disconnected');
  const [position, setPosition] = useState<{ tripId: number } & Point>();
  const onEvent = useRef({ refresh, notify, selectedTrip });
  onEvent.current = { refresh, notify, selectedTrip };
  useEffect(() => setPosition(undefined), [selectedTrip]);
  useEffect(() => {
    let stopped = false,
      attempt = 0,
      timer: number,
      socket: WebSocket | undefined;
    function retry() {
      if (stopped) return;
      setConnection(navigator.onLine ? 'Reconnecting' : 'Disconnected');
      timer = window.setTimeout(connect, Math.min(30000, 1000 * 2 ** attempt++));
    }
    async function connect() {
      try {
        const ws = await monitor.connect();
        if (stopped) {
          ws.close();
          return;
        }
        socket = ws;
        ws.onopen = () => {
          attempt = 0;
          setPosition(undefined);
          setConnection('Connected');
          onEvent.current.refresh();
        };
        ws.onclose = retry;
        ws.onerror = () => ws.close();
        ws.onmessage = ({ data }) => {
          const msg = JSON.parse(data);
          if (msg.type === 'location') {
            if (msg.tripId === onEvent.current.selectedTrip) setPosition(msg);
            return;
          }
          if (msg.type === 'admin_alert' || msg.type.startsWith('sos_')) {
            onEvent.current.notify(
              msg.type === 'admin_alert'
                ? 'Route update · ' + msg.level.replace('_', ' ')
                : 'SOS #' + msg.eventId + ' · ' + msg.status
            );
            onEvent.current.refresh();
          }
        };
      } catch {
        retry();
      }
    }
    void connect();
    return () => {
      stopped = true;
      clearTimeout(timer);
      socket?.close();
    };
  }, []);
  return { connection, position };
}
