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
  CheckCircle2,
  Download,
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
  const providerConnections = useModelStore((s) => s.providerConnections);

  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [updateAvailableVersion, setUpdateAvailableVersion] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const notificationsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const agUpdate = (window as any)?.agApi?.update;
    if (agUpdate?.getState) {
      void agUpdate
        .getState()
        .then((snap: any) => {
          if (snap?.status === 'available' || snap?.status === 'ready') {
            setUpdateAvailableVersion(snap.availableRelease?.version || 'Update ready');
          }
        })
        .catch(() => {});
    }
  }, []);

  useEffect(() => {
    if (!accountMenuOpen && !notificationsOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setAccountMenuOpen(false);
      }
      if (notificationsRef.current && !notificationsRef.current.contains(e.target as Node)) {
        setNotificationsOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setAccountMenuOpen(false);
        setNotificationsOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [accountMenuOpen, notificationsOpen]);

  const notifications = React.useMemo(() => {
    const items: Array<{
      id: string;
      title: string;
      detail: string;
      tone: 'info' | 'warning' | 'success';
      actionLabel?: string;
      onAction?: () => void;
    }> = [];

    if (updateAvailableVersion) {
      items.push({
        id: 'app-update',
        title: `Update available (${updateAvailableVersion})`,
        detail: 'A newer version of Gravitron IDE is ready in Application Settings.',
        tone: 'info',
        actionLabel: 'Open Settings',
        onAction: () => {
          setNotificationsOpen(false);
          router.push('/dashboard/settings');
        },
      });
    }

    for (const conn of providerConnections) {
      if (
        conn.status === 'auth_expired' ||
        conn.status === 'invalid_credentials' ||
        conn.status === 'usage_limit_reached'
      ) {
        items.push({
          id: `provider-${conn.providerType}`,
          title: `${conn.displayName}: ${conn.status.replace(/_/g, ' ')}`,
          detail: conn.error || conn.recoveryHint || 'Check AI Provider Connections.',
          tone: 'warning',
          actionLabel: 'Manage Providers',
          onAction: () => {
            setNotificationsOpen(false);
            setSecondarySidebarOpen(true);
            setActiveSecondaryActivity('ai-chat');
          },
        });
      }
    }

    if (providerConnections.length > 0 && providerConnections.every((c) => c.status !== 'connected')) {
      items.push({
        id: 'no-ai-provider',
        title: 'Connect an AI Account or Local Model',
        detail: 'Connect a Google Account (OAuth), OpenAI/Anthropic provider, or Local Offline Model to run agent tasks.',
        tone: 'info',
        actionLabel: 'Connect Provider',
        onAction: () => {
          setNotificationsOpen(false);
          setSecondarySidebarOpen(true);
          setActiveSecondaryActivity('ai-chat');
        },
      });
    }

    return items;
  }, [providerConnections, router, setActiveSecondaryActivity, setSecondarySidebarOpen, updateAvailableVersion]);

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
    <div className="h-12 border-b border-ide-border bg-ide-panel flex items-center justify-between px-4 select-none shrink-0 relative z-40">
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
              ? 'bg-ide-accent/12 text-ide-accent border border-ide-accent/30'
              : 'text-muted-foreground hover:text-foreground hover:bg-muted/50'
          )}
          onClick={toggleAgentWorkspace}
        >
          <Bot className="w-4 h-4" />
          <span className="text-xs font-semibold hidden lg:inline">AI Agent</span>
        </button>

        <div className="h-4 w-px bg-border/60 mx-1" />

        <div className="relative" ref={notificationsRef}>
          <button
            type="button"
            title="Notifications"
            aria-label="Notifications"
            aria-expanded={notificationsOpen}
            onClick={() => setNotificationsOpen((o) => !o)}
            className="relative text-muted-foreground hover:text-foreground transition-colors p-1.5 rounded hover:bg-muted/50"
          >
            <Bell className="w-4 h-4" />
            {notifications.length > 0 && (
              <span className="absolute top-1 right-1 w-2 h-2 rounded-full bg-amber-400" />
            )}
          </button>

          {notificationsOpen && (
            <div
              role="menu"
              data-testid="topbar-notifications-menu"
              className="absolute right-0 mt-1.5 w-80 rounded-xl border border-border bg-card shadow-2xl p-2 z-50 text-xs space-y-1.5"
            >
              <div className="px-2 py-1 border-b border-border/70 flex items-center justify-between">
                <span className="font-semibold text-foreground">Notifications</span>
                <span className="text-[10px] text-muted-foreground">
                  {notifications.length > 0 ? `${notifications.length} active` : 'All clear'}
                </span>
              </div>

              {notifications.length === 0 ? (
                <div className="px-2 py-4 text-center text-muted-foreground flex flex-col items-center gap-1.5">
                  <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                  <span>All systems nominal. Connected AI accounts and runtime are ready.</span>
                </div>
              ) : (
                <div className="space-y-1 max-h-72 overflow-y-auto">
                  {notifications.map((n) => (
                    <div
                      key={n.id}
                      className="p-2 rounded-lg bg-background/80 border border-border/60 space-y-1"
                    >
                      <div className="flex items-start gap-1.5">
                        {n.tone === 'warning' ? (
                          <AlertCircle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                        ) : (
                          <Download className="w-3.5 h-3.5 text-primary shrink-0 mt-0.5" />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="font-medium text-foreground">{n.title}</div>
                          <div className="text-[11px] text-muted-foreground line-clamp-2">
                            {n.detail}
                          </div>
                        </div>
                      </div>
                      {n.actionLabel && n.onAction && (
                        <button
                          type="button"
                          onClick={n.onAction}
                          className="text-[11px] font-medium text-primary hover:underline pl-5"
                        >
                          {n.actionLabel}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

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
                  ? 'bg-ide-accent/15 text-ide-accent border border-ide-accent/30'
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
                        ? 'bg-ide-accent/15 text-ide-accent border border-ide-accent/30'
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

                {/* Gravitron Account Identity Status (distinct from external AI providers) */}
                <div className="mt-2.5 flex items-center justify-between gap-2 px-2 py-1.5 rounded-md bg-background/80 border border-border/60">
                  <span className="text-[11px] text-muted-foreground">Gravitron Account</span>
                  {isAuthenticated ? (
                    <span className="inline-flex items-center gap-1 font-mono font-semibold text-[11px] text-emerald-400">
                      <ShieldCheck className="w-3.5 h-3.5" />
                      Signed In
                    </span>
                  ) : (
                    <span className="text-[11px] text-muted-foreground">Sign in required</span>
                  )}
                </div>
              </div>

              {/* Menu Actions */}
              <div className="flex flex-col gap-0.5">
                <button
                  type="button"
                  role="menuitem"
                  onClick={handleOpenProviders}
                  className="flex items-center gap-2.5 px-2.5 py-2 rounded-md text-foreground hover:bg-muted transition-colors text-left"
                >
                  <KeyRound className="w-3.5 h-3.5 text-muted-foreground" />
                  <span>AI Provider Connections</span>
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
                    className="flex items-center gap-2.5 px-2.5 py-2 rounded-md text-ide-accent hover:bg-ide-accent/10 transition-colors text-left"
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
