import { useCallback, useEffect, useState } from 'react';
import { safetyApi } from '../api/client';

export function useSafetyPreference(active = true) {
  const [data, setData] = useState<Awaited<ReturnType<typeof safetyApi.preferences>>>();
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState('');
  const [error, setError] = useState(false);
  const [extra, setExtra] = useState(false);
  const refresh = useCallback(async (value?: boolean) => {
    setBusy(true);
    setError(false);
    setMessage('');
    try {
      setData(await safetyApi.preferences(value));
      if (value !== undefined) setMessage('Preference saved');
    } catch {
      setError(true);
      setMessage(
        value === undefined ? 'Could not load safety settings.' : 'Save unconfirmed. Reload to check.'
      );
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => {
    if (!active) {
      setData(undefined);
      setExtra(false);
      return;
    }
    const reload = () => void refresh();
    reload();
    window.addEventListener('focus', reload);
    return () => window.removeEventListener('focus', reload);
  }, [active, refresh]);
  const feedback = (
    <div role="status" className="text-xs py-1">
      {busy ? 'Checking safety settings…' : message}
      {error && (
        <button type="button" className="underline ml-2" onClick={() => refresh()}>
          Retry
        </button>
      )}
      {data && !data.eligible && (
        <p>
          Women-only rides need a female profile on your verified account. Contact your administrator to
          correct missing or incorrect details.
        </p>
      )}
    </div>
  );
  return {
    data,
    busy,
    refresh,
    feedback,
    womenOnly: !!data?.womenOnly || extra,
    blocked: busy || error || !data || (!data.eligible && (data.womenOnly || extra)),
    rideControl: (
      <div className="text-xs">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            className="accent-primary"
            checked={!!data?.womenOnly || extra}
            disabled={busy || !data?.eligible || data.womenOnly}
            onChange={(e) => setExtra(e.target.checked)}
          />
          {data?.womenOnly ? 'Women-only · required by Settings' : 'Women-only for this ride'}
        </label>
        {feedback}
      </div>
    ),
  };
}

export function SafetyPreferences() {
  const { data, busy, refresh, feedback } = useSafetyPreference();
  return (
    <section className="mx-4 my-4 rounded-2xl bg-surface-container-lowest p-4 shadow-sm space-y-2">
      <h2 className="text-sm font-bold text-on-surface">Safety Preferences</h2>
      <label className="flex items-center justify-between gap-3 text-sm font-medium">
        Women-only rides
        <input
          role="switch"
          type="checkbox"
          checked={!!data?.womenOnly}
          disabled={busy || !data || (!data.eligible && !data.womenOnly)}
          className="appearance-none h-6 w-11 rounded-full bg-outline checked:bg-primary after:block after:bg-white after:rounded-full after:m-1 after:size-4 checked:after:translate-x-5 disabled:opacity-50"
          onChange={(e) => refresh(e.target.checked)}
        />
      </label>
      <p className="text-xs text-on-surface-variant">
        Match only with women who also choose this option. Applies to offers, requests and new confirmations.
        Existing bookings stay unchanged. Rides published with this option stay restricted.
      </p>
      {feedback}
    </section>
  );
}
