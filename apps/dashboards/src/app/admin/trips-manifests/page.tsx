'use client';

import React, { useState, useEffect, useCallback } from 'react';
import {
  ReceiptText,
  Clock,
  CheckCircle2,
  Download,
  Search,
  Users,
  X,
} from 'lucide-react';
import {
  adminFleetApi,
  AdminTripItem,
  AdminStats,
  TripManifestResponse,
  downloadCsvFile,
} from '@/lib/api';

const NEXT_STATUS_OPTIONS: Record<string, string[]> = {
  scheduled: ['boarding', 'cancelled'],
  boarding: ['in_progress', 'scheduled', 'cancelled'],
  in_progress: ['completed', 'cancelled'],
  completed: [],
  cancelled: [],
};

export default function TripsManifestsPage() {
  const [statusFilter, setStatusFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [stats, setStats] = useState<AdminStats | null>(null);
  const [trips, setTrips] = useState<AdminTripItem[]>([]);

  const [selectedTripId, setSelectedTripId] = useState<number | null>(null);
  const [manifestData, setManifestData] = useState<TripManifestResponse | null>(null);
  const [manifestLoading, setManifestLoading] = useState(false);

  const [pendingCancelTripId, setPendingCancelTripId] = useState<number | null>(null);
  const [dispatchingId, setDispatchingId] = useState<number | null>(null);

  const loadTrips = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [statsRes, tripsRes] = await Promise.all([
        adminFleetApi.getStats(),
        adminFleetApi.getTrips({
          status: statusFilter,
          search: searchQuery.trim() || undefined,
        }),
      ]);
      setStats(statsRes);
      setTrips(tripsRes);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load shuttle trips');
    } finally {
      setLoading(false);
    }
  }, [statusFilter, searchQuery]);

  useEffect(() => {
    loadTrips();
  }, [loadTrips]);

  const handleViewManifest = async (tripId: number) => {
    setSelectedTripId(tripId);
    setManifestLoading(true);
    setError(null);
    try {
      const res = await adminFleetApi.getTripManifest(tripId);
      setManifestData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to fetch trip manifest');
      setManifestData(null);
    } finally {
      setManifestLoading(false);
    }
  };

  const handleDispatchStatus = async (tripId: number, status: string) => {
    setDispatchingId(tripId);
    setError(null);
    try {
      await adminFleetApi.dispatchTrip(tripId, { status });
      setPendingCancelTripId(null);
      await loadTrips();
      if (selectedTripId === tripId) {
        await handleViewManifest(tripId);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update trip dispatch status');
    } finally {
      setDispatchingId(null);
    }
  };

  const handleExportMaster = () => {
    downloadCsvFile(
      `trips_manifest_summary_${new Date().toISOString().slice(0, 10)}.csv`,
      ['Trip ID', 'Route', 'Origin', 'Destination', 'Vehicle', 'Driver', 'Departure', 'Booked Seats', 'Capacity', 'Status'],
      trips.map((t) => [
        t.id,
        t.routeName,
        t.originName,
        t.destinationName,
        t.vehicle.plateNo,
        t.driver?.name || 'Unassigned',
        t.departAt,
        t.bookedSeats,
        t.capacity,
        t.status,
      ])
    );
  };

  return (
    <div className="space-y-8 max-w-7xl mx-auto">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pb-6 border-b border-[#e0dedd] dark:border-[#272c29]">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-on-surface dark:text-white">
            Trips &amp; Manifests Control
          </h1>
          <p className="text-sm text-on-surface-variant dark:text-[#a6b2a3] mt-1">
            Inspect passenger manifests, manage shuttle dispatch transitions, and monitor seat occupancy.
          </p>
        </div>

        <button
          onClick={handleExportMaster}
          disabled={trips.length === 0}
          className="flex items-center gap-2 px-4 py-2 bg-primary hover:bg-primary-container disabled:opacity-50 text-on-primary text-xs font-semibold rounded-xl transition"
        >
          <Download className="w-4 h-4" />
          <span>Export Master List</span>
        </button>
      </div>

      {error && (
        <div className="p-4 rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
        <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] p-6 rounded-2xl">
          <div className="flex justify-between items-start text-xs font-semibold uppercase text-on-surface-variant dark:text-[#a6b2a3]">
            <span>Scheduled Today</span>
            <ReceiptText className="w-5 h-5 text-primary" />
          </div>
          <div className="mt-4 text-3xl font-bold text-on-surface dark:text-white">
            {stats ? `${stats.scheduledTripsToday} Trips` : '—'}
          </div>
          <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3] mt-2">
            Total today: {stats ? stats.totalTripsToday : '—'}
          </div>
        </div>

        <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] p-6 rounded-2xl">
          <div className="flex justify-between items-start text-xs font-semibold uppercase text-on-surface-variant dark:text-[#a6b2a3]">
            <span>Active In-Transit</span>
            <Clock className="w-5 h-5 text-secondary" />
          </div>
          <div className="mt-4 text-3xl font-bold text-secondary">
            {stats ? `${stats.activeTripsToday} Trips` : '—'}
          </div>
          <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3] mt-2">
            Boarding or en route
          </div>
        </div>

        <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] p-6 rounded-2xl">
          <div className="flex justify-between items-start text-xs font-semibold uppercase text-on-surface-variant dark:text-[#a6b2a3]">
            <span>Completed Today</span>
            <CheckCircle2 className="w-5 h-5 text-primary" />
          </div>
          <div className="mt-4 text-3xl font-bold text-primary">
            {stats ? `${stats.completedTripsToday} Trips` : '—'}
          </div>
          <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3] mt-2">
            Cancelled today: {stats ? stats.cancelledTripsToday : '—'}
          </div>
        </div>

        <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] p-6 rounded-2xl">
          <div className="flex justify-between items-start text-xs font-semibold uppercase text-on-surface-variant dark:text-[#a6b2a3]">
            <span>Waitlist Queue</span>
            <Users className="w-5 h-5 text-primary" />
          </div>
          <div className="mt-4 text-3xl font-bold text-on-surface dark:text-white">
            {stats ? `${stats.waitlistQueue} Waiting` : '—'}
          </div>
          <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3] mt-2">
            Avg occupancy: {stats ? `${stats.averageOccupancyRate}%` : '—'}
          </div>
        </div>
      </div>

      <div className="flex flex-col sm:flex-row items-center justify-between gap-4">
        <div className="flex items-center gap-3 w-full sm:w-80 bg-surface-container-low dark:bg-[#1d211e] px-3.5 py-2 rounded-xl border border-[#e4e2e1] dark:border-[#2c332e]">
          <Search className="w-4 h-4 text-on-surface-variant dark:text-[#a6b2a3]" />
          <input
            type="text"
            placeholder="Filter by route, plate, driver..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="bg-transparent w-full text-xs outline-none text-on-surface dark:text-white"
          />
        </div>

        <div className="flex items-center gap-2 self-start sm:self-center">
          <span className="text-xs text-on-surface-variant dark:text-[#a6b2a3]">Status:</span>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="px-3 py-1.5 bg-surface-container-low dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] rounded-xl text-xs font-semibold outline-none text-on-surface dark:text-white"
          >
            <option value="all">All Statuses</option>
            <option value="scheduled">Scheduled</option>
            <option value="boarding">Boarding</option>
            <option value="in_progress">In Progress</option>
            <option value="completed">Completed</option>
            <option value="cancelled">Cancelled</option>
          </select>
        </div>
      </div>

      <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] rounded-2xl p-6">
        {loading ? (
          <div className="py-10 text-center text-sm text-on-surface-variant dark:text-[#a6b2a3]">
            Loading trips...
          </div>
        ) : trips.length === 0 ? (
          <div className="py-10 text-center text-sm text-on-surface-variant dark:text-[#a6b2a3]">
            No shuttle trips match the current filter.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-[#e0dedd] dark:border-[#272c29] text-xs uppercase font-semibold text-on-surface-variant dark:text-[#a6b2a3]">
                  <th className="py-3 px-4">Trip ID</th>
                  <th className="py-3 px-4">Route &amp; Path</th>
                  <th className="py-3 px-4">Vehicle &amp; Driver</th>
                  <th className="py-3 px-4">Departure</th>
                  <th className="py-3 px-4">Occupancy</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#e0dedd] dark:divide-[#272c29]">
                {trips.map((m) => {
                  const nextStates = NEXT_STATUS_OPTIONS[m.status] || [];
                  return (
                    <tr key={m.id} className="hover:bg-surface-container-low dark:hover:bg-[#252b27]">
                      <td className="py-3.5 px-4 font-mono font-bold text-primary">#{m.id}</td>
                      <td className="py-3.5 px-4">
                        <div className="font-semibold text-on-surface dark:text-white">{m.routeName}</div>
                        <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3]">
                          {m.originName} &rarr; {m.destinationName}
                        </div>
                      </td>
                      <td className="py-3.5 px-4 text-xs">
                        <div className="font-mono font-semibold">{m.vehicle.plateNo}</div>
                        <div className="text-on-surface-variant dark:text-[#a6b2a3]">
                          {m.driver?.name || 'Unassigned'}
                        </div>
                      </td>
                      <td className="py-3.5 px-4 text-xs">
                        {new Date(m.departAt).toLocaleString()}
                      </td>
                      <td className="py-3.5 px-4 font-mono text-xs font-semibold">
                        {m.bookedSeats} / {m.capacity} ({m.occupancyRate}%)
                      </td>
                      <td className="py-3.5 px-4">
                        <span className="text-xs bg-primary/10 text-primary border border-primary/20 px-2.5 py-1 rounded-md font-semibold uppercase">
                          {m.status}
                        </span>
                      </td>
                      <td className="py-3.5 px-4">
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            onClick={() => handleViewManifest(m.id)}
                            className="px-2.5 py-1 text-xs font-semibold rounded-lg border border-[#e0dedd] dark:border-[#2c332e] hover:bg-surface-container-high dark:hover:bg-[#2a312c]"
                          >
                            Manifest
                          </button>

                          {pendingCancelTripId === m.id ? (
                            <div className="flex items-center gap-1.5">
                              <button
                                disabled={dispatchingId === m.id}
                                onClick={() => handleDispatchStatus(m.id, 'cancelled')}
                                className="px-2.5 py-1 text-xs font-semibold rounded-lg bg-red-600 text-white"
                              >
                                Confirm Cancel
                              </button>
                              <button
                                onClick={() => setPendingCancelTripId(null)}
                                className="px-2 py-1 text-xs rounded-lg border border-[#e0dedd] dark:border-[#2c332e]"
                              >
                                Keep
                              </button>
                            </div>
                          ) : (
                            nextStates.map((nextSt) =>
                              nextSt === 'cancelled' ? (
                                <button
                                  key={nextSt}
                                  disabled={dispatchingId === m.id}
                                  onClick={() => setPendingCancelTripId(m.id)}
                                  className="px-2.5 py-1 text-xs font-semibold rounded-lg border border-red-300 text-red-600 dark:border-red-900 dark:text-red-400"
                                >
                                  Cancel
                                </button>
                              ) : (
                                <button
                                  key={nextSt}
                                  disabled={dispatchingId === m.id}
                                  onClick={() => handleDispatchStatus(m.id, nextSt)}
                                  className="px-2.5 py-1 text-xs font-semibold rounded-lg bg-primary text-on-primary uppercase"
                                >
                                  {nextSt.replace('_', ' ')}
                                </button>
                              )
                            )
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {selectedTripId !== null && (
        <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] rounded-2xl p-6 space-y-4">
          <div className="flex items-center justify-between border-b border-[#e0dedd] dark:border-[#272c29] pb-3">
            <div>
              <h2 className="text-base font-bold text-on-surface dark:text-white">
                Passenger Manifest &mdash; Trip #{selectedTripId}
              </h2>
              {manifestData && (
                <p className="text-xs text-on-surface-variant dark:text-[#a6b2a3]">
                  {manifestData.trip.routeName} &bull; {manifestData.trip.plateNo} &bull;{' '}
                  {manifestData.metrics.occupiedSeats} / {manifestData.metrics.capacity} seats occupied
                </p>
              )}
            </div>
            <button
              onClick={() => {
                setSelectedTripId(null);
                setManifestData(null);
              }}
              className="p-1.5 rounded-lg border border-[#e0dedd] dark:border-[#2c332e]"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {manifestLoading ? (
            <div className="py-6 text-center text-sm text-on-surface-variant dark:text-[#a6b2a3]">
              Loading passenger manifest...
            </div>
          ) : !manifestData || manifestData.manifest.length === 0 ? (
            <div className="py-6 text-center text-sm text-on-surface-variant dark:text-[#a6b2a3]">
              No active passenger bookings found on this trip.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-[#e0dedd] dark:border-[#272c29] text-xs uppercase font-semibold text-on-surface-variant dark:text-[#a6b2a3]">
                    <th className="py-2.5 px-4">Booking ID</th>
                    <th className="py-2.5 px-4">Passenger</th>
                    <th className="py-2.5 px-4">Seats</th>
                    <th className="py-2.5 px-4">Party Size</th>
                    <th className="py-2.5 px-4">Booking Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#e0dedd] dark:divide-[#272c29]">
                  {manifestData.manifest.map((entry) => (
                    <tr key={entry.bookingId}>
                      <td className="py-3 px-4 font-mono text-xs">#{entry.bookingId}</td>
                      <td className="py-3 px-4">
                        <div className="font-semibold">{entry.passengerName}</div>
                        <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3]">
                          {entry.passengerEmail}
                        </div>
                      </td>
                      <td className="py-3 px-4 font-mono text-xs">
                        {entry.assignedSeats.length > 0
                          ? entry.assignedSeats.map((s) => s.label).join(', ')
                          : 'Unassigned'}
                      </td>
                      <td className="py-3 px-4">{entry.partySize}</td>
                      <td className="py-3 px-4">
                        <span className="text-xs px-2 py-0.5 rounded bg-primary/10 text-primary font-semibold uppercase">
                          {entry.bookingStatus}
                        </span>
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
