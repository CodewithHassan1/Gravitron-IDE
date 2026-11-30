'use client';
import React, { useEffect, useRef, useState } from 'react';
import {
  Bell,
  PanelLeft,
  PanelBottom,
  PanelRight,
  Settings,
  Bot,
  ChevronDown,
  LogOut,
  LogIn,
  KeyRound,
  CreditCard,
  User as UserIcon,
  ShieldCheck,
  AlertCircle,
} from 'lucide-react';
import { useLayoutStore } from '../../stores/ide/layoutStore';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { WorkbenchMenu } from './menu/WorkbenchMenu';
import { cn } from '@/lib/utils';
import { useAuthStore } from '../../stores/auth';
import { useModelStore } from '../../stores/useModelStore';

function getInitials(name?: string | null, email?: string | null): string {
  const source = (name || email || '').trim();
  if (!source) return '?';
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}

export function TopNav() {
  const router = useRouter();
  const toggleSidebar = useLayoutStore((state) => state.toggleSidebar);
  const toggleBottomPanel = useLayoutStore((state) => state.toggleBottomPanel);
  const toggleSecondarySidebar = useLayoutStore((state) => state.toggleSecondarySidebar);
  const isSecondarySidebarOpen = useLayoutStore((state) => state.isSecondarySidebarOpen);
  const activeSecondaryActivity = useLayoutStore((state) => state.activeSecondaryActivity);
  const toggleAgentWorkspace = useLayoutStore((state) => state.toggleAgentWorkspace);
  const setSecondarySidebarOpen = useLayoutStore((state) => state.setSecondarySidebarOpen);
  const setActiveSecondaryActivity = useLayoutStore((state) => state.setActiveSecondaryActivity);

  const authStatus = useAuthStore((s) => s.status);
  const user = useAuthStore((s) => s.user);
  const logout = useAuthStore((s) => s.logout);

  const entitlements = useModelStore((s) => s.entitlements);
  const entitlementsLoading = useModelStore((s) => s.entitlementsLoading);
  const entitlementsError = useModelStore((s) => s.entitlementsError);

  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!accountMenuOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setAccountMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setAccountMenuOpen(false);
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [accountMenuOpen]);

  const isAuthenticated = authStatus === 'AUTHENTICATED' && Boolean(user);
  const accountName = isAuthenticated
    ? user?.displayName || user?.name || user?.email?.split('@')[0] || 'Signed-in User'
    : authStatus === 'AUTHENTICATING'
      ? 'Signing in...'
      : authStatus === 'SESSION_EXPIRED'
        ? 'Session expired'
        : 'Not signed in';
  const accountEmail = isAuthenticated ? user?.email || '' : '';
  const initials = isAuthenticated ? getInitials(user?.displayName || user?.name, user?.email) : '';

  const isAgentActive = isSecondarySidebarOpen && activeSecondaryActivity === 'ai-chat';
  const toggleClass =
    'text-muted-foreground hover:text-foreground transition-colors p-1.5 rounded hover:bg-muted/50';

  const handleOpenProviders = () => {
    setAccountMenuOpen(false);
    setSecondarySidebarOpen(true);
    setActiveSecondaryActivity('ai-chat');
  };

  const handleSignOut = () => {
    setAccountMenuOpen(false);
    logout();
    router.push('/login');
  };

  const handleSignIn = () => {
    setAccountMenuOpen(false);
    router.push('/login');
  };

  return (
    <div className="h-12 border-b border-border bg-card flex items-center justify-between px-4 select-none shrink-0 relative z-40">
      <div className="flex items-center space-x-4 flex-1 min-w-0">
        <div className="flex items-center space-x-2 ml-1 shrink-0">
          <img
            src="/brand/gravitron-mark.png"
            alt="Gravitron"
            className="w-6 h-6 object-contain"
          />
          <span className="font-semibold text-foreground tracking-tight">Gravitron</span>
        </div>
        <WorkbenchMenu />
      </div>

      <div className="hidden md:flex flex-1 justify-center max-w-xl" />

      <div className="flex items-center space-x-1.5 flex-1 justify-end">
        {/* Primary Sidebar Toggle */}
        <button
          type="button"
          title="Toggle Primary Side Bar"
          aria-label="Toggle Primary Side Bar"
          className={toggleClass}
          onClick={toggleSidebar}
        >
          <PanelLeft className="w-4 h-4" />
        </button>

        {/* Bottom Panel Toggle */}
        <button
          type="button"
          title="Toggle Panel"
          aria-label="Toggle Panel"
          className={toggleClass}
          onClick={toggleBottomPanel}
        >
          <PanelBottom className="w-4 h-4" />
        </button>

        {/* Secondary Sidebar Toggle */}
        <button
          type="button"
          title="Toggle Secondary Side Bar"
          aria-label="Toggle Secondary Side Bar"
          className={toggleClass}
          onClick={toggleSecondarySidebar}
        >
          <PanelRight className="w-4 h-4" />
        </button>

        {/* Dedicated AI Agent Workspace Quick Toggle */}
        <button
          type="button"
          title="AI Agent Workspace"
          aria-label="AI Agent Workspace"
          className={cn(
            'p-1.5 rounded transition-all flex items-center space-x-1.5',
            isAgentActive
              ? 'bg-primary/15 text-primary border border-primary/30'
              : 'text-muted-foreground hover:text-foreground hover:bg-muted/50'
          )}
          onClick={toggleAgentWorkspace}
        >
          <Bot className="w-4 h-4" />
          <span className="text-xs font-semibold hidden lg:inline">AI Agent</span>
        </button>

        <div className="h-4 w-px bg-border/60 mx-1" />

        <button
          type="button"
          title="Notifications"
          className="text-muted-foreground hover:text-foreground transition-colors p-1.5 rounded hover:bg-muted/50"
        >
          <Bell className="w-4 h-4" />
        </button>

        <Link
          href="/dashboard/settings"
          title="Settings"
          className="text-muted-foreground hover:text-foreground transition-colors p-1.5 rounded hover:bg-muted/50"
        >
          <Settings className="w-4 h-4" />
        </Link>

        {/* Account Identity Indicator & Dropdown Menu */}
        <div className="relative ml-1" ref={menuRef}>
          <button
            type="button"
            data-testid="topbar-account-button"
            onClick={() => setAccountMenuOpen((o) => !o)}
            aria-expanded={accountMenuOpen}
            aria-haspopup="menu"
            className={cn(
              'flex items-center gap-2 pl-1.5 pr-2 py-1 rounded-lg border transition-colors max-w-[230px]',
              accountMenuOpen
                ? 'bg-muted border-border text-foreground'
                : 'bg-background/60 border-border/70 hover:bg-muted/60 text-foreground'
            )}
          >
            <span
              className={cn(
                'w-6 h-6 rounded-full flex items-center justify-center text-[11px] font-semibold shrink-0',
                isAuthenticated
                  ? 'bg-[#0055ff]/20 text-[#00f0ff] border border-[#00f0ff]/30'
                  : 'bg-muted text-muted-foreground border border-border'
              )}
            >
              {isAuthenticated ? initials : <UserIcon className="w-3.5 h-3.5" />}
            </span>
            <span className="hidden sm:flex flex-col items-start min-w-0 leading-tight">
              <span className="text-xs font-medium truncate max-w-[125px]">{accountName}</span>
              {accountEmail ? (
                <span className="text-[10px] text-muted-foreground truncate max-w-[125px]">
                  {accountEmail}
                </span>
              ) : (
                <span className="text-[10px] text-muted-foreground">
                  {authStatus === 'SESSION_EXPIRED' ? 'Sign in again' : 'Guest session'}
                </span>
              )}
            </span>
            {isAuthenticated && (
              <span className="hidden xl:inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold bg-zinc-900 text-[#00f0ff] border border-zinc-800 shrink-0">
                {entitlementsLoading
                  ? '...'
                  : entitlements?.plan || (entitlementsError ? 'ERR' : 'SYNC')}
              </span>
            )}
            <ChevronDown className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
          </button>

          {accountMenuOpen && (
            <div
              role="menu"
              data-testid="topbar-account-menu"
              className="absolute right-0 mt-1.5 w-72 rounded-xl border border-border bg-card shadow-2xl p-2 z-50 text-xs"
            >
              {/* Identity Header */}
              <div className="px-2.5 py-2 border-b border-border/70 mb-1.5">
                <div className="flex items-center gap-2.5">
                  <span
                    className={cn(
                      'w-8 h-8 rounded-full flex items-center justify-center text-xs font-semibold shrink-0',
                      isAuthenticated
                        ? 'bg-[#0055ff]/20 text-[#00f0ff] border border-[#00f0ff]/30'
                        : 'bg-muted text-muted-foreground border border-border'
                    )}
                  >
                    {isAuthenticated ? initials : <UserIcon className="w-4 h-4" />}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="font-semibold text-foreground truncate">{accountName}</div>
                    {accountEmail ? (
                      <div className="text-[11px] text-muted-foreground truncate">
                        {accountEmail}
                      </div>
                    ) : (
                      <div className="text-[11px] text-muted-foreground">
                        No active Gravitron account
                      </div>
                    )}
                  </div>
                </div>

                {/* Session & Subscription Distinction */}
                <div className="mt-2.5 flex items-center justify-between gap-2 px-2 py-1.5 rounded-md bg-background/80 border border-border/60">
                  <span className="text-[11px] text-muted-foreground">Gravitron Plan</span>
                  {!isAuthenticated ? (
                    <span className="text-[11px] text-muted-foreground">Sign in required</span>
                  ) : entitlementsLoading ? (
                    <span className="text-[11px] text-zinc-400">Verifying...</span>
                  ) : entitlements ? (
                    <span className="inline-flex items-center gap-1 font-mono font-semibold text-[11px] text-[#00f0ff]">
                      <ShieldCheck className="w-3.5 h-3.5" />
                      {entitlements.plan} · {entitlements.subscriptionStatus}
                    </span>
                  ) : (
                    <span
                      className="inline-flex items-center gap-1 text-[11px] text-amber-400"
                      title={entitlementsError || 'Plan unavailable'}
                    >
                      <AlertCircle className="w-3.5 h-3.5" />
                      Unverified
                    </span>
                  )}
                </div>
              </div>

              {/* Menu Actions */}
              <div className="flex flex-col gap-0.5">
                <Link
                  href="/dashboard/settings"
                  role="menuitem"
                  onClick={() => setAccountMenuOpen(false)}
                  className="flex items-center gap-2.5 px-2.5 py-2 rounded-md text-foreground hover:bg-muted transition-colors"
                >
                  <CreditCard className="w-3.5 h-3.5 text-muted-foreground" />
                  <span>Manage Subscription &amp; Account</span>
                </Link>

                <button
                  type="button"
                  role="menuitem"
                  onClick={handleOpenProviders}
                  className="flex items-center gap-2.5 px-2.5 py-2 rounded-md text-foreground hover:bg-muted transition-colors text-left"
                >
                  <KeyRound className="w-3.5 h-3.5 text-muted-foreground" />
                  <span>AI Providers &amp; BYOK Credentials</span>
                </button>

                <Link
                  href="/dashboard/settings"
                  role="menuitem"
                  onClick={() => setAccountMenuOpen(false)}
                  className="flex items-center gap-2.5 px-2.5 py-2 rounded-md text-foreground hover:bg-muted transition-colors"
                >
                  <Settings className="w-3.5 h-3.5 text-muted-foreground" />
                  <span>Application Settings</span>
                </Link>

                <div className="my-1 border-t border-border/70" />

                {isAuthenticated ? (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={handleSignOut}
                    className="flex items-center gap-2.5 px-2.5 py-2 rounded-md text-red-400 hover:bg-red-500/10 transition-colors text-left"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    <span>Switch Account / Sign Out</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={handleSignIn}
                    className="flex items-center gap-2.5 px-2.5 py-2 rounded-md text-[#00f0ff] hover:bg-[#00f0ff]/10 transition-colors text-left"
                  >
                    <LogIn className="w-3.5 h-3.5" />
                    <span>Sign In to Gravitron</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
