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
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-6 border-b border-[var(--border-subtle)]">
        <div>
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="text-2xl font-bold tracking-tight text-[var(--foreground)]">
              Operations Overview
            </h1>
            {activeSosCount !== null && activeSosCount > 0 && (
              <Link href="/admin/safety" className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-red-100 dark:bg-red-950/50 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-900 text-xs font-semibold tabular-nums">
                <AlertTriangle className="w-3.5 h-3.5" />
                <span>{activeSosCount} Active SOS Alert{activeSosCount > 1 ? 's' : ''}</span>
              </Link>
            )}
          </div>
          <p className="text-sm text-[var(--text-muted)] mt-1">
            Live corporate commute analytics, fleet dispatch counts, and safety status.
          </p>
        </div>

        <div className="flex items-center gap-3 flex-wrap">
          <div className="flex items-center p-1 bg-[var(--surface-muted)] rounded-xl border border-[var(--border-subtle)]">
            {(['today', '7d', '30d'] as const).map((p) => (
              <button
                key={p}
                onClick={() => setFilterPeriod(p)}
                className={`px-3.5 py-1.5 text-xs rounded-lg font-semibold transition ${
                  filterPeriod === p
                    ? 'bg-primary text-on-primary'
                    : 'text-[var(--text-muted)] hover:text-[var(--foreground)]'
                }`}
              >
                {p === 'today' ? 'Today' : p.toUpperCase()}
              </button>
            ))}
          </div>

          <button
            onClick={loadData}
            disabled={loading}
            className="flex items-center gap-1.5 px-3.5 py-2 bg-[var(--surface-muted)] border border-[var(--border-subtle)] text-[var(--foreground)] text-xs font-semibold rounded-xl hover:opacity-90 transition"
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
            <span>{exporting ? 'Exporting...' : 'Export summary'}</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="p-4 rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
        <div className="bg-[var(--surface-card)] border border-[var(--border-subtle)] p-6 rounded-2xl">
          <div className="flex items-start justify-between text-xs font-semibold text-[var(--text-muted)]">
            <span>Riders (selected period)</span>
            <div className="w-9 h-9 rounded-xl bg-primary/10 text-primary flex items-center justify-center shrink-0">
              <Users className="w-5 h-5" />
            </div>
          </div>
          <div className="mt-4">
            <div className="text-3xl font-bold text-[var(--foreground)] tracking-tight tabular-nums">
              {loading ? (
                <div className="h-9 w-24 rounded-lg bg-[var(--surface-muted)] animate-pulse" aria-hidden="true" />
              ) : summary ? (
                summary.kpis.totalRiders.toLocaleString()
              ) : (
                '—'
              )}
            </div>
            <div className="text-xs text-[var(--text-muted)] mt-2 tabular-nums">
              {summary ? `${summary.kpis.totalTrips.toLocaleString()} completed trips recorded` : 'Unavailable'}
            </div>
          </div>
        </div>

        <div className="bg-[var(--surface-card)] border border-[var(--border-subtle)] p-6 rounded-2xl">
          <div className="flex items-start justify-between text-xs font-semibold text-[var(--text-muted)]">
            <span>Active trips today</span>
            <div className="w-9 h-9 rounded-xl bg-secondary/10 text-secondary flex items-center justify-center shrink-0">
              <Bus className="w-5 h-5" />
            </div>
          </div>
          <div className="mt-4">
            <div className="text-3xl font-bold text-[var(--foreground)] tracking-tight tabular-nums">
              {loading ? (
                <div className="h-9 w-24 rounded-lg bg-[var(--surface-muted)] animate-pulse" aria-hidden="true" />
              ) : stats ? (
                `${stats.activeTripsToday} / ${stats.totalTripsToday}`
              ) : (
                '—'
              )}
            </div>
            <div className="text-xs text-[var(--text-muted)] mt-2 tabular-nums">
              {stats ? `${stats.activeVehicles} active vehicles (${stats.totalFleetCapacity} seats)` : 'Unavailable'}
            </div>
          </div>
        </div>

        <div className="bg-[var(--surface-card)] border border-[var(--border-subtle)] p-6 rounded-2xl">
          <div className="flex items-start justify-between text-xs font-semibold text-[var(--text-muted)]">
            <span>Fleet seat occupancy</span>
            <div className="w-9 h-9 rounded-xl bg-primary/10 text-primary flex items-center justify-center shrink-0">
              <Clock className="w-5 h-5" />
            </div>
          </div>
          <div className="mt-4">
            <div className="text-3xl font-bold text-primary tracking-tight tabular-nums">
              {loading ? (
                <div className="h-9 w-20 rounded-lg bg-[var(--surface-muted)] animate-pulse" aria-hidden="true" />
              ) : stats ? (
                `${stats.averageOccupancyRate}%`
              ) : (
                '—'
              )}
            </div>
            <div className="text-xs text-[var(--text-muted)] mt-2 tabular-nums">
              {stats ? `${stats.waitlistQueue} riders on waitlist` : 'Unavailable'}
            </div>
          </div>
        </div>

        <div className="bg-[var(--surface-card)] border border-[var(--border-subtle)] p-6 rounded-2xl">
          <div className="flex items-start justify-between text-xs font-semibold text-[var(--text-muted)]">
            <span>Carbon avoided</span>
            <div className="w-9 h-9 rounded-xl bg-primary/10 text-primary flex items-center justify-center shrink-0">
              <Leaf className="w-5 h-5" />
            </div>
          </div>
          <div className="mt-4">
            <div className="text-3xl font-bold text-primary tracking-tight tabular-nums">
              {loading ? (
                <div className="h-9 w-28 rounded-lg bg-[var(--surface-muted)] animate-pulse" aria-hidden="true" />
              ) : summary ? (
                `${summary.kpis.totalCo2AvoidedKg.toFixed(1)} kg`
              ) : (
                '—'
              )}
            </div>
            <div className="text-xs text-[var(--text-muted)] mt-2 tabular-nums">
              {summary ? `≈ ${summary.kpis.treeEquivalentSaved} tree-years offset` : 'Unavailable'}
            </div>
          </div>
        </div>
      </div>

      <div className="bg-[var(--surface-card)] border border-[var(--border-subtle)] rounded-2xl p-6">
        <div className="flex items-center justify-between gap-4 pb-4 border-b border-[var(--border-subtle)] mb-4">
          <div>
            <h2 className="text-base font-bold text-[var(--foreground)]">
              Scheduled and active shuttle trips
            </h2>
            <p className="text-xs text-[var(--text-muted)] mt-0.5">
              Live operational trips retrieved from the booking service.
            </p>
          </div>
          <Link href="/admin/trips-manifests" className="text-xs font-semibold text-primary hover:underline shrink-0">
            View dispatch & manifests &rarr;
          </Link>
        </div>

        {loading ? (
          <div className="space-y-3 py-4" aria-label="Loading operational trips">
            <div className="h-8 rounded-lg bg-[var(--surface-muted)] animate-pulse" />
            <div className="h-8 rounded-lg bg-[var(--surface-muted)] animate-pulse" />
            <div className="h-8 rounded-lg bg-[var(--surface-muted)] animate-pulse" />
          </div>
        ) : trips.length === 0 ? (
          <div className="py-10 text-center text-sm text-[var(--text-muted)]">
            No shuttle trips recorded for your organization yet.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-[var(--border-subtle)] text-xs font-semibold text-[var(--text-muted)]">
                  <th className="py-3 px-4">Route</th>
                  <th className="py-3 px-4">Origin &rarr; Destination</th>
                  <th className="py-3 px-4">Vehicle</th>
                  <th className="py-3 px-4">Seats booked</th>
                  <th className="py-3 px-4">Departure</th>
                  <th className="py-3 px-4">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {trips.slice(0, 10).map((t) => (
                  <tr key={t.id} className="hover:bg-[var(--surface-muted)] transition">
                    <td className="py-3.5 px-4 font-semibold text-[var(--foreground)]">{t.routeName}</td>
                    <td className="py-3.5 px-4 text-xs text-[var(--text-muted)]">
                      {t.originName} &rarr; {t.destinationName}
                    </td>
                    <td className="py-3.5 px-4 font-mono text-xs text-[var(--foreground)]">
                      {t.vehicle.plateNo}
                    </td>
                    <td className="py-3.5 px-4 font-medium text-[var(--foreground)] tabular-nums">
                      {t.bookedSeats} / {t.capacity} ({t.occupancyRate}%)
                    </td>
                    <td className="py-3.5 px-4 text-xs text-[var(--text-muted)] tabular-nums">
                      {new Date(t.departAt).toLocaleString()}
                    </td>
                    <td className="py-3.5 px-4">
                      <span className="text-xs bg-primary/10 text-primary border border-primary/20 px-2.5 py-1 rounded-md font-semibold capitalize">
                        {t.status.replace(/_/g, ' ')}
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
        <div className="bg-[var(--surface-card)] border border-[var(--border-subtle)] rounded-2xl p-6">
          <h2 className="text-base font-bold text-[var(--foreground)] pb-4 border-b border-[var(--border-subtle)] mb-4">
            Department modal and carbon summary
          </h2>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-[var(--border-subtle)] text-xs font-semibold text-[var(--text-muted)]">
                  <th className="py-3 px-4">Department</th>
                  <th className="py-3 px-4">Trips</th>
                  <th className="py-3 px-4">Riders</th>
                  <th className="py-3 px-4">Distance (km)</th>
                  <th className="py-3 px-4">CO₂ avoided (kg)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {departments.map((d) => (
                  <tr key={d.department}>
                    <td className="py-3 px-4 font-semibold text-[var(--foreground)]">{d.department}</td>
                    <td className="py-3 px-4 tabular-nums">{d.totalTrips.toLocaleString()}</td>
                    <td className="py-3 px-4 tabular-nums">{d.totalRiders.toLocaleString()}</td>
                    <td className="py-3 px-4 font-mono tabular-nums">{d.totalDistanceKm.toFixed(1)}</td>
                    <td className="py-3 px-4 font-semibold text-primary tabular-nums">{d.totalCo2AvoidedKg.toFixed(2)}</td>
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
