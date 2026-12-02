'use client';

import { useEffect, useState } from 'react';
import { bootstrapCore, bootstrapWorkbench } from '../runtime/IDEBootstrap';
import { ShortcutManager } from '../services/keyboard/ShortcutManager';
import { useAuthStore } from '../stores/auth';
import { getAuthClient, getGatewayUrl } from '../utils/gateway';
import { UpdateNotificationModal } from '../components/ide/UpdateNotificationModal';

console.log('[BOOT TRACE] AppBootstrapProvider module loaded');

function isJwtExpired(token: string, skewMs = 15_000): boolean {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return true;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(base64));
    if (typeof payload.exp !== 'number') return false;
    return payload.exp * 1000 <= Date.now() + skewMs;
  } catch {
    return true;
  }
}

export function AppBootstrapProvider({ children }: { children: React.ReactNode }) {
  const [isReady, setIsReady] = useState(false);

  useEffect(() => {
    async function init() {
      try {
        await bootstrapCore();
        await bootstrapWorkbench();
        ShortcutManager.attach(document);

        // Unified startup session restoration & validation
        const authState = useAuthStore.getState();
        if (authState.status === 'AUTHENTICATED' && authState.accessToken) {
          if (isJwtExpired(authState.accessToken)) {
            if (authState.refreshToken) {
              try {
                const refreshed = await getAuthClient().refresh({
                  refreshToken: authState.refreshToken,
                });
                if (refreshed?.accessToken) {
                  authState.updateTokens(refreshed.accessToken, refreshed.refreshToken);
                } else {
                  authState.setStatus('SESSION_EXPIRED');
                }
              } catch {
                authState.setStatus('SESSION_EXPIRED');
              }
            } else {
              authState.setStatus('SESSION_EXPIRED');
            }
          }
        }

        setIsReady(true);
      } catch (e) {
        console.error('Failed to bootstrap application', e);
      }
    }
    void init();

    // Listen for incoming gravitron:// deep-links from browser authentication redirects
    let unsubscribeDeepLink: (() => void) | undefined;
    if (typeof window !== 'undefined' && (window as any).agApi?.auth?.onDeepLink) {
      const sub = (window as any).agApi.auth.onDeepLink(async (deepLinkUrl: string) => {
        try {
          const parsed = new URL(deepLinkUrl);
          if (parsed.protocol !== 'gravitron:') return;

          const routeKey = `${parsed.hostname}${parsed.pathname}`.replace(/\/+$/, '');
          const ticket = parsed.searchParams.get('ticket');

          if (ticket && (routeKey === 'auth/callback' || parsed.hostname === 'auth')) {
            const exchangeFn = (window as any).agApi?.auth?.exchangeHandoffTicket;
            if (exchangeFn) {
              const res = await exchangeFn(ticket, getGatewayUrl() || undefined);
              if (res?.success && res?.accessToken && res?.user) {
                useAuthStore
                  .getState()
                  .login(res.accessToken, res.user, 'AUTHENTICATED', res.refreshToken);
                window.location.href =
                  window.location.protocol === 'app:' ? '/dashboard.html' : '/dashboard';
                return;
              }
            }
            window.location.href =
              window.location.protocol === 'app:' ? '/login.html' : '/login';
            return;
          }

          if (routeKey === 'auth/forgot-password') {
            window.location.href =
              window.location.protocol === 'app:'
                ? '/forgot-password.html'
                : '/forgot-password';
            return;
          }

          if (routeKey === 'auth/signin') {
            window.location.href =
              window.location.protocol === 'app:' ? '/login.html' : '/login';
            return;
          }

          if (parsed.searchParams.get('verified') === 'true') {
            window.location.href =
              window.location.protocol === 'app:'
                ? '/login.html?verified=true'
                : '/login?verified=true';
          }
        } catch (err) {
          console.warn('[deep-link] Failed to handle incoming deep link:', err);
        }
      });
      unsubscribeDeepLink = () => sub?.dispose?.();
    }

    return () => {
      unsubscribeDeepLink?.();
    };
  }, []);

  if (!isReady) {
    return null;
  }

  return (
    <>
      {children}
      <UpdateNotificationModal />
    </>
  );
}
