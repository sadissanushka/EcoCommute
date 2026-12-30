'use client';

import React, { useState, useEffect, useCallback } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  LayoutDashboard,
  Users,
  Bus,
  ReceiptText,
  Leaf,
  Landmark,
  Shield,
  Settings as SettingsIcon,
  Sun,
  Moon,
  LogOut,
  Lock,
  AlertCircle,
} from 'lucide-react';
import {
  authApi,
  clearSession,
  getStoredToken,
  getStoredUser,
  DashboardUser,
  AUTH_EXPIRED_EVENT,
  ApiError,
} from '@/lib/api';

interface DashboardLayoutProps {
  children: React.ReactNode;
  allowedRoles?: Array<'admin' | 'policymaker'>;
}

export const DashboardLayout: React.FC<DashboardLayoutProps> = ({
  children,
  allowedRoles = ['admin', 'policymaker'],
}) => {
  const pathname = usePathname();
  const [isDark, setIsDark] = useState(false);
  const [user, setUser] = useState<DashboardUser | null>(null);
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleLogout = useCallback(() => {
    clearSession();
    setUser(null);
    setAuthError(null);
  }, []);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem('ec-theme');
      if (
        saved === 'dark' ||
        (!saved && window.matchMedia('(prefers-color-scheme: dark)').matches)
      ) {
        setIsDark(true);
        document.documentElement.classList.add('dark');
      } else {
        setIsDark(false);
        document.documentElement.classList.remove('dark');
      }
    }
  }, []);

  useEffect(() => {
    const onExpired = () => {
      setUser(null);
      setAuthError('Your session expired. Please sign in again.');
    };
    window.addEventListener(AUTH_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(AUTH_EXPIRED_EVENT, onExpired);
  }, []);

  useEffect(() => {
    let active = true;
    const verify = async () => {
      const token = getStoredToken();
      if (!token) {
        if (active) {
          setUser(null);
          setCheckingAuth(false);
        }
        return;
      }

      const cached = getStoredUser();
      if (cached && active) {
        setUser(cached);
      }

      try {
        const freshUser = await authApi.me();
        if (active) {
          setUser(freshUser);
          setAuthError(null);
        }
      } catch (err) {
        if (active) {
          clearSession();
          setUser(null);
          if (err instanceof ApiError) {
            setAuthError(err.message);
          }
        }
      } finally {
        if (active) {
          setCheckingAuth(false);
        }
      }
    };

    verify();
    return () => {
      active = false;
    };
  }, []);

  const toggleDarkMode = () => {
    const nextDark = !isDark;
    setIsDark(nextDark);
    if (nextDark) {
      document.documentElement.classList.add('dark');
      localStorage.setItem('ec-theme', 'dark');
    } else {
      document.documentElement.classList.remove('dark');
      localStorage.setItem('ec-theme', 'light');
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setSubmitting(true);
    try {
      const res = await authApi.login(email.trim(), password);
      setUser(res.user);
      setPassword('');
    } catch (err) {
      setAuthError(
        err instanceof Error ? err.message : 'Unable to sign in. Verify credentials.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  if (checkingAuth) {
    return (
      <div className="min-h-screen bg-surface dark:bg-[#121413] text-on-surface dark:text-white flex items-center justify-center">
        <div className="text-sm font-medium text-on-surface-variant dark:text-[#a6b2a3]">
          Verifying authenticated session...
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="min-h-screen bg-surface dark:bg-[#121413] text-on-surface dark:text-white flex items-center justify-center px-4">
        <div className="w-full max-w-md bg-surface-container-lowest dark:bg-[#181b19] border border-[#e0dedd] dark:border-[#272c29] rounded-2xl p-8 space-y-6">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-primary flex items-center justify-center text-on-primary font-bold text-lg">
              EC
            </div>
            <div>
              <h1 className="text-xl font-bold tracking-tight">EcoCommute Portal</h1>
              <p className="text-xs text-on-surface-variant dark:text-[#a6b2a3]">
                Sign in with an authorized enterprise or urban planning account
              </p>
            </div>
          </div>

          {authError && (
            <div className="flex items-start gap-2.5 p-3 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{authError}</span>
            </div>
          )}

          <form onSubmit={handleLogin} className="space-y-4">
            <div>
              <label className="block text-xs font-semibold mb-1.5" htmlFor="login-email">
                Corporate / Government Email
              </label>
              <input
                id="login-email"
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="name@company.com"
                className="w-full px-3.5 py-2.5 bg-surface-container-low dark:bg-[#222724] border border-[#e4e2e1] dark:border-[#2c332e] rounded-xl text-sm outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold mb-1.5" htmlFor="login-password">
                Password
              </label>
              <input
                id="login-password"
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full px-3.5 py-2.5 bg-surface-container-low dark:bg-[#222724] border border-[#e4e2e1] dark:border-[#2c332e] rounded-xl text-sm outline-none"
              />
            </div>

            <button
              type="submit"
              disabled={submitting}
              className="w-full flex items-center justify-center gap-2 py-2.5 px-4 bg-primary hover:bg-primary-container disabled:opacity-60 text-on-primary text-sm font-semibold rounded-xl transition-colors"
            >
              <Lock className="w-4 h-4" />
              <span>{submitting ? 'Signing In...' : 'Sign In'}</span>
            </button>
          </form>

          <div className="text-center">
            <Link
              href="/"
              className="text-xs font-medium text-on-surface-variant dark:text-[#a6b2a3] hover:underline"
            >
              Back to portal selector
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const hasRole =
    user.role === 'admin' || user.role === 'policymaker'
      ? allowedRoles.includes(user.role)
      : false;

  if (!hasRole) {
    return (
      <div className="min-h-screen bg-surface dark:bg-[#121413] text-on-surface dark:text-white flex items-center justify-center px-4">
        <div className="w-full max-w-md bg-surface-container-lowest dark:bg-[#181b19] border border-[#e0dedd] dark:border-[#272c29] rounded-2xl p-8 space-y-5 text-center">
          <div className="w-12 h-12 rounded-xl bg-red-100 dark:bg-red-950/40 text-red-700 dark:text-red-300 flex items-center justify-center mx-auto">
            <Shield className="w-6 h-6" />
          </div>
          <h1 className="text-lg font-bold">Access Restricted</h1>
          <p className="text-xs text-on-surface-variant dark:text-[#a6b2a3]">
            Signed in as <strong>{user.email}</strong> (role: <code>{user.role}</code>). This portal requires role{' '}
            <code>{allowedRoles.join(' or ')}</code>.
          </p>
          <div className="flex items-center justify-center gap-3">
            <Link
              href="/"
              className="px-4 py-2 text-xs font-semibold border border-[#e0dedd] dark:border-[#2c332e] rounded-xl"
            >
              Portal Home
            </Link>
            <button
              onClick={handleLogout}
              className="px-4 py-2 text-xs font-semibold bg-red-600 text-white rounded-xl"
            >
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  const adminNavItems = [
    { label: 'Dashboard', href: '/admin', icon: LayoutDashboard },
    { label: 'Safety & Emergencies', href: '/admin/safety', icon: Shield },
    { label: 'Employee Directory', href: '/admin/directory', icon: Users },
    { label: 'Fleet Management', href: '/admin/fleet', icon: Bus },
    { label: 'Trips & Manifests', href: '/admin/trips-manifests', icon: ReceiptText },
    { label: 'Carbon & ESG Reports', href: '/admin/carbon-esg', icon: Leaf },
    { label: 'Privacy Flow Heatmap', href: '/gov', icon: Shield },
    { label: 'Urban Mobility Metrics', href: '/gov/analytics', icon: Landmark },
    { label: 'Settings', href: '/admin/settings', icon: SettingsIcon },
  ];

  const govNavItems = [
    { label: 'Privacy Flow Heatmap', href: '/gov', icon: Shield },
    { label: 'Urban Mobility Metrics', href: '/gov/analytics', icon: Landmark },
  ];

  const navItems = user.role === 'admin' ? adminNavItems : govNavItems;

  const initials = (user.fullName || user.email)
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0].toUpperCase())
    .join('');

  return (
    <div className="min-h-screen bg-surface dark:bg-[#121413] text-on-surface dark:text-[#f2f0f0] transition-colors duration-200">
      <aside className="lg:fixed left-0 top-0 lg:h-screen lg:w-72 overflow-y-auto bg-surface-container-low dark:bg-[#181b19] border-r border-[#e0dedd] dark:border-[#272c29] z-50 flex flex-col justify-between py-6 px-4">
        <div className="flex flex-col gap-3 lg:gap-6">
          <Link href="/" className="flex items-center gap-3 px-2">
            <div className="w-10 h-10 rounded-xl bg-primary flex items-center justify-center text-on-primary font-bold text-lg">
              EC
            </div>
            <div className="flex flex-col">
              <span className="text-xl font-bold tracking-tight text-on-surface dark:text-white leading-tight">
                EcoCommute
              </span>
              <span className="text-[11px] text-primary font-semibold tracking-wider uppercase">
                {user.role === 'admin' ? 'Corporate Admin' : 'Urban Planning (DP)'}
              </span>
            </div>
          </Link>

          <nav className="flex overflow-x-auto lg:flex-col gap-1 whitespace-nowrap">
            {navItems.map((item) => {
              const Icon = item.icon;
              const isActive = pathname === item.href;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className={`flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm font-medium transition-colors ${
                    isActive
                      ? 'bg-primary text-on-primary font-semibold'
                      : 'text-on-surface-variant dark:text-[#a6b2a3] hover:bg-surface-container-high dark:hover:bg-[#222724] hover:text-on-surface dark:hover:text-white'
                  }`}
                >
                  <Icon className="w-5 h-5 shrink-0" />
                  <span>{item.label}</span>
                </Link>
              );
            })}
          </nav>
        </div>

        <div className="max-lg:hidden bg-surface-container-lowest dark:bg-[#202522] border border-[#e4e2e1] dark:border-[#2a302c] p-4 rounded-2xl space-y-2">
          <div className="text-xs font-semibold text-on-surface dark:text-white truncate">
            {user.companyName || (user.companyId ? `Company #${user.companyId}` : 'Urban Transit Authority')}
          </div>
          <div className="text-[11px] text-on-surface-variant dark:text-[#a6b2a3] truncate">
            {user.email}
          </div>
          <button
            onClick={handleLogout}
            className="w-full mt-2 flex items-center justify-center gap-2 py-2 px-3 rounded-xl border border-[#e0dedd] dark:border-[#2c332e] text-xs font-semibold hover:bg-surface-container-low dark:hover:bg-[#252b27] transition-colors"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>Sign Out</span>
          </button>
        </div>
      </aside>

      <div className="lg:pl-72">
        <header className="lg:fixed top-0 lg:left-72 right-0 h-16 bg-surface dark:bg-[#121413] border-b border-[#e0dedd] dark:border-[#272c29] z-40 flex items-center justify-between px-8">
          <div className="text-xs font-semibold uppercase tracking-wider text-on-surface-variant dark:text-[#a6b2a3]">
            {pathname.startsWith('/gov')
              ? 'Differentially Private Mobility Analytics'
              : 'Enterprise Transit & ESG Portal'}
          </div>

          <div className="flex items-center gap-4">
            <button aria-label="Sign out" className="lg:hidden" onClick={handleLogout}><LogOut size={18}/></button>
            <button
              onClick={toggleDarkMode}
              className="p-2 text-on-surface-variant dark:text-[#a6b2a3] hover:text-on-surface dark:hover:text-white hover:bg-surface-container-low dark:hover:bg-[#1d211e] rounded-xl transition-colors border border-transparent hover:border-[#e4e2e1] dark:hover:border-[#2c332e]"
              title={isDark ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
            >
              {isDark ? <Sun className="w-5 h-5 text-amber-400" /> : <Moon className="w-5 h-5" />}
            </button>

            <div className="flex items-center gap-3 pl-3 border-l border-[#e0dedd] dark:border-[#272c29]">
              <div className="text-right hidden sm:block">
                <div className="text-sm font-semibold text-on-surface dark:text-white">
                  {user.fullName || user.email}
                </div>
                <div className="text-xs text-on-surface-variant dark:text-[#a6b2a3] uppercase">
                  {user.role}
                </div>
              </div>
              <div className="w-9 h-9 rounded-full bg-primary text-on-primary font-bold text-sm flex items-center justify-center">
                {initials || 'EC'}
              </div>
            </div>
          </div>
        </header>

        <main className="w-full pt-4 lg:pt-20 px-4 lg:px-8 pb-12 min-h-screen">{children}</main>
      </div>
    </div>
  );
};
