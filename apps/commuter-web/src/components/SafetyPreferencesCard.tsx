import React, { useEffect, useState } from 'react';
import { safetyApi, SafetyPreferences } from '../api/client';

/**
 * Safety & emergency settings (Module 4), stored in safety.safety_preferences.
 * The emergency contact email is what the SOS service notifies; women-only matching is
 * read by the ride-matching filter.
 */
export const SafetyPreferencesCard: React.FC = () => {
  const [prefs, setPrefs] = useState<SafetyPreferences | null>(null);
  const [draft, setDraft] = useState({ name: '', phone: '', email: '', womenOnly: false, shareTrips: false });
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const syncDraft = (p: SafetyPreferences) =>
    setDraft({
      name: p.emergencyContactName ?? '',
      phone: p.emergencyContactPhone ?? '',
      email: p.emergencyContactEmail ?? '',
      womenOnly: p.womenOnly,
      shareTrips: p.shareTripsWithContact ?? false,
    });

  useEffect(() => {
    safetyApi
      .getPreferences()
      .then((p) => {
        setPrefs(p);
        syncDraft(p);
      })
      .catch((err: Error) => setLoadError(err.message));
  }, []);

  const save = async () => {
    setSaving(true);
    setMessage(null);
    try {
      const updated = await safetyApi.updatePreferences({
        womenOnly: draft.womenOnly,
        emergencyContactName: draft.name.trim() || null,
        emergencyContactPhone: draft.phone.trim() || null,
        emergencyContactEmail: draft.email.trim() || null,
        shareTripsWithContact: draft.shareTrips,
      });
      setPrefs({ ...prefs!, ...updated });
      syncDraft({ ...prefs!, ...updated });
      setEditing(false);
      setMessage({ kind: 'ok', text: 'Safety settings saved.' });
    } catch (err: any) {
      setMessage({ kind: 'error', text: err.message || 'Could not save safety settings.' });
    } finally {
      setSaving(false);
    }
  };

  const field = (
    label: string,
    key: 'name' | 'phone' | 'email',
    type: string,
    placeholder: string
  ) => (
    <label className="block">
      <span className="text-xs text-slate-600">{label}</span>
      <input
        type={type}
        readOnly={!editing}
        value={draft[key]}
        placeholder={placeholder}
        onChange={(e) => setDraft((d) => ({ ...d, [key]: e.target.value }))}
        className={`w-full text-sm text-slate-900 outline-none py-1 mt-0.5 ${
          editing ? 'bg-slate-50 px-2.5 rounded-lg border border-slate-300' : 'bg-transparent cursor-default'
        }`}
      />
    </label>
  );

  return (
    <div className="bg-white rounded-2xl p-4 shadow-sm border border-slate-200 flex flex-col gap-3">
      <div className="flex items-center justify-between">
        <span className="text-xs font-semibold text-slate-600 uppercase tracking-wider">Safety &amp; Emergency</span>
        {prefs && !editing && (
          <button onClick={() => setEditing(true)} className="text-xs font-semibold text-green-700 cursor-pointer">
            Edit
          </button>
        )}
      </div>

      {loadError && <p className="text-xs text-red-600">Could not load safety settings: {loadError}</p>}
      {!prefs && !loadError && <p className="text-xs text-slate-600">Loading…</p>}

      {prefs && (
        <>
          <p className="text-xs text-slate-600">
            When you raise an SOS, this contact is emailed your last known position along with your company safety team.
          </p>
          {field('Emergency contact name', 'name', 'text', 'Not set')}
          {field('Emergency contact phone', 'phone', 'tel', 'Not set')}
          {field('Emergency contact email (SOS alerts)', 'email', 'email', 'Not set: SOS will alert your company only')}

          <div className="flex items-center justify-between pt-1 border-t border-slate-100">
            <div className="pr-3">
              <p className="text-sm font-medium text-slate-900">Share my trips with this contact</p>
              <p className="text-xs text-slate-600">
                Email them when a tracked trip starts and when it is completed. Needs a contact email.
              </p>
            </div>
            <input
              type="checkbox"
              aria-label="Share my trips with my emergency contact"
              disabled={!editing}
              checked={draft.shareTrips}
              onChange={(e) => setDraft((d) => ({ ...d, shareTrips: e.target.checked }))}
              className="w-5 h-5 accent-green-700 cursor-pointer disabled:cursor-not-allowed"
            />
          </div>

          <div className="flex items-center justify-between pt-1 border-t border-slate-100">
            <div className="pr-3">
              <p className="text-sm font-medium text-slate-900">Women-only carpool matching</p>
              <p className="text-xs text-slate-600">
                {prefs.womenOnlyEligible
                  ? 'Only match with female drivers and riders.'
                  : 'Available to employees whose profile gender is female.'}
              </p>
            </div>
            <input
              type="checkbox"
              aria-label="Women-only carpool matching"
              disabled={!editing || !prefs.womenOnlyEligible}
              checked={draft.womenOnly}
              onChange={(e) => setDraft((d) => ({ ...d, womenOnly: e.target.checked }))}
              className="w-5 h-5 accent-green-700 cursor-pointer disabled:cursor-not-allowed"
            />
          </div>

          {editing && (
            <div className="flex gap-2">
              <button
                onClick={save}
                disabled={saving}
                className="flex-1 h-10 bg-green-700 hover:bg-green-800 text-white text-sm font-semibold rounded-xl cursor-pointer disabled:opacity-60"
              >
                {saving ? 'Saving…' : 'Save safety settings'}
              </button>
              <button
                onClick={() => {
                  syncDraft(prefs);
                  setEditing(false);
                  setMessage(null);
                }}
                className="px-4 h-10 bg-slate-100 text-slate-900 text-sm font-semibold rounded-xl cursor-pointer"
              >
                Cancel
              </button>
            </div>
          )}
        </>
      )}

      {message && (
        <p className={`text-xs ${message.kind === 'ok' ? 'text-green-700' : 'text-red-600'}`}>{message.text}</p>
      )}
    </div>
  );
};
