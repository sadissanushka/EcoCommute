'use client';

import React, { useState, useEffect, useCallback } from 'react';
import { Play, Calendar, Shield } from 'lucide-react';
import {
  govApi,
  PrivacyBudgetStatus,
  NoiseProfile,
  GovFlowItem,
} from '@/lib/api';

export default function GovDashboardPage() {
  const today = new Date().toISOString().slice(0, 10);
  const [epsilon, setEpsilon] = useState(1.0);
  const [kThreshold, setKThreshold] = useState(5);
  const [fromDate, setFromDate] = useState('2026-01-01');
  const [toDate, setToDate] = useState(today);

  const [budget, setBudget] = useState<PrivacyBudgetStatus | null>(null);
  const [noiseProfile, setNoiseProfile] = useState<NoiseProfile | null>(null);
  const [flows, setFlows] = useState<GovFlowItem[] | null>(null);
  const [kStats, setKStats] = useState<{
    kThreshold: number;
    totalPairs: number;
    releasedPairs: number;
    suppressedPairs: number;
    utilityLossPct: number;
  } | null>(null);
  const [lastQueryMeta, setLastQueryMeta] = useState<{
    isCached: boolean;
    epsilon: number;
    k: number;
  } | null>(null);

  const [loadingInit, setLoadingInit] = useState(true);
  const [runningQuery, setRunningQuery] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadBudget = useCallback(async () => {
    try {
      const b = await govApi.getBudget();
      setBudget(b);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load privacy budget');
    } finally {
      setLoadingInit(false);
    }
  }, []);

  useEffect(() => {
    loadBudget();
  }, [loadBudget]);

  useEffect(() => {
    let active = true;
    govApi
      .getNoiseProfile(epsilon, 2.0)
      .then((profile) => {
        if (active) setNoiseProfile(profile);
      })
      .catch(() => {
        if (active) setNoiseProfile(null);
      });
    return () => {
      active = false;
    };
  }, [epsilon]);

  const handleRunQuery = async () => {
    setRunningQuery(true);
    setError(null);
    try {
      const res = await govApi.getFlows({
        epsilon,
        k: kThreshold,
        from: fromDate,
        to: toDate,
      });
      setFlows(res.data.flows);
      setKStats(res.data.kAnonymity);
      setBudget(res.meta.budget);
      setLastQueryMeta({
        isCached: res.meta.isCached,
        epsilon: res.data.differentialPrivacy.epsilon,
        k: res.data.kAnonymity.kThreshold,
      });
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Failed to execute differentially private flow query'
      );
    } finally {
      setRunningQuery(false);
    }
  };

  return (
    <div className="space-y-8 max-w-7xl mx-auto">
      <div className="pb-6 border-b border-[#e0dedd] dark:border-[#272c29]">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold text-on-surface dark:text-white tracking-tight">
              Urban Commute Flow Heatmap
            </h1>
            <p className="text-sm text-on-surface-variant dark:text-[#a6b2a3] mt-1">
              Multi-company aggregate traffic density with server-enforced ε-differential privacy and k-anonymity suppression.
            </p>
          </div>
          <div className="flex items-center gap-3 flex-wrap">
            <div className="text-xs bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] rounded-lg px-3 py-2">
              Remaining Budget:{' '}
              <span className="font-semibold text-primary">
                {loadingInit
                  ? '...'
                  : budget
                  ? `${budget.remainingBudget.toFixed(2)} / ${budget.maxBudget.toFixed(2)} ε`
                  : 'Unavailable'}
              </span>
            </div>
            <div className="text-xs bg-secondary/10 border border-secondary/20 rounded-lg px-3 py-2 text-secondary font-medium">
              k = {kThreshold} Suppression
            </div>
          </div>
        </div>
      </div>

      {error && (
        <div className="p-4 rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] rounded-2xl p-6 space-y-5">
          <h2 className="text-sm font-bold uppercase tracking-wider text-on-surface dark:text-white">
            Query &amp; Privacy Controls
          </h2>

          <div>
            <div className="flex justify-between text-sm mb-2">
              <span className="text-on-surface-variant dark:text-[#a6b2a3]">Privacy Parameter (ε):</span>
              <span className="font-bold text-secondary">{epsilon.toFixed(1)}</span>
            </div>
            <input
              type="range"
              min="0.2"
              max="3.0"
              step="0.2"
              value={epsilon}
              onChange={(e) => setEpsilon(parseFloat(e.target.value))}
              className="w-full accent-primary cursor-pointer"
            />
            <div className="flex justify-between text-xs text-on-surface-variant dark:text-[#a6b2a3] mt-1">
              <span>Strong (0.2)</span>
              <span>Balanced (1.0)</span>
              <span>High Utility (3.0)</span>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3 text-xs">
            <div>
              <label className="block font-semibold mb-1">k-Threshold (&ge; 2)</label>
              <input
                type="number"
                min={2}
                max={100}
                value={kThreshold}
                onChange={(e) => setKThreshold(Math.max(2, parseInt(e.target.value || '2', 10)))}
                className="w-full px-3 py-2 bg-surface-container-low dark:bg-[#252b27] border border-[#e4e2e1] dark:border-[#2c332e] rounded-xl outline-none"
              />
            </div>
            <div>
              <label className="block font-semibold mb-1">Sensitivity (Δ)</label>
              <div className="px-3 py-2 bg-surface-container-low dark:bg-[#252b27] border border-[#e4e2e1] dark:border-[#2c332e] rounded-xl font-mono">
                {noiseProfile ? noiseProfile.sensitivity.toFixed(1) : '2.0'} trips
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3 text-xs">
            <div>
              <label className="block font-semibold mb-1">From</label>
              <input
                type="date"
                value={fromDate}
                onChange={(e) => setFromDate(e.target.value)}
                className="w-full px-2.5 py-2 bg-surface-container-low dark:bg-[#252b27] border border-[#e4e2e1] dark:border-[#2c332e] rounded-xl outline-none"
              />
            </div>
            <div>
              <label className="block font-semibold mb-1">To</label>
              <input
                type="date"
                value={toDate}
                onChange={(e) => setToDate(e.target.value)}
                className="w-full px-2.5 py-2 bg-surface-container-low dark:bg-[#252b27] border border-[#e4e2e1] dark:border-[#2c332e] rounded-xl outline-none"
              />
            </div>
          </div>

          <button
            onClick={handleRunQuery}
            disabled={runningQuery}
            className="w-full flex items-center justify-center gap-2 py-2.5 px-4 bg-primary hover:bg-primary-container disabled:opacity-60 text-on-primary text-xs font-semibold rounded-xl transition"
          >
            <Play className="w-4 h-4" />
            <span>{runningQuery ? 'Executing Query...' : `Run Privatized Query (-${epsilon.toFixed(1)} ε)`}</span>
          </button>
        </div>

        <div className="lg:col-span-2 bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] rounded-2xl p-6 flex flex-col justify-between space-y-4">
          <div>
            <div className="flex items-center justify-between mb-3">
              <h2 className="text-sm font-bold uppercase tracking-wider text-on-surface dark:text-white">
                Laplace Mechanism Preview (0 ε Cost)
              </h2>
              <span className="text-xs px-2.5 py-1 rounded bg-secondary/10 text-secondary border border-secondary/20 font-mono">
                Lap(b = {noiseProfile ? noiseProfile.scaleB.toFixed(2) : (2.0 / epsilon).toFixed(2)})
              </span>
            </div>
            <p className="text-xs text-on-surface-variant dark:text-[#a6b2a3] leading-relaxed">
              Adjusting ε previews noise parameters from <code>/gov/noise-profile</code> without spending your privacy budget. Budget is only deducted when you run a query, and identical repeat queries are served from cache at 0 ε cost.
            </p>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mt-5">
              <div className="p-4 rounded-xl bg-surface-container-low dark:bg-[#252b27] border border-[#e4e2e1] dark:border-[#2c332e]">
                <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3]">Laplace Scale (b)</div>
                <div className="text-xl font-bold font-mono mt-1">
                  {noiseProfile ? noiseProfile.scaleB.toFixed(2) : '—'}
                </div>
              </div>
              <div className="p-4 rounded-xl bg-surface-container-low dark:bg-[#252b27] border border-[#e4e2e1] dark:border-[#2c332e]">
                <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3]">Theoretical Variance</div>
                <div className="text-xl font-bold font-mono mt-1">
                  {noiseProfile ? noiseProfile.variance.toFixed(2) : '—'}
                </div>
              </div>
              <div className="p-4 rounded-xl bg-surface-container-low dark:bg-[#252b27] border border-[#e4e2e1] dark:border-[#2c332e]">
                <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3]">95% Error Bound</div>
                <div className="text-xl font-bold font-mono mt-1">
                  {noiseProfile ? `±${noiseProfile.errorBound95.toFixed(1)}` : '—'}
                </div>
              </div>
            </div>
          </div>

          {kStats && lastQueryMeta && (
            <div className="pt-4 border-t border-[#e0dedd] dark:border-[#272c29] flex flex-wrap items-center justify-between gap-2 text-xs text-on-surface-variant dark:text-[#a6b2a3]">
              <span>
                Last Query: ε={lastQueryMeta.epsilon}, k={lastQueryMeta.k} &bull;{' '}
                {lastQueryMeta.isCached ? 'Served from cache (0 ε spent)' : 'Fresh query executed'}
              </span>
              <span>
                Released: {kStats.releasedPairs}/{kStats.totalPairs} pairs ({kStats.suppressedPairs} suppressed, {kStats.utilityLossPct}% loss)
              </span>
            </div>
          )}
        </div>
      </div>

      <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] rounded-2xl overflow-hidden">
        <div className="p-5 border-b border-[#e0dedd] dark:border-[#272c29] flex items-center justify-between">
          <h2 className="text-base font-bold text-on-surface dark:text-white tracking-tight">
            Zone-to-Zone Commute Flows
          </h2>
          <div className="flex items-center gap-1.5 text-xs text-on-surface-variant dark:text-[#a6b2a3]">
            <Shield className="w-4 h-4 text-primary" />
            <span>Protected by /gov/flows</span>
          </div>
        </div>

        {flows === null ? (
          <div className="py-12 text-center text-sm text-on-surface-variant dark:text-[#a6b2a3]">
            Select privacy parameters and click <strong>Run Privatized Query</strong> to retrieve anonymized commute flows.
          </div>
        ) : flows.length === 0 ? (
          <div className="py-12 text-center text-sm text-on-surface-variant dark:text-[#a6b2a3]">
            No spatial zone commute flows recorded for the selected window.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs uppercase font-semibold text-on-surface-variant dark:text-[#a6b2a3] border-b border-[#e0dedd] dark:border-[#272c29]">
                <tr>
                  <th className="px-6 py-3.5">Origin Zone</th>
                  <th className="px-6 py-3.5">Destination Zone</th>
                  <th className="px-6 py-3.5">Released Count</th>
                  <th className="px-6 py-3.5">Privacy Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#e0dedd] dark:divide-[#272c29]">
                {flows.map((flow, idx) => (
                  <tr key={`${flow.originZoneId}-${flow.destZoneId}-${idx}`}>
                    <td className="px-6 py-4 font-medium text-on-surface dark:text-white">
                      {flow.originZoneName}
                    </td>
                    <td className="px-6 py-4">{flow.destZoneName}</td>
                    <td className="px-6 py-4 font-mono font-bold text-secondary">
                      {flow.displayCount}
                    </td>
                    <td className="px-6 py-4">
                      {flow.isSuppressed ? (
                        <span className="px-2 py-0.5 rounded text-xs font-medium bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20">
                          Suppressed (&lt; {kStats?.kThreshold ?? kThreshold})
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 rounded text-xs font-medium bg-primary/10 text-primary border border-primary/20">
                          Laplace Perturbed
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
