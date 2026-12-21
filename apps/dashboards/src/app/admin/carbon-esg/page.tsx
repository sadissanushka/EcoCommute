'use client';

import React, { useState, useEffect, useCallback } from 'react';
import { Leaf, Trees, Wallet, Route, Download, Calendar } from 'lucide-react';
import {
  analyticsApi,
  AnalyticsSummaryResponse,
  DepartmentBreakdownItem,
  MonthlyCo2SeriesItem,
} from '@/lib/api';

export default function CarbonEsgPage() {
  const today = new Date().toISOString().slice(0, 10);
  const [fromDate, setFromDate] = useState('2026-01-01');
  const [toDate, setToDate] = useState(today);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [summary, setSummary] = useState<AnalyticsSummaryResponse | null>(null);
  const [departments, setDepartments] = useState<DepartmentBreakdownItem[]>([]);
  const [monthlySeries, setMonthlySeries] = useState<MonthlyCo2SeriesItem[]>([]);

  const loadEsg = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [sumRes, deptRes, tsRes] = await Promise.all([
        analyticsApi.getSummary({ from: fromDate, to: toDate }),
        analyticsApi.getByDepartment({ from: fromDate, to: toDate }),
        analyticsApi.getTimeseries('month'),
      ]);
      setSummary(sumRes);
      setDepartments(deptRes.departments);
      setMonthlySeries(tsRes.series);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load ESG metrics');
    } finally {
      setLoading(false);
    }
  }, [fromDate, toDate]);

  useEffect(() => {
    loadEsg();
  }, [loadEsg]);

  const handleExportCsv = async () => {
    setExporting(true);
    setError(null);
    try {
      await analyticsApi.downloadExportCsv();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to export GRI CSV report');
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="space-y-8 max-w-7xl mx-auto">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pb-6 border-b border-[#e0dedd] dark:border-[#272c29]">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-on-surface dark:text-white">
            Scope-3 Commute & ESG Performance
          </h1>
          <p className="text-sm text-on-surface-variant dark:text-[#a6b2a3] mt-1">
            Aggregated corporate commute carbon abatement based on 0.171 kg CO₂/km solo-vehicle baseline.
          </p>
        </div>

        <div className="flex items-center gap-3 flex-wrap">
          <div className="flex items-center gap-2 bg-surface-container-low dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] rounded-xl px-3 py-1.5 text-xs">
            <Calendar className="w-4 h-4 text-primary" />
            <input
              type="date"
              value={fromDate}
              onChange={(e) => setFromDate(e.target.value)}
              className="bg-transparent outline-none text-on-surface dark:text-white"
            />
            <span>to</span>
            <input
              type="date"
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
              className="bg-transparent outline-none text-on-surface dark:text-white"
            />
          </div>

          <button
            onClick={handleExportCsv}
            disabled={exporting}
            className="flex items-center gap-2 px-4 py-2 bg-primary hover:bg-primary-container disabled:opacity-60 text-on-primary text-xs font-semibold rounded-xl transition"
          >
            <Download className="w-4 h-4" />
            <span>{exporting ? 'Exporting...' : 'Export Ledger (CSV)'}</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="p-4 rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
        <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] p-6 rounded-2xl">
          <div className="flex items-start justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-on-surface-variant dark:text-[#a6b2a3]">
              Total CO₂ Avoided
            </span>
            <div className="w-10 h-10 rounded-xl bg-primary/10 text-primary flex items-center justify-center">
              <Leaf className="w-5 h-5" />
            </div>
          </div>
          <div className="mt-4">
            <div className="text-3xl font-bold text-primary tracking-tight">
              {loading ? '...' : summary ? `${summary.kpis.totalCo2AvoidedKg.toFixed(2)} kg` : '—'}
            </div>
            <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3] mt-2">
              {summary ? `${summary.kpis.totalTrips.toLocaleString()} trips evaluated` : 'Unavailable'}
            </div>
          </div>
        </div>

        <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] p-6 rounded-2xl">
          <div className="flex items-start justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-on-surface-variant dark:text-[#a6b2a3]">
              Equivalent Absorption
            </span>
            <div className="w-10 h-10 rounded-xl bg-primary/10 text-primary flex items-center justify-center">
              <Trees className="w-5 h-5" />
            </div>
          </div>
          <div className="mt-4">
            <div className="text-3xl font-bold text-on-surface dark:text-white tracking-tight">
              {loading ? '...' : summary ? `${summary.kpis.treeEquivalentSaved} trees` : '—'}
            </div>
            <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3] mt-2">
              At 21.77 kg CO₂/tree/year
            </div>
          </div>
        </div>

        <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] p-6 rounded-2xl">
          <div className="flex items-start justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-on-surface-variant dark:text-[#a6b2a3]">
              Total Shared Distance
            </span>
            <div className="w-10 h-10 rounded-xl bg-secondary/10 text-secondary flex items-center justify-center">
              <Route className="w-5 h-5" />
            </div>
          </div>
          <div className="mt-4">
            <div className="text-3xl font-bold text-secondary tracking-tight">
              {loading ? '...' : summary ? `${summary.kpis.totalDistanceKm.toFixed(1)} km` : '—'}
            </div>
            <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3] mt-2">
              Avg occupancy: {summary ? summary.kpis.avgOccupancy.toFixed(2) : '—'} riders/trip
            </div>
          </div>
        </div>

        <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] p-6 rounded-2xl">
          <div className="flex items-start justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-on-surface-variant dark:text-[#a6b2a3]">
              Fuel Reimbursed
            </span>
            <div className="w-10 h-10 rounded-xl bg-primary/10 text-primary flex items-center justify-center">
              <Wallet className="w-5 h-5" />
            </div>
          </div>
          <div className="mt-4">
            <div className="text-3xl font-bold text-on-surface dark:text-white tracking-tight">
              {loading ? '...' : summary ? `LKR ${summary.kpis.fuelReimbursedLkr.toLocaleString()}` : '—'}
            </div>
            <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3] mt-2">
              Verified ledger credits
            </div>
          </div>
        </div>
      </div>

      <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] rounded-2xl p-6">
        <h2 className="text-base font-bold text-on-surface dark:text-white pb-4 border-b border-[#e0dedd] dark:border-[#272c29] mb-4">
          Departmental Carbon & Ride Breakdown
        </h2>
        {loading ? (
          <div className="py-8 text-center text-sm text-on-surface-variant dark:text-[#a6b2a3]">
            Loading departmental metrics...
          </div>
        ) : departments.length === 0 ? (
          <div className="py-8 text-center text-sm text-on-surface-variant dark:text-[#a6b2a3]">
            No analytical trip facts found for this date window.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-[#e0dedd] dark:border-[#272c29] text-xs uppercase font-semibold text-on-surface-variant dark:text-[#a6b2a3]">
                  <th className="py-3 px-4">Department</th>
                  <th className="py-3 px-4">Trips</th>
                  <th className="py-3 px-4">Riders</th>
                  <th className="py-3 px-4">Distance (km)</th>
                  <th className="py-3 px-4">CO₂ Avoided (kg)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#e0dedd] dark:divide-[#272c29]">
                {departments.map((row) => (
                  <tr key={row.department} className="hover:bg-surface-container-low dark:hover:bg-[#252b27]">
                    <td className="py-3.5 px-4 font-semibold text-on-surface dark:text-white">{row.department}</td>
                    <td className="py-3.5 px-4">{row.totalTrips.toLocaleString()}</td>
                    <td className="py-3.5 px-4">{row.totalRiders.toLocaleString()}</td>
                    <td className="py-3.5 px-4 font-mono">{row.totalDistanceKm.toFixed(2)}</td>
                    <td className="py-3.5 px-4 font-semibold text-primary">{row.totalCo2AvoidedKg.toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] rounded-2xl p-6">
        <h2 className="text-base font-bold text-on-surface dark:text-white pb-4 border-b border-[#e0dedd] dark:border-[#272c29] mb-4">
          Monthly Emissions Ledger
        </h2>
        {monthlySeries.length === 0 ? (
          <div className="py-8 text-center text-sm text-on-surface-variant dark:text-[#a6b2a3]">
            No monthly time-series buckets populated yet.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-[#e0dedd] dark:border-[#272c29] text-xs uppercase font-semibold text-on-surface-variant dark:text-[#a6b2a3]">
                  <th className="py-3 px-4">Month</th>
                  <th className="py-3 px-4">Completed Trips</th>
                  <th className="py-3 px-4">Emitted CO₂ (kg)</th>
                  <th className="py-3 px-4">Avoided CO₂ (kg)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#e0dedd] dark:divide-[#272c29]">
                {monthlySeries.map((m) => (
                  <tr key={m.month}>
                    <td className="py-3 px-4 font-mono font-semibold">{m.month}</td>
                    <td className="py-3 px-4">{m.completedTrips.toLocaleString()}</td>
                    <td className="py-3 px-4 font-mono">{Number(m.co2Kg).toFixed(2)}</td>
                    <td className="py-3 px-4 font-semibold text-primary">{Number(m.co2AvoidedKg).toFixed(2)}</td>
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
