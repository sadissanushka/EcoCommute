import React from 'react';
import { DashboardLayout } from '@/components/DashboardLayout';

export default function AdminLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return <DashboardLayout allowedRoles={['admin']}>{children}</DashboardLayout>;
}
