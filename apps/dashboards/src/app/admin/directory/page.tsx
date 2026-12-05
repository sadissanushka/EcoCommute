'use client';

import React, { useState, useEffect, useCallback } from 'react';
import { Users, Search, Download, ShieldCheck, Car, Ticket } from 'lucide-react';
import { analyticsApi, EmployeeRosterItem, downloadCsvFile } from '@/lib/api';

export default function EmployeeDirectoryPage() {
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedRole, setSelectedRole] = useState('ALL');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [companyName, setCompanyName] = useState<string | null>(null);
  const [employees, setEmployees] = useState<EmployeeRosterItem[]>([]);

  const loadRoster = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await analyticsApi.getEmployees();
      setCompanyName(res.companyName);
      setEmployees(res.employees);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load employee roster');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadRoster();
  }, [loadRoster]);

  const filtered = employees.filter((emp) => {
    const q = searchQuery.trim().toLowerCase();
    const matchSearch =
      !q ||
      emp.fullName.toLowerCase().includes(q) ||
      emp.email.toLowerCase().includes(q) ||
      String(emp.id).includes(q);
    const matchRole = selectedRole === 'ALL' || emp.role === selectedRole;
    return matchSearch && matchRole;
  });

  const verifiedCount = employees.filter((e) => e.corporateVerified).length;
  const driverCount = employees.filter((e) => e.role === 'driver').length;
  const totalBookings = employees.reduce((acc, e) => acc + e.activeBookingsCount, 0);

  const handleExport = () => {
    downloadCsvFile(
      `employee_roster_${new Date().toISOString().slice(0, 10)}.csv`,
      ['ID', 'Full Name', 'Email', 'Role', 'Corporate Verified', 'Active Bookings', 'Joined'],
      filtered.map((e) => [
        e.id,
        e.fullName,
        e.email,
        e.role,
        e.corporateVerified ? 'Verified' : 'Pending',
        e.activeBookingsCount,
        e.createdAt,
      ])
    );
  };

  return (
    <div className="space-y-8 max-w-7xl mx-auto">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pb-6 border-b border-[#e0dedd] dark:border-[#272c29]">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-on-surface dark:text-white">
            Employee Directory & Transit Roster
          </h1>
          <p className="text-sm text-on-surface-variant dark:text-[#a6b2a3] mt-1">
            {companyName
              ? `Registered commuters and drivers for ${companyName}.`
              : 'Registered corporate commuters and booking activity.'}
          </p>
        </div>

        <button
          onClick={handleExport}
          disabled={filtered.length === 0}
          className="flex items-center gap-2 px-4 py-2 bg-surface-container-low dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] disabled:opacity-50 text-on-surface dark:text-white text-xs font-semibold rounded-xl hover:bg-surface-container-high dark:hover:bg-[#252b27] transition"
        >
          <Download className="w-4 h-4" />
          <span>Export Roster CSV</span>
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
            <span>Total Users</span>
            <Users className="w-5 h-5 text-primary" />
          </div>
          <div className="mt-4 text-3xl font-bold text-on-surface dark:text-white">
            {loading ? '...' : employees.length}
          </div>
          <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3] mt-2">Organization accounts</div>
        </div>

        <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] p-6 rounded-2xl">
          <div className="flex justify-between items-start text-xs font-semibold uppercase text-on-surface-variant dark:text-[#a6b2a3]">
            <span>Domain Verified</span>
            <ShieldCheck className="w-5 h-5 text-primary" />
          </div>
          <div className="mt-4 text-3xl font-bold text-primary">
            {loading ? '...' : verifiedCount}
          </div>
          <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3] mt-2">Verified corporate identities</div>
        </div>

        <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] p-6 rounded-2xl">
          <div className="flex justify-between items-start text-xs font-semibold uppercase text-on-surface-variant dark:text-[#a6b2a3]">
            <span>Drivers</span>
            <Car className="w-5 h-5 text-secondary" />
          </div>
          <div className="mt-4 text-3xl font-bold text-secondary">
            {loading ? '...' : driverCount}
          </div>
          <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3] mt-2">Driver role accounts</div>
        </div>

        <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] p-6 rounded-2xl">
          <div className="flex justify-between items-start text-xs font-semibold uppercase text-on-surface-variant dark:text-[#a6b2a3]">
            <span>Active Bookings</span>
            <Ticket className="w-5 h-5 text-primary" />
          </div>
          <div className="mt-4 text-3xl font-bold text-on-surface dark:text-white">
            {loading ? '...' : totalBookings}
          </div>
          <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3] mt-2">Confirmed &amp; boarded seats</div>
        </div>
      </div>

      <div className="flex flex-col sm:flex-row items-center justify-between gap-4">
        <div className="flex items-center gap-3 w-full sm:w-80 bg-surface-container-low dark:bg-[#1d211e] px-3.5 py-2 rounded-xl border border-[#e4e2e1] dark:border-[#2c332e]">
          <Search className="w-4 h-4 text-on-surface-variant dark:text-[#a6b2a3]" />
          <input
            type="text"
            placeholder="Search by name, email or ID..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="bg-transparent w-full text-xs outline-none text-on-surface dark:text-white placeholder:text-on-surface-variant dark:placeholder:text-[#7f8b7c]"
          />
        </div>

        <div className="flex items-center gap-2 self-start sm:self-center">
          <span className="text-xs text-on-surface-variant dark:text-[#a6b2a3]">Role:</span>
          <select
            value={selectedRole}
            onChange={(e) => setSelectedRole(e.target.value)}
            className="px-3 py-1.5 bg-surface-container-low dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] rounded-xl text-xs font-semibold outline-none text-on-surface dark:text-white"
          >
            <option value="ALL">All Roles</option>
            <option value="employee">Employee</option>
            <option value="driver">Driver</option>
            <option value="admin">Admin</option>
            <option value="policymaker">Policymaker</option>
          </select>
        </div>
      </div>

      <div className="bg-surface-container-lowest dark:bg-[#1d211e] border border-[#e4e2e1] dark:border-[#2c332e] rounded-2xl p-6">
        {loading ? (
          <div className="py-10 text-center text-sm text-on-surface-variant dark:text-[#a6b2a3]">
            Loading employee roster...
          </div>
        ) : filtered.length === 0 ? (
          <div className="py-10 text-center text-sm text-on-surface-variant dark:text-[#a6b2a3]">
            No matching corporate accounts found.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-[#e0dedd] dark:border-[#272c29] text-xs uppercase font-semibold text-on-surface-variant dark:text-[#a6b2a3]">
                  <th className="py-3 px-4">Employee</th>
                  <th className="py-3 px-4">Role</th>
                  <th className="py-3 px-4">Phone</th>
                  <th className="py-3 px-4">Bookings</th>
                  <th className="py-3 px-4">Verification</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#e0dedd] dark:divide-[#272c29]">
                {filtered.map((emp) => (
                  <tr key={emp.id} className="hover:bg-surface-container-low dark:hover:bg-[#252b27]">
                    <td className="py-3.5 px-4">
                      <div className="font-semibold text-on-surface dark:text-white">{emp.fullName}</div>
                      <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3]">
                        #{emp.id} &bull; {emp.email}
                      </div>
                    </td>
                    <td className="py-3.5 px-4 uppercase text-xs font-semibold">{emp.role}</td>
                    <td className="py-3.5 px-4 text-xs text-on-surface-variant dark:text-[#a6b2a3]">
                      {emp.phone || 'Not provided'}
                    </td>
                    <td className="py-3.5 px-4 font-mono font-semibold">{emp.activeBookingsCount}</td>
                    <td className="py-3.5 px-4">
                      <span
                        className={`text-xs px-2.5 py-1 rounded-md font-semibold border ${
                          emp.corporateVerified
                            ? 'bg-primary/10 text-primary border-primary/20'
                            : 'bg-surface-container text-on-surface-variant border-[#e0dedd] dark:bg-[#252b27] dark:border-[#2c332e]'
                        }`}
                      >
                        {emp.corporateVerified ? 'Verified' : 'Unverified'}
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
