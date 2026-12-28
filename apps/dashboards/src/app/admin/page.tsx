'use client';

import React, { useState, useEffect, useCallback } from 'react';
import Link from 'next/link';
import {
  Users,
  Bus,
  Clock,
  Leaf,
  Download,
  AlertTriangle,
  RefreshCw,
} from 'lucide-react';
import {
  analyticsApi,
  adminFleetApi,
  safetyApi,
  AnalyticsSummaryResponse,
  DepartmentBreakdownItem,
  AdminStats,
  AdminTripItem,
} from '@/lib/api';

function computeDateRange(period: 'today' | '7d' | '30d'): { from: string; to: string } {
  const end = new Date();
  const start = new Date(end);
  if (period === '7d') {
    start.setDate(start.getDate() - 6);
  } else if (period === '30d') {
    start.setDate(start.getDate() - 29);
  }
  return {
    from: start.toISOString().slice(0, 10),
    to: end.toISOString().slice(0, 10),
  };
}

export default function OperationsOverviewPage() {
  const [filterPeriod, setFilterPeriod] = useState<'today' | '7d' | '30d'>('30d');
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [summary, setSummary] = useState<AnalyticsSummaryResponse | null>(null);
  const [departments, setDepartments] = useState<DepartmentBreakdownItem[]>([]);
  const [stats, setStats] = useState<AdminStats | null>(null);
  const [trips, setTrips] = useState<AdminTripItem[]>([]);
  const [activeSosCount, setActiveSosCount] = useState<number | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    const range = computeDateRange(filterPeriod);

    const results = await Promise.allSettled([
      analyticsApi.getSummary(range),
      analyticsApi.getByDepartment(range),
      adminFleetApi.getStats(),
      adminFleetApi.getTrips(),
      safetyApi.getActiveSos(),
    ]);

    const errors: string[] = [];

    if (results[0].status === 'fulfilled') setSummary(results[0].value);
    else {
      setSummary(null);
      errors.push(`Analytics summary: ${results[0].reason?.message || 'failed'}`);
    }

    if (results[1].status === 'fulfilled') setDepartments(results[1].value.departments);
    else setDepartments([]);

    if (results[2].status === 'fulfilled') setStats(results[2].value);
    else {
      setStats(null);
      errors.push(`Fleet stats: ${results[2].reason?.message || 'failed'}`);
    }

    if (results[3].status === 'fulfilled') setTrips(results[3].value);
    else {
      setTrips([]);
      errors.push(`Trips list: ${results[3].reason?.message || 'failed'}`);
    }

    if (results[4].status === 'fulfilled') setActiveSosCount(results[4].value.count);
    else setActiveSosCount(null);

    if (errors.length > 0) {
      setError(errors.join(' | '));
    }
    setLoading(false);
  }, [filterPeriod]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleExport = async () => {
    setExporting(true);
    setError(null);
    try {
      await analyticsApi.downloadExportCsv();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to export ESG summary CSV');
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="space-y-8 max-w-7xl mx-auto">
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-6 border-b border-[#e0dedd] dark:border-[#272c29]">
        <div>
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="text-2xl font-bold tracking-tight text-on-surface dark:text-white">
              Operations Overview
            </h1>
            {activeSosCount !== null && activeSosCount > 0 && (
              <Link href="/admin/safety" className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-red-100 dark:bg-red-950/50 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-900 text-xs font-semibold">
                <AlertTriangle className="w-3.5 h-3.5" />
                <span>{activeSosCount} Active SOS Alert{activeSosCount > 1 ? 's' : ''}</span>
              </Link>
            )}
          </div>
          <p className="text-sm text-on-surface-variant dark:text-[#a6b2a3] mt-1">
            Live corporate commute analytics, fleet dispatch counts, and safety status.
          </p>
        </div>

        <div className="flex items-center gap-3 flex-wrap">
          <div className="flex items-center p-1 bg-surface-container-low dark:bg-[#1d211e] rounded-xl border border-[#e4e2e1] dark:border-[#2c332e]">
            {(['today', '7d', '30d'] as const).map((p) => (
              <button
                key={p}
                onClick={() => setFilterPeriod(p)}
                className={`px-3.5 py-1.5 text-xs rounded-lg font-semibold transition ${
                  filterPeriod === p
                    ? 'bg-primary text-on-primary'
                    : 'text-on-surface-variant dark:text-[#a6b2a3] hover:text-on-surface dark:hover:text-white'
                }`}
              >
                {p === 'today' ? 'Today' : p.toUpperCase()}
              </button>
            ))}
          </div>

          <button
            onClick={loadData}
            disabled={loading}
            className="flex items-center gap-1.5 px-3.5 py-2 bg-surface-container-low dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] text-xs font-semibold rounded-xl"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Refresh</span>
          </button>

          <button
            onClick={handleExport}
            disabled={exporting}
            className="flex items-center gap-2 px-4 py-2 bg-primary hover:bg-primary-container disabled:opacity-60 text-on-primary text-xs font-semibold rounded-xl transition"
          >
            <Download className="w-4 h-4" />
            <span>{exporting ? 'Exporting...' : 'Export Summary'}</span>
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
          <div className="flex items-start justify-between text-xs font-semibold uppercase text-on-surface-variant dark:text-[#a6b2a3]">
            <span>Riders (Selected Period)</span>
            <div className="w-9 h-9 rounded-xl bg-primary/10 text-primary flex items-center justify-center">
              <Users className="w-5 h-5" />
            </div>
          </div>
          <div className="mt-4">
            <div className="text-3xl font-bold text-on-surface dark:text-white tracking-tight">
              {loading ? '...' : summary ? summary.kpis.totalRiders.toLocaleString() : '—'}
            </div>
            <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3] mt-2">
              {summary ? `${summary.kpis.totalTrips.toLocaleString()} completed trips recorded` : 'Unavailable'}
            </div>
          </div>
        </div>

        <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] p-6 rounded-2xl">
          <div className="flex items-start justify-between text-xs font-semibold uppercase text-on-surface-variant dark:text-[#a6b2a3]">
            <span>Active Trips Today</span>
            <div className="w-9 h-9 rounded-xl bg-secondary/10 text-secondary flex items-center justify-center">
              <Bus className="w-5 h-5" />
            </div>
          </div>
          <div className="mt-4">
            <div className="text-3xl font-bold text-on-surface dark:text-white tracking-tight">
              {loading ? '...' : stats ? `${stats.activeTripsToday} / ${stats.totalTripsToday}` : '—'}
            </div>
            <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3] mt-2">
              {stats ? `${stats.activeVehicles} active vehicles (${stats.totalFleetCapacity} seats)` : 'Unavailable'}
            </div>
          </div>
        </div>

        <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] p-6 rounded-2xl">
          <div className="flex items-start justify-between text-xs font-semibold uppercase text-on-surface-variant dark:text-[#a6b2a3]">
            <span>Fleet Seat Occupancy</span>
            <div className="w-9 h-9 rounded-xl bg-primary/10 text-primary flex items-center justify-center">
              <Clock className="w-5 h-5" />
            </div>
          </div>
          <div className="mt-4">
            <div className="text-3xl font-bold text-primary tracking-tight">
              {loading ? '...' : stats ? `${stats.averageOccupancyRate}%` : '—'}
            </div>
            <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3] mt-2">
              {stats ? `${stats.waitlistQueue} riders on waitlist` : 'Unavailable'}
            </div>
          </div>
        </div>

        <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] p-6 rounded-2xl">
          <div className="flex items-start justify-between text-xs font-semibold uppercase text-on-surface-variant dark:text-[#a6b2a3]">
            <span>Carbon Avoided</span>
            <div className="w-9 h-9 rounded-xl bg-primary/10 text-primary flex items-center justify-center">
              <Leaf className="w-5 h-5" />
            </div>
          </div>
          <div className="mt-4">
            <div className="text-3xl font-bold text-primary tracking-tight">
              {loading ? '...' : summary ? `${summary.kpis.totalCo2AvoidedKg.toFixed(1)} kg` : '—'}
            </div>
            <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3] mt-2">
              {summary ? `≈ ${summary.kpis.treeEquivalentSaved} tree-years offset` : 'Unavailable'}
            </div>
          </div>
        </div>
      </div>

      <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] rounded-2xl p-6">
        <div className="flex items-center justify-between pb-4 border-b border-[#e0dedd] dark:border-[#272c29] mb-4">
          <div>
            <h2 className="text-base font-bold text-on-surface dark:text-white">
              Scheduled & Active Shuttle Trips
            </h2>
            <p className="text-xs text-on-surface-variant dark:text-[#a6b2a3] mt-0.5">
              Live operational trips retrieved from the booking service.
            </p>
          </div>
          <Link href="/admin/trips-manifests" className="text-xs font-semibold text-primary hover:underline">
            View Full Dispatch & Manifests &rarr;
          </Link>
        </div>

        {loading ? (
          <div className="py-10 text-center text-sm text-on-surface-variant dark:text-[#a6b2a3]">
            Loading operational trips...
          </div>
        ) : trips.length === 0 ? (
          <div className="py-10 text-center text-sm text-on-surface-variant dark:text-[#a6b2a3]">
            No shuttle trips recorded for your organization yet.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-[#e0dedd] dark:border-[#272c29] text-xs uppercase font-semibold text-on-surface-variant dark:text-[#a6b2a3]">
                  <th className="py-3 px-4">Route</th>
                  <th className="py-3 px-4">Origin &rarr; Destination</th>
                  <th className="py-3 px-4">Vehicle</th>
                  <th className="py-3 px-4">Seats Booked</th>
                  <th className="py-3 px-4">Departure</th>
                  <th className="py-3 px-4">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#e0dedd] dark:divide-[#272c29]">
                {trips.slice(0, 10).map((t) => (
                  <tr key={t.id} className="hover:bg-surface-container-low dark:hover:bg-[#252b27] transition">
                    <td className="py-3.5 px-4 font-semibold text-on-surface dark:text-white">{t.routeName}</td>
                    <td className="py-3.5 px-4 text-xs text-on-surface-variant dark:text-[#a6b2a3]">
                      {t.originName} &rarr; {t.destinationName}
                    </td>
                    <td className="py-3.5 px-4 font-mono text-xs text-on-surface dark:text-white">
                      {t.vehicle.plateNo}
                    </td>
                    <td className="py-3.5 px-4 font-medium text-on-surface dark:text-white">
                      {t.bookedSeats} / {t.capacity} ({t.occupancyRate}%)
                    </td>
                    <td className="py-3.5 px-4 text-xs text-on-surface-variant dark:text-[#a6b2a3]">
                      {new Date(t.departAt).toLocaleString()}
                    </td>
                    <td className="py-3.5 px-4">
                      <span className="text-xs bg-primary/10 text-primary border border-primary/20 px-2.5 py-1 rounded-md font-semibold uppercase">
                        {t.status}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {departments.length > 0 && (
        <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] rounded-2xl p-6">
          <h2 className="text-base font-bold text-on-surface dark:text-white pb-4 border-b border-[#e0dedd] dark:border-[#272c29] mb-4">
            Department Modal & Carbon Summary
          </h2>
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
                {departments.map((d) => (
                  <tr key={d.department}>
                    <td className="py-3 px-4 font-semibold text-on-surface dark:text-white">{d.department}</td>
                    <td className="py-3 px-4">{d.totalTrips.toLocaleString()}</td>
                    <td className="py-3 px-4">{d.totalRiders.toLocaleString()}</td>
                    <td className="py-3 px-4 font-mono">{d.totalDistanceKm.toFixed(1)}</td>
                    <td className="py-3 px-4 font-semibold text-primary">{d.totalCo2AvoidedKg.toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
