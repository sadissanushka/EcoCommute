'use client';

import React, { useState, useEffect, useCallback } from 'react';
import Link from 'next/link';
import { ShieldCheck, MapPin, Activity, Play } from 'lucide-react';
import {
  analyticsApi,
  govApi,
  getStoredUser,
  ZoneBreakdownItem,
  PrivacyBudgetStatus,
  GovFlowItem,
} from '@/lib/api';

export default function GovernmentAnalyticsPage() {
  const user = getStoredUser();
  const isAdmin = user?.role === 'admin';

  const [loading, setLoading] = useState(true);
  const [queryingFlows, setQueryingFlows] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [budget, setBudget] = useState<PrivacyBudgetStatus | null>(null);
  const [companyZones, setCompanyZones] = useState<ZoneBreakdownItem[]>([]);
  const [dpFlows, setDpFlows] = useState<GovFlowItem[] | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const tasks: [Promise<PrivacyBudgetStatus>, Promise<{ zones: ZoneBreakdownItem[] }> | null] = [
        govApi.getBudget(),
        isAdmin ? analyticsApi.getByZone() : null,
      ];
      const budgetRes = await tasks[0];
      setBudget(budgetRes);
      if (tasks[1]) {
        const zRes = await tasks[1];
        setCompanyZones(zRes.zones);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load urban mobility analytics');
    } finally {
      setLoading(false);
    }
  }, [isAdmin]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleQueryPublicZones = async () => {
    setQueryingFlows(true);
    setError(null);
    try {
      const res = await govApi.getFlows({ epsilon: 1.0, k: 5 });
      setDpFlows(res.data.flows);
      setBudget(res.meta.budget);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to fetch DP zone breakdown');
    } finally {
      setQueryingFlows(false);
    }
  };

  const totalZoneTrips = companyZones.reduce((sum, z) => sum + z.totalTrips, 0);
  const totalZoneCo2 = companyZones.reduce((sum, z) => sum + z.totalCo2AvoidedKg, 0);

  return (
    <div className="space-y-8 max-w-7xl mx-auto">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pb-6 border-b border-[#e0dedd] dark:border-[#272c29]">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-on-surface dark:text-white">
            Urban Spatial Zone Analytics
          </h1>
          <p className="text-sm text-on-surface-variant dark:text-[#a6b2a3] mt-1">
            Spatial origin-destination commute distribution and privacy budget status.
          </p>
        </div>

        <Link
          href="/gov"
          className="text-xs font-semibold px-4 py-2 rounded-xl border border-[#e4e2e1] dark:border-[#2c332e] hover:bg-surface-container-low dark:hover:bg-[#252b27]"
        >
          Open Privacy Control Panel &rarr;
        </Link>
      </div>

      {error && (
        <div className="p-4 rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-5">
        <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] p-6 rounded-2xl">
          <div className="flex justify-between items-start text-xs font-semibold uppercase text-on-surface-variant dark:text-[#a6b2a3]">
            <span>Remaining DP Budget</span>
            <ShieldCheck className="w-5 h-5 text-primary" />
          </div>
          <div className="mt-4 text-3xl font-bold text-primary">
            {loading ? '...' : budget ? `${budget.remainingBudget.toFixed(2)} ε` : '—'}
          </div>
          <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3] mt-2">
            {budget ? `${budget.spentBudget.toFixed(2)} of ${budget.maxBudget.toFixed(2)} ε spent` : 'Unavailable'}
          </div>
        </div>

        <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] p-6 rounded-2xl">
          <div className="flex justify-between items-start text-xs font-semibold uppercase text-on-surface-variant dark:text-[#a6b2a3]">
            <span>Tracked Corridors</span>
            <MapPin className="w-5 h-5 text-secondary" />
          </div>
          <div className="mt-4 text-3xl font-bold text-secondary">
            {isAdmin ? companyZones.length : dpFlows ? dpFlows.length : '—'}
          </div>
          <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3] mt-2">
            {isAdmin ? 'Organization O-D pairs' : 'Run DP query below to view pairs'}
          </div>
        </div>

        <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] p-6 rounded-2xl">
          <div className="flex justify-between items-start text-xs font-semibold uppercase text-on-surface-variant dark:text-[#a6b2a3]">
            <span>{isAdmin ? 'Zone CO₂ Avoided' : 'Privacy Mechanism'}</span>
            <Activity className="w-5 h-5 text-primary" />
          </div>
          <div className="mt-4 text-3xl font-bold text-on-surface dark:text-white">
            {isAdmin ? `${totalZoneCo2.toFixed(1)} kg` : 'Laplace'}
          </div>
          <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3] mt-2">
            {isAdmin ? `${totalZoneTrips.toLocaleString()} trips mapped` : 'CSPRNG + k-anonymity'}
          </div>
        </div>
      </div>

      {isAdmin ? (
        <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] rounded-2xl p-6">
          <h2 className="text-base font-bold text-on-surface dark:text-white pb-4 border-b border-[#e0dedd] dark:border-[#272c29] mb-4">
            Company Spatial Zone Breakdown (/analytics/by-zone)
          </h2>
          {companyZones.length === 0 ? (
            <div className="py-10 text-center text-sm text-on-surface-variant dark:text-[#a6b2a3]">
              No zone-mapped completed trips recorded for your organization yet.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-[#e0dedd] dark:border-[#272c29] text-xs uppercase font-semibold text-on-surface-variant dark:text-[#a6b2a3]">
                    <th className="py-3 px-4">Origin Zone</th>
                    <th className="py-3 px-4">Destination Zone</th>
                    <th className="py-3 px-4">Trips</th>
                    <th className="py-3 px-4">Distance (km)</th>
                    <th className="py-3 px-4">CO₂ Avoided (kg)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#e0dedd] dark:divide-[#272c29]">
                  {companyZones.map((z, i) => (
                    <tr key={`${z.originZoneId}-${z.destZoneId}-${i}`}>
                      <td className="py-3.5 px-4 font-semibold text-on-surface dark:text-white">
                        {z.originZoneName || 'Unmapped'}
                      </td>
                      <td className="py-3.5 px-4">{z.destZoneName || 'Unmapped'}</td>
                      <td className="py-3.5 px-4 font-mono">{z.totalTrips.toLocaleString()}</td>
                      <td className="py-3.5 px-4 font-mono">{z.totalDistanceKm.toFixed(1)}</td>
                      <td className="py-3.5 px-4 font-semibold text-primary">
                        {z.totalCo2AvoidedKg.toFixed(2)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : (
        <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] rounded-2xl p-6 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-[#e0dedd] dark:border-[#272c29]">
            <div>
              <h2 className="text-base font-bold text-on-surface dark:text-white">
                Differentially Private Zone Pairs (ε = 1.0, k = 5)
              </h2>
              <p className="text-xs text-on-surface-variant dark:text-[#a6b2a3]">
                Explicit trigger avoids unintentional budget consumption on page load.
              </p>
            </div>
            <button
              onClick={handleQueryPublicZones}
              disabled={queryingFlows}
              className="flex items-center gap-2 px-4 py-2 bg-primary hover:bg-primary-container disabled:opacity-60 text-on-primary text-xs font-semibold rounded-xl"
            >
              <Play className="w-3.5 h-3.5" />
              <span>{queryingFlows ? 'Querying...' : 'Query DP Zone Flows (-1.0 ε)'}</span>
            </button>
          </div>

          {dpFlows === null ? (
            <div className="py-10 text-center text-sm text-on-surface-variant dark:text-[#a6b2a3]">
              Click <strong>Query DP Zone Flows</strong> above or open the Privacy Control Panel to customize ε and k.
            </div>
          ) : dpFlows.length === 0 ? (
            <div className="py-10 text-center text-sm text-on-surface-variant dark:text-[#a6b2a3]">
              No zone pairs returned for the current dataset.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-[#e0dedd] dark:border-[#272c29] text-xs uppercase font-semibold text-on-surface-variant dark:text-[#a6b2a3]">
                    <th className="py-3 px-4">Origin Zone</th>
                    <th className="py-3 px-4">Destination Zone</th>
                    <th className="py-3 px-4">Privatized Trips</th>
                    <th className="py-3 px-4">Suppression</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#e0dedd] dark:divide-[#272c29]">
                  {dpFlows.map((f, idx) => (
                    <tr key={`${f.originZoneId}-${f.destZoneId}-${idx}`}>
                      <td className="py-3 px-4 font-semibold">{f.originZoneName}</td>
                      <td className="py-3 px-4">{f.destZoneName}</td>
                      <td className="py-3 px-4 font-mono font-bold text-secondary">{f.displayCount}</td>
                      <td className="py-3 px-4 text-xs">
                        {f.isSuppressed ? 'Suppressed (< 5)' : 'Released'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
