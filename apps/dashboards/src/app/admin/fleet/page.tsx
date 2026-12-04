'use client';

import React, { useState, useEffect, useCallback } from 'react';
import { Bus, Users, MapPin, PlusCircle, Download, X } from 'lucide-react';
import {
  adminFleetApi,
  VehicleItem,
  DriverItem,
  RouteItem,
  downloadCsvFile,
  getStoredUser,
} from '@/lib/api';

export default function FleetManagementPage() {
  const [filterStatus, setFilterStatus] = useState<'ALL' | 'ACTIVE'>('ALL');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [vehicles, setVehicles] = useState<VehicleItem[]>([]);
  const [drivers, setDrivers] = useState<DriverItem[]>([]);
  const [routes, setRoutes] = useState<RouteItem[]>([]);

  const [showAddForm, setShowAddForm] = useState(false);
  const [plateNo, setPlateNo] = useState('');
  const [vehicleType, setVehicleType] = useState('shuttle');
  const [capacity, setCapacity] = useState('30');
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const loadFleet = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [vList, dList, rList] = await Promise.all([
        adminFleetApi.getVehicles(),
        adminFleetApi.getDrivers(),
        adminFleetApi.getRoutes(),
      ]);
      setVehicles(vList);
      setDrivers(dList);
      setRoutes(rList);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load fleet data');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadFleet();
  }, [loadFleet]);

  const filteredVehicles = vehicles.filter((v) =>
    filterStatus === 'ACTIVE' ? v.active : true
  );

  const activeVehicleCount = vehicles.filter((v) => v.active).length;
  const totalSeats = vehicles
    .filter((v) => v.active)
    .reduce((sum, v) => sum + Number(v.capacity || 0), 0);

  const handleAddVehicle = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const parsedCap = parseInt(capacity, 10);
    if (!plateNo.trim() || !Number.isInteger(parsedCap) || parsedCap <= 0) {
      setFormError('Valid plate number and positive seat capacity are required.');
      return;
    }

    setCreating(true);
    try {
      const user = getStoredUser();
      await adminFleetApi.createVehicle({
        plateNo: plateNo.trim().toUpperCase(),
        type: vehicleType.trim(),
        capacity: parsedCap,
        companyId: user?.companyId ?? undefined,
      });
      setPlateNo('');
      setCapacity('30');
      setShowAddForm(false);
      await loadFleet();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to create vehicle');
    } finally {
      setCreating(false);
    }
  };

  const handleExportCsv = () => {
    downloadCsvFile(
      `fleet_vehicles_${new Date().toISOString().slice(0, 10)}.csv`,
      ['ID', 'Plate No', 'Type', 'Capacity', 'Active', 'Created At'],
      filteredVehicles.map((v) => [
        v.id,
        v.plate_no,
        v.type,
        v.capacity,
        v.active ? 'Active' : 'Inactive',
        v.created_at,
      ])
    );
  };

  return (
    <div className="space-y-8 max-w-7xl mx-auto">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pb-6 border-b border-[#e0dedd] dark:border-[#272c29]">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-on-surface dark:text-white">
            Shuttle Fleet & Drivers
          </h1>
          <p className="text-sm text-on-surface-variant dark:text-[#a6b2a3] mt-1">
            Registered shuttle vehicles, seating capacities, drivers, and active routes.
          </p>
        </div>

        <div className="flex items-center gap-3">
          <button
            onClick={handleExportCsv}
            disabled={filteredVehicles.length === 0}
            className="flex items-center gap-2 px-4 py-2 bg-surface-container-low dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] disabled:opacity-50 text-on-surface dark:text-white text-xs font-semibold rounded-xl"
          >
            <Download className="w-4 h-4" />
            <span>Export Fleet CSV</span>
          </button>
          <button
            onClick={() => setShowAddForm((prev) => !prev)}
            className="flex items-center gap-2 px-4 py-2 bg-primary hover:bg-primary-container text-on-primary text-xs font-semibold rounded-xl transition"
          >
            {showAddForm ? <X className="w-4 h-4" /> : <PlusCircle className="w-4 h-4" />}
            <span>{showAddForm ? 'Close Form' : 'Add Vehicle'}</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="p-4 rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {showAddForm && (
        <form
          onSubmit={handleAddVehicle}
          className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] rounded-2xl p-6 space-y-4"
        >
          <h2 className="text-sm font-bold text-on-surface dark:text-white">Register New Vehicle</h2>
          {formError && <div className="text-xs text-red-600 dark:text-red-400">{formError}</div>}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs font-semibold mb-1">Plate Number</label>
              <input
                type="text"
                required
                value={plateNo}
                onChange={(e) => setPlateNo(e.target.value)}
                placeholder="e.g. NC-8821"
                className="w-full px-3 py-2 bg-surface-container-low dark:bg-[#252b27] border border-[#e4e2e1] dark:border-[#2c332e] rounded-xl text-sm outline-none"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1">Vehicle Type</label>
              <input
                type="text"
                required
                value={vehicleType}
                onChange={(e) => setVehicleType(e.target.value)}
                className="w-full px-3 py-2 bg-surface-container-low dark:bg-[#252b27] border border-[#e4e2e1] dark:border-[#2c332e] rounded-xl text-sm outline-none"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1">Seat Capacity</label>
              <input
                type="number"
                min={1}
                required
                value={capacity}
                onChange={(e) => setCapacity(e.target.value)}
                className="w-full px-3 py-2 bg-surface-container-low dark:bg-[#252b27] border border-[#e4e2e1] dark:border-[#2c332e] rounded-xl text-sm outline-none"
              />
            </div>
          </div>
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={creating}
              className="px-4 py-2 bg-primary hover:bg-primary-container disabled:opacity-60 text-on-primary text-xs font-semibold rounded-xl"
            >
              {creating ? 'Saving...' : 'Create Vehicle'}
            </button>
          </div>
        </form>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
        <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] p-6 rounded-2xl">
          <div className="flex justify-between items-start text-xs font-semibold uppercase text-on-surface-variant dark:text-[#a6b2a3]">
            <span>Active Shuttles</span>
            <Bus className="w-5 h-5 text-primary" />
          </div>
          <div className="mt-4 text-3xl font-bold text-on-surface dark:text-white">
            {loading ? '...' : `${activeVehicleCount} / ${vehicles.length}`}
          </div>
          <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3] mt-2">
            Operational fleet units
          </div>
        </div>

        <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] p-6 rounded-2xl">
          <div className="flex justify-between items-start text-xs font-semibold uppercase text-on-surface-variant dark:text-[#a6b2a3]">
            <span>Total Seat Capacity</span>
            <Bus className="w-5 h-5 text-secondary" />
          </div>
          <div className="mt-4 text-3xl font-bold text-secondary">
            {loading ? '...' : totalSeats}
          </div>
          <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3] mt-2">
            Across active vehicles
          </div>
        </div>

        <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] p-6 rounded-2xl">
          <div className="flex justify-between items-start text-xs font-semibold uppercase text-on-surface-variant dark:text-[#a6b2a3]">
            <span>Active Drivers</span>
            <Users className="w-5 h-5 text-primary" />
          </div>
          <div className="mt-4 text-3xl font-bold text-on-surface dark:text-white">
            {loading ? '...' : drivers.length}
          </div>
          <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3] mt-2">
            Cleared for dispatch
          </div>
        </div>

        <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] p-6 rounded-2xl">
          <div className="flex justify-between items-start text-xs font-semibold uppercase text-on-surface-variant dark:text-[#a6b2a3]">
            <span>Active Routes</span>
            <MapPin className="w-5 h-5 text-primary" />
          </div>
          <div className="mt-4 text-3xl font-bold text-on-surface dark:text-white">
            {loading ? '...' : routes.length}
          </div>
          <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3] mt-2">
            Configured shuttle corridors
          </div>
        </div>
      </div>

      <div className="flex items-center gap-2">
        <button
          onClick={() => setFilterStatus('ALL')}
          className={`px-3 py-1.5 rounded-xl text-xs font-semibold ${
            filterStatus === 'ALL'
              ? 'bg-primary text-on-primary'
              : 'bg-surface-container-low dark:bg-[#1d211e] text-on-surface-variant dark:text-[#a6b2a3]'
          }`}
        >
          All Vehicles ({vehicles.length})
        </button>
        <button
          onClick={() => setFilterStatus('ACTIVE')}
          className={`px-3 py-1.5 rounded-xl text-xs font-semibold ${
            filterStatus === 'ACTIVE'
              ? 'bg-primary text-on-primary'
              : 'bg-surface-container-low dark:bg-[#1d211e] text-on-surface-variant dark:text-[#a6b2a3]'
          }`}
        >
          Active Only ({activeVehicleCount})
        </button>
      </div>

      <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] rounded-2xl p-6">
        {loading ? (
          <div className="py-10 text-center text-sm text-on-surface-variant dark:text-[#a6b2a3]">
            Loading fleet vehicles...
          </div>
        ) : filteredVehicles.length === 0 ? (
          <div className="py-10 text-center text-sm text-on-surface-variant dark:text-[#a6b2a3]">
            No vehicles registered yet. Use Add Vehicle to register the first shuttle.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-[#e0dedd] dark:border-[#272c29] text-xs uppercase font-semibold text-on-surface-variant dark:text-[#a6b2a3]">
                  <th className="py-3 px-4">ID</th>
                  <th className="py-3 px-4">Plate Number</th>
                  <th className="py-3 px-4">Type</th>
                  <th className="py-3 px-4">Capacity</th>
                  <th className="py-3 px-4">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#e0dedd] dark:divide-[#272c29]">
                {filteredVehicles.map((v) => (
                  <tr key={v.id} className="hover:bg-surface-container-low dark:hover:bg-[#252b27]">
                    <td className="py-3.5 px-4 font-mono text-xs">#{v.id}</td>
                    <td className="py-3.5 px-4 font-mono font-bold text-primary">{v.plate_no}</td>
                    <td className="py-3.5 px-4 text-on-surface dark:text-white">{v.type}</td>
                    <td className="py-3.5 px-4 font-medium">{v.capacity} seats</td>
                    <td className="py-3.5 px-4">
                      <span
                        className={`text-xs px-2.5 py-1 rounded-md font-semibold border ${
                          v.active
                            ? 'bg-primary/10 text-primary border-primary/20'
                            : 'bg-surface-container text-on-surface-variant border-[#e0dedd] dark:bg-[#252b27]'
                        }`}
                      >
                        {v.active ? 'Active' : 'Inactive'}
                      </span>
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
