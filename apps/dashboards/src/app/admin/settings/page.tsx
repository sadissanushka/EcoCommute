'use client';

import React, { useState, useEffect, useCallback } from 'react';
import { Building, Save, CheckCircle2, Lock } from 'lucide-react';
import { analyticsApi, authApi, ConsentSettings, DashboardUser } from '@/lib/api';

export default function SettingsPage() {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedMessage, setSavedMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [user, setUser] = useState<DashboardUser | null>(null);
  const [consent, setConsent] = useState<ConsentSettings | null>(null);
  const [sharedForUrbanPlanning, setSharedForUrbanPlanning] = useState(true);

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [meRes, consentRes] = await Promise.all([
        authApi.me(),
        analyticsApi.getConsent(),
      ]);
      setUser(meRes);
      setConsent(consentRes);
      setSharedForUrbanPlanning(consentRes.sharedForUrbanPlanning);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load organization settings');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  const handleSave = async () => {
    setSaving(true);
    setSavedMessage(null);
    setError(null);
    try {
      await analyticsApi.updateConsent(sharedForUrbanPlanning);
      await loadSettings();
      setSavedMessage('Urban planning data-sharing preference updated.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save settings');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-8 max-w-5xl mx-auto">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pb-6 border-b border-[#e0dedd] dark:border-[#272c29]">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-on-surface dark:text-white">
            Organization &amp; Privacy Settings
          </h1>
          <p className="text-sm text-on-surface-variant dark:text-[#a6b2a3] mt-1">
            Verified tenant metadata and urban mobility differential privacy consent controls.
          </p>
        </div>

        <button
          onClick={handleSave}
          disabled={loading || saving}
          className="flex items-center gap-2 px-5 py-2.5 bg-primary hover:bg-primary-container disabled:opacity-60 text-on-primary font-semibold text-xs rounded-xl transition"
        >
          <Save className="w-4 h-4" />
          <span>{saving ? 'Saving...' : 'Save Consent Setting'}</span>
        </button>
      </div>

      {error && (
        <div className="p-4 rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {savedMessage && (
        <div className="flex items-center gap-2 p-4 rounded-xl bg-primary/10 border border-primary/20 text-xs font-semibold text-primary">
          <CheckCircle2 className="w-4 h-4" />
          <span>{savedMessage}</span>
        </div>
      )}

      <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] rounded-2xl p-6 space-y-5">
        <div className="flex items-center gap-3">
          <Building className="w-6 h-6 text-primary" />
          <div>
            <h2 className="text-base font-bold text-on-surface dark:text-white">
              Registered Corporate Entity
            </h2>
            <p className="text-xs text-on-surface-variant dark:text-[#a6b2a3]">
              Loaded directly from authenticated tenant identity and domain registry.
            </p>
          </div>
        </div>

        {loading ? (
          <div className="text-sm text-on-surface-variant dark:text-[#a6b2a3]">Loading details...</div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-sm">
            <div className="p-4 rounded-xl bg-surface-container-low dark:bg-[#252b27] border border-[#e4e2e1] dark:border-[#2c332e]">
              <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3]">Company Name</div>
              <div className="font-semibold mt-1">{consent?.companyName || 'Unavailable'}</div>
            </div>
            <div className="p-4 rounded-xl bg-surface-container-low dark:bg-[#252b27] border border-[#e4e2e1] dark:border-[#2c332e]">
              <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3]">Company ID</div>
              <div className="font-mono font-semibold mt-1">
                #{consent?.companyId ?? user?.companyId ?? '—'}
              </div>
            </div>
            <div className="p-4 rounded-xl bg-surface-container-low dark:bg-[#252b27] border border-[#e4e2e1] dark:border-[#2c332e] sm:col-span-2">
              <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3]">
                Verified Corporate Email Domains
              </div>
              <div className="font-mono font-semibold mt-1">
                {consent?.emailDomains && consent.emailDomains.length > 0
                  ? consent.emailDomains.join(', ')
                  : 'None configured'}
              </div>
            </div>
          </div>
        )}
      </div>

      <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] rounded-2xl p-6 space-y-5">
        <div className="flex items-center gap-3">
          <Lock className="w-6 h-6 text-primary" />
          <div>
            <h2 className="text-base font-bold text-on-surface dark:text-white">
              Differential Privacy Urban Flow Participation
            </h2>
            <p className="text-xs text-on-surface-variant dark:text-[#a6b2a3]">
              Controls whether aggregated trip counts are included in government urban-planning flows.
            </p>
          </div>
        </div>

        <label className="flex items-start gap-3 cursor-pointer p-4 rounded-xl bg-surface-container-low dark:bg-[#252b27] border border-[#e4e2e1] dark:border-[#2c332e]">
          <input
            type="checkbox"
            checked={sharedForUrbanPlanning}
            onChange={(e) => setSharedForUrbanPlanning(e.target.checked)}
            disabled={loading}
            className="w-4 h-4 mt-0.5 accent-primary cursor-pointer"
          />
          <div>
            <div className="text-sm font-semibold text-on-surface dark:text-white">
              Share anonymized trip flows for urban mobility planning
            </div>
            <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3] mt-1">
              Released flows remain subject to Laplace ε-differential privacy and k-anonymity suppression (k &ge; 2) enforced on the analytics backend.
              {consent?.updatedAt && (
                <span className="block mt-1">
                  Last updated: {new Date(consent.updatedAt).toLocaleString()}
                </span>
              )}
            </div>
          </div>
        </label>
      </div>
    </div>
  );
}
