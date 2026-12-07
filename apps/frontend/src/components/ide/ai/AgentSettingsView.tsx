'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AgentProtocol } from '@ag/protocol';
import { AgentManager } from '../../../services/ai/AgentManager';
import { formatDurationReadable } from './CommandExecutionCard';
import { cn } from '@/lib/utils';
import {
  CheckCircle2,
  AlertTriangle,
  Clock,
  Shield,
  RotateCcw,
  KeyRound,
  Cpu,
  Eye,
  EyeOff,
  Loader2,
  PlugZap,
  RefreshCw,
  ShieldCheck,
  Trash2,
  HardDrive,
  Crown,
  Globe,
  Check,
  ChevronDown,
  ChevronRight,
} from 'lucide-react';
import { ModelMarketplaceView } from '../models/ModelMarketplaceView';
import { useModelStore } from '@/stores/useModelStore';
import { useAuthStore } from '@/stores/auth';

const HARD_CEILING_SECONDS = 1800; // 30 minutes max enforced on backend

const DEFAULT_POLICY: AgentProtocol.AgentTimeoutPolicy = {
  defaultTimeoutMs: 120_000,
  maxPermittedTimeoutMs: 600_000,
  allowAgentExtension: true,
  requireConfirmationForLongCommands: true,
  terminationGracePeriodMs: 5_000,
  warningThresholdRatio: 0.75,
  criticalThresholdRatio: 0.9,
};

const TIMEOUT_PRESETS = [
  { label: 'Short (30s)', seconds: 30 },
  { label: 'Normal (2m)', seconds: 120 },
  { label: 'Long (5m)', seconds: 300 },
  { label: 'Extended (10m)', seconds: 600 },
];

export type AgentSettingsSection = 'providers' | 'models' | 'timeouts' | 'specialists';

interface AgentSettingsViewProps {
  initialSection?: AgentSettingsSection;
  compact?: boolean;
  onProviderConfigChanged?: (config: AgentProtocol.GetProviderConfigResponsePayload) => void;
}

export function AgentSettingsView({
  initialSection = 'providers',
  compact = false,
  onProviderConfigChanged,
}: AgentSettingsViewProps) {
  const [section, setSection] = useState<AgentSettingsSection>(initialSection);
  const [ipcAvailable, setIpcAvailable] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(true);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(
    null
  );

  // Provider configuration state
  const [providerConfig, setProviderConfig] =
    useState<AgentProtocol.GetProviderConfigResponsePayload | null>(null);
  const [selectedProvider, setSelectedProvider] =
    useState<AgentProtocol.SupportedProviderType>('gemini');
  const [selectedModel, setSelectedModel] = useState<string>('');
  const [apiKeyInput, setApiKeyInput] = useState<string>('');
  const [showApiKey, setShowApiKey] = useState<boolean>(false);
  const [baseUrlInput, setBaseUrlInput] = useState<string>('');
  const [savingProvider, setSavingProvider] = useState<boolean>(false);
  const [testingProvider, setTestingProvider] = useState<boolean>(false);
  const [testResult, setTestResult] =
    useState<AgentProtocol.TestProviderConfigResponsePayload | null>(null);

  // Timeout settings state
  const [savingTimeout, setSavingTimeout] = useState<boolean>(false);
  const [defaultTimeoutSec, setDefaultTimeoutSec] = useState<number>(120);
  const [maxTimeoutSec, setMaxTimeoutSec] = useState<number>(600);
  const [gracePeriodSec, setGracePeriodSec] = useState<number>(5);
  const [allowAgentExtension, setAllowAgentExtension] = useState<boolean>(true);
  const [requireConfirmationForLongCommands, setRequireConfirmationForLongCommands] =
    useState<boolean>(true);

  // AgentRouter specialists state
  const [specialistsStatus, setSpecialistsStatus] =
    useState<AgentProtocol.SpecialistsStatusResponsePayload | null>(null);
  const [routerEndpoint, setRouterEndpoint] = useState<string>('https://agent-router.org/mcp');
  const [discoveringSpecialists, setDiscoveringSpecialists] = useState<boolean>(false);
  const [togglingSpecialist, setTogglingSpecialist] = useState<string | null>(null);

  const agentManager = useMemo(() => new AgentManager(), []);
  const accessToken = useAuthStore((s) => s.accessToken);
  const providerConnections = useModelStore((s) => s.providerConnections);
  const providerConnectionsLoading = useModelStore((s) => s.providerConnectionsLoading);
  const refreshProviderConnections = useModelStore((s) => s.refreshProviderConnections);
  const refreshProviderModels = useModelStore((s) => s.refreshProviderModels);
  const connectProvider = useModelStore((s) => s.connectProvider);
  const connectProviderOAuth = useModelStore((s) => s.connectProviderOAuth);
  const cancelProviderOAuth = useModelStore((s) => s.cancelProviderOAuth);
  const disconnectProvider = useModelStore((s) => s.disconnectProvider);
  const switchProviderAccount = useModelStore((s) => s.switchProviderAccount);
  const [connectingProvider, setConnectingProvider] = useState<boolean>(false);
  const [connectingOAuth, setConnectingOAuth] = useState<boolean>(false);
  const [showDeveloperApiKey, setShowDeveloperApiKey] = useState<boolean>(false);
  const [showGoogleMatrix, setShowGoogleMatrix] = useState<boolean>(false);
  const [codeAssistProjectInput, setCodeAssistProjectInput] = useState<string>('');

  useEffect(() => {
    if (agentManager.isAvailable()) {
      void refreshProviderConnections().then((conns) => {
        if ((conns || []).some((c) => c.status === 'connected')) {
          void refreshProviderModels();
        }
      });
    }
  }, [agentManager, refreshProviderConnections, refreshProviderModels]);

  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

  const applyPolicyToForm = useCallback((policy: AgentProtocol.AgentTimeoutPolicy) => {
    setDefaultTimeoutSec(Math.round(policy.defaultTimeoutMs / 1000));
    setMaxTimeoutSec(Math.round(policy.maxPermittedTimeoutMs / 1000));
    setGracePeriodSec(Math.max(1, Math.round(policy.terminationGracePeriodMs / 1000)));
    setAllowAgentExtension(policy.allowAgentExtension);
    setRequireConfirmationForLongCommands(policy.requireConfirmationForLongCommands);
  }, []);

  const loadAllSettings = useCallback(async () => {
    const available = agentManager.isAvailable();
    setIpcAvailable(available);

    if (!available) {
      setLoading(false);
      return;
    }

    try {
      const [provCfg, policy, specStatus] = await Promise.all([
        agentManager.getProviderConfig(),
        agentManager.getTimeoutPolicy(),
        agentManager.getSpecialistsStatus(),
      ]);

      if (provCfg) {
        setProviderConfig(provCfg);
        setSelectedProvider(provCfg.activeProvider);
        setSelectedModel(provCfg.activeModel || '');
      }
      if (policy) {
        applyPolicyToForm(policy);
      }
      if (specStatus) {
        setSpecialistsStatus(specStatus);
        if (specStatus.endpoint) setRouterEndpoint(specStatus.endpoint);
      }
    } catch (err: any) {
      setFeedback({
        type: 'error',
        text: err?.message || 'Failed to load Agent Settings.',
      });
    } finally {
      setLoading(false);
    }
  }, [agentManager, applyPolicyToForm]);

  useEffect(() => {
    void loadAllSettings();
  }, [loadAllSettings]);

  const activeProviderMeta = useMemo(
    () => providerConfig?.providers.find((p) => p.type === selectedProvider),
    [providerConfig, selectedProvider]
  );

  const handleSelectProvider = (type: AgentProtocol.SupportedProviderType) => {
    setSelectedProvider(type);
    const meta = providerConfig?.providers.find((p) => p.type === type);
    if (meta) {
      setSelectedModel(
        type === providerConfig?.activeProvider && providerConfig.activeModel
          ? providerConfig.activeModel
          : meta.defaultModel
      );
    }
    setApiKeyInput('');
    setTestResult(null);
    setFeedback(null);
  };

  const handleSaveProvider = async () => {
    setFeedback(null);
    setTestResult(null);
    if (!agentManager.isAvailable()) {
      setFeedback({
        type: 'error',
        text: 'Desktop IPC bridge unavailable. Open inside Gravitron IDE desktop app.',
      });
      return;
    }

    setSavingProvider(true);
    try {
      const payload: AgentProtocol.SetProviderConfigRequestPayload = {
        providerType: selectedProvider,
        model: selectedModel,
        ...(apiKeyInput.trim().length > 0 ? { apiKey: apiKeyInput.trim() } : {}),
        ...(baseUrlInput.trim().length > 0 ? { baseURL: baseUrlInput.trim() } : {}),
      };
      const res = await agentManager.setProviderConfig(payload);
      if (!res.success) {
        setFeedback({ type: 'error', text: res.error || 'Failed to save provider config.' });
        return;
      }
      const updated = await agentManager.getProviderConfig();
      setProviderConfig(updated);
      setApiKeyInput('');
      onProviderConfigChanged?.(updated);
      setFeedback({
        type: 'success',
        text: `${activeProviderMeta?.name || selectedProvider} saved & activated (${selectedModel}). ${
          res.isConfigured ? 'API key stored in encrypted credential vault.' : 'No API key stored.'
        }`,
      });
    } catch (err: any) {
      setFeedback({ type: 'error', text: err?.message || 'Failed to save provider config.' });
    } finally {
      setSavingProvider(false);
    }
  };

  const handleClearProviderKey = async () => {
    setFeedback(null);
    setTestResult(null);
    if (!agentManager.isAvailable()) return;

    setSavingProvider(true);
    try {
      await agentManager.setProviderConfig({
        providerType: selectedProvider,
        apiKey: '',
        model: selectedModel,
      });
      const updated = await agentManager.getProviderConfig();
      setProviderConfig(updated);
      setApiKeyInput('');
      onProviderConfigChanged?.(updated);
      setFeedback({
        type: 'success',
        text: `Cleared stored credential for ${activeProviderMeta?.name || selectedProvider}.`,
      });
    } catch (err: any) {
      setFeedback({ type: 'error', text: err?.message || 'Failed to clear credential.' });
    } finally {
      setSavingProvider(false);
    }
  };

  const handleTestProvider = async () => {
    setFeedback(null);
    setTestResult(null);
    if (!agentManager.isAvailable()) {
      setFeedback({
        type: 'error',
        text: 'Desktop IPC bridge unavailable. Launch Gravitron IDE desktop to test connections.',
      });
      return;
    }

    setTestingProvider(true);
    try {
      const res = await agentManager.testProviderConfig({
        providerType: selectedProvider,
        model: selectedModel,
        ...(apiKeyInput.trim().length > 0 ? { apiKey: apiKeyInput.trim() } : {}),
        ...(baseUrlInput.trim().length > 0 ? { baseURL: baseUrlInput.trim() } : {}),
      });
      setTestResult(res);
    } catch (err: any) {
      setTestResult({
        success: false,
        providerType: selectedProvider,
        model: selectedModel,
        latencyMs: 0,
        error: err?.message || 'Provider connection test failed.',
      });
    } finally {
      setTestingProvider(false);
    }
  };

  const handleSaveTimeoutPolicy = async () => {
    setFeedback(null);

    if (maxTimeoutSec < 10 || maxTimeoutSec > HARD_CEILING_SECONDS) {
      setFeedback({
        type: 'error',
        text: `Maximum permitted timeout must be between 10s and ${formatDurationReadable(HARD_CEILING_SECONDS * 1000)}.`,
      });
      return;
    }

    if (defaultTimeoutSec < 1 || defaultTimeoutSec > maxTimeoutSec) {
      setFeedback({
        type: 'error',
        text: 'Default timeout must be between 1s and your configured maximum permitted timeout.',
      });
      return;
    }

    if (gracePeriodSec < 1 || gracePeriodSec > 30) {
      setFeedback({
        type: 'error',
        text: 'Termination grace period must be between 1s and 30s.',
      });
      return;
    }

    if (!agentManager.isAvailable()) {
      setFeedback({
        type: 'error',
        text: 'Desktop IPC bridge unavailable. Open settings inside Gravitron IDE desktop to persist changes.',
      });
      return;
    }

    setSavingTimeout(true);
    try {
      const saved = await agentManager.setTimeoutPolicy({
        defaultTimeoutMs: defaultTimeoutSec * 1000,
        maxPermittedTimeoutMs: maxTimeoutSec * 1000,
        terminationGracePeriodMs: gracePeriodSec * 1000,
        allowAgentExtension,
        requireConfirmationForLongCommands,
      });
      applyPolicyToForm(saved);
      setFeedback({
        type: 'success',
        text: `Saved timeout policy (Default: ${formatDurationReadable(saved.defaultTimeoutMs)}, Max: ${formatDurationReadable(saved.maxPermittedTimeoutMs)}).`,
      });
    } catch (err: any) {
      setFeedback({
        type: 'error',
        text: err?.message || 'Failed to save timeout settings.',
      });
    } finally {
      setSavingTimeout(false);
    }
  };

  const handleResetDefaults = async () => {
    setFeedback(null);
    applyPolicyToForm(DEFAULT_POLICY);

    if (!agentManager.isAvailable()) return;

    setSavingTimeout(true);
    try {
      const saved = await agentManager.setTimeoutPolicy(DEFAULT_POLICY);
      applyPolicyToForm(saved);
      setFeedback({ type: 'success', text: 'Restored default agent timeout policy.' });
    } catch (err: any) {
      setFeedback({ type: 'error', text: err?.message || 'Failed to reset policy.' });
    } finally {
      setSavingTimeout(false);
    }
  };

  const handleDiscoverSpecialists = async () => {
    setFeedback(null);
    if (!agentManager.isAvailable()) {
      setFeedback({
        type: 'error',
        text: 'Desktop IPC bridge unavailable. Launch Gravitron IDE desktop to connect AgentRouter.',
      });
      return;
    }

    setDiscoveringSpecialists(true);
    try {
      const status = await agentManager.discoverSpecialists({
        endpoint: routerEndpoint.trim() || 'https://agent-router.org/mcp',
        timeoutMs: 15000,
      });
      setSpecialistsStatus(status);
      if (status.connected) {
        setFeedback({
          type: 'success',
          text: `Connected to AgentRouter: ${status.discoveredCount} remote tools discovered, ${status.registeredCount} approved specialists registered.`,
        });
      } else {
        setFeedback({
          type: 'error',
          text: status.error || 'Unable to connect to AgentRouter MCP endpoint.',
        });
      }
    } catch (err: any) {
      setFeedback({
        type: 'error',
        text: err?.message || 'AgentRouter specialist discovery failed.',
      });
    } finally {
      setDiscoveringSpecialists(false);
    }
  };

  const handleToggleSpecialist = async (name: string, nextEnabled: boolean) => {
    if (!agentManager.isAvailable()) return;
    setTogglingSpecialist(name);
    setFeedback(null);
    try {
      const status = await agentManager.setSpecialistEnabled(name, nextEnabled);
      setSpecialistsStatus(status);
      if (status.error) {
        setFeedback({ type: 'error', text: status.error });
      }
    } catch (err: any) {
      setFeedback({ type: 'error', text: err?.message || 'Failed to update specialist state.' });
    } finally {
      setTogglingSpecialist(null);
    }
  };

  return (
    <div className={cn('space-y-4 overflow-x-hidden min-w-0', compact ? 'text-xs' : 'max-w-2xl')}>
      {/* Section Tabs */}
      <div className="flex flex-wrap gap-1.5 border-b border-border pb-3">
        <button
          type="button"
          onClick={() => {
            setSection('providers');
            setFeedback(null);
          }}
          className={cn(
            'inline-flex items-center space-x-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors border',
            section === 'providers'
              ? 'bg-primary/15 border-primary/50 text-primary'
              : 'bg-card/50 border-border text-muted-foreground hover:text-foreground'
          )}
        >
          <KeyRound className="w-3.5 h-3.5 shrink-0" />
          <span>{compact ? 'Providers' : 'Providers & Credentials'}</span>
        </button>

        <button
          type="button"
          onClick={() => {
            setSection('models');
            setFeedback(null);
          }}
          className={cn(
            'inline-flex items-center space-x-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors border',
            section === 'models'
              ? 'bg-primary/15 border-primary/50 text-primary'
              : 'bg-card/50 border-border text-muted-foreground hover:text-foreground'
          )}
        >
          <HardDrive className="w-3.5 h-3.5 shrink-0" />
          <span>{compact ? 'Models' : 'Local Models'}</span>
        </button>

        <button
          type="button"
          onClick={() => {
            setSection('timeouts');
            setFeedback(null);
          }}
          className={cn(
            'inline-flex items-center space-x-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors border',
            section === 'timeouts'
              ? 'bg-primary/15 border-primary/50 text-primary'
              : 'bg-card/50 border-border text-muted-foreground hover:text-foreground'
          )}
        >
          <Clock className="w-3.5 h-3.5 shrink-0" />
          <span>{compact ? 'Timeouts' : 'Execution Timeouts'}</span>
        </button>

        <button
          type="button"
          onClick={() => {
            setSection('specialists');
            setFeedback(null);
          }}
          className={cn(
            'inline-flex items-center space-x-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors border',
            section === 'specialists'
              ? 'bg-primary/15 border-primary/50 text-primary'
              : 'bg-card/50 border-border text-muted-foreground hover:text-foreground'
          )}
        >
          <Cpu className="w-3.5 h-3.5 shrink-0" />
          <span>{compact ? 'Specialists' : 'AgentRouter Specialists'}</span>
        </button>
      </div>

      {!ipcAvailable && !loading && (
        <div className="p-3 rounded-lg border border-amber-800/60 bg-amber-950/30 text-xs text-amber-200 flex items-center space-x-2">
          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
          <span>
            Running outside Electron desktop runtime. Launch Gravitron IDE desktop to load,
            test, and persist Agent settings securely.
          </span>
        </div>
      )}

      {feedback && (
        <div
          className={cn(
            'p-3 rounded-lg border text-xs flex items-center space-x-2',
            feedback.type === 'success'
              ? 'border-emerald-800/70 bg-emerald-950/40 text-emerald-200'
              : 'border-red-800/70 bg-red-950/40 text-red-200'
          )}
        >
          {feedback.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          ) : (
            <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
          )}
          <span className="break-words">{feedback.text}</span>
        </div>
      )}

      {/* 1. PROVIDERS & SUBSCRIPTIONS (SUBSCRIPTION-FIRST) */}
      {section === 'providers' && (
        <div className="space-y-4">
          <div className="space-y-1">
            <h3 className="text-base font-semibold text-foreground flex items-center space-x-2">
              <Crown className="w-4 h-4 text-primary" />
              <span>AI Subscriptions & Provider Connections</span>
            </h3>
            <p className="text-xs text-muted-foreground">
              Connect your Google AI, ChatGPT, or Anthropic accounts first. Gravitron strictly separates
              provider identity, consumer benefits (including partner bundles like Jio), authorized
              subscription execution, Developer API keys, and Local Offline models—and never silently falls
              back to paid API billing when a subscription limit is reached.
            </p>
          </div>

          {/* Per-Provider Connection Status Cards */}
          <div className={cn('grid gap-2.5', compact ? 'grid-cols-1' : 'grid-cols-3')}>
            {(['gemini', 'openai', 'anthropic'] as const).map((type) => {
              const conn = providerConnections.find((c) => c.providerType === type);
              const meta = providerConfig?.providers.find((p) => p.type === type);
              const label =
                conn?.displayName ||
                meta?.name ||
                (type === 'gemini'
                  ? 'Google Gemini'
                  : type === 'openai'
                    ? 'OpenAI'
                    : 'Anthropic Claude');
              const status =
                conn?.status || (meta?.isConfigured ? 'requires_attention' : 'not_connected');
              const isSelected = selectedProvider === type;

              const statusBadgeClass =
                status === 'connected'
                  ? 'bg-emerald-950/60 text-emerald-300 border-emerald-800/60'
                  : status === 'invalid_credentials' ||
                      status === 'auth_expired' ||
                      status === 'unsupported_subscription_auth'
                    ? 'bg-red-950/60 text-red-300 border-red-800/60'
                    : status === 'usage_limit_reached' || status === 'requires_attention'
                      ? 'bg-amber-950/60 text-amber-300 border-amber-800/60'
                      : 'bg-zinc-900 text-zinc-400 border-zinc-800';

              const statusLabel: Record<string, string> = {
                not_connected: 'Not connected',
                connecting: 'Connecting',
                connected: 'Connected',
                auth_expired: 'Authentication expired',
                invalid_credentials: 'Invalid credentials',
                provider_unavailable: 'Provider unavailable',
                usage_limit_reached: 'Usage limit reached',
                unsupported_subscription_auth: 'Consumer / restricted tier',
                requires_attention: 'Requires attention',
              };

              const layerLabel: Record<string, string> = {
                identity_auth: 'Identity Only',
                consumer_subscription: 'Consumer Tier',
                official_third_party_subscription: 'Subscription Auth',
                developer_api: 'Developer API',
                local_model: 'Local Model',
              };

              return (
                <div
                  key={type}
                  onClick={() => handleSelectProvider(type)}
                  className={cn(
                    'p-3 rounded-xl border cursor-pointer transition-colors space-y-2',
                    isSelected
                      ? 'bg-primary/10 border-primary text-foreground'
                      : 'bg-card/50 border-border text-muted-foreground hover:text-foreground'
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-foreground">{label}</span>
                    <span
                      className={cn(
                        'px-1.5 py-0.5 rounded border text-[10px] font-medium shrink-0',
                        statusBadgeClass
                      )}
                    >
                      {statusLabel[status] || status}
                    </span>
                  </div>
                  <div className="text-[10px] text-muted-foreground space-y-0.5">
                    {conn?.subscription && (
                      <div className="flex flex-wrap items-center gap-1">
                        <span className="font-medium text-foreground">
                          {conn.subscription.tierDisplayName}
                        </span>
                        {conn.subscription.originLabel && (
                          <span className="px-1 py-0.2 rounded bg-zinc-800/90 text-zinc-300 border border-zinc-700/60 text-[9px]">
                            {conn.subscription.originLabel}
                          </span>
                        )}
                      </div>
                    )}
                    {conn?.accessLayer && (
                      <div className="text-[10px] text-zinc-400">
                        Route: <span className="text-zinc-200">{layerLabel[conn.accessLayer] || conn.accessLayer}</span>
                      </div>
                    )}
                    {conn?.accountIdentity && (
                      <div className="truncate">
                        Account: <span className="text-foreground">{conn.accountIdentity}</span>
                      </div>
                    )}
                    {conn?.keyHint && (
                      <div>
                        Key: <span className="font-mono text-foreground">{conn.keyHint}</span>
                      </div>
                    )}
                    {status === 'connected' && conn?.availableModels?.length ? (
                      <div className="text-emerald-400">
                        {conn.availableModels.length} authorized model(s) ready
                      </div>
                    ) : null}
                    {conn?.lastValidatedAt && (
                      <div>
                        Checked: {new Date(conn.lastValidatedAt).toLocaleTimeString()}
                      </div>
                    )}
                    {conn?.error && <div className="text-amber-300/90 line-clamp-2">{conn.error}</div>}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Subscription-First Connection Panel for Selected Provider */}
          {(() => {
            const activeCloudProvider =
              selectedProvider === 'local' ? 'gemini' : (selectedProvider as 'gemini' | 'openai' | 'anthropic');
            const activeConn = providerConnections.find((c) => c.providerType === activeCloudProvider);

            const handleStartOAuth = async (authMethod: 'google_ai_oauth' | 'google_cloud_adc' | 'chatgpt_oauth' | 'anthropic_linked_billing') => {
              setConnectingOAuth(true);
              setFeedback(null);
              try {
                const res = await connectProviderOAuth({
                  providerType: activeCloudProvider,
                  authMethod,
                  gatewayAccessToken: accessToken || undefined,
                  projectId:
                    authMethod === 'google_cloud_adc'
                      ? codeAssistProjectInput.trim() || undefined
                      : undefined,
                });
                const cfg = await agentManager.getProviderConfig();
                setProviderConfig(cfg);
                onProviderConfigChanged?.(cfg);
                if (res?.status === 'connected') {
                  if (res.availableModels?.length > 0) {
                    setSelectedModel(res.availableModels[0]);
                  }
                  setFeedback({
                    type: 'success',
                    text: `Connected ${res.displayName} via ${res.subscription?.tierDisplayName || authMethod} (${res.availableModels.length} authorized model${res.availableModels.length === 1 ? '' : 's'} ready).`,
                  });
                } else if (res) {
                  setFeedback({
                    type: 'error',
                    text: res.error || res.subscription?.explanation || `Status: ${res.status}`,
                  });
                }
              } catch (err: any) {
                setFeedback({ type: 'error', text: err?.message || 'OAuth sign-in failed.' });
              } finally {
                setConnectingOAuth(false);
              }
            };

            return (
              <div className="space-y-3 bg-card/50 border border-border rounded-xl p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h4 className="text-xs font-semibold text-foreground flex items-center space-x-1.5">
                      <Globe className="w-3.5 h-3.5 text-primary" />
                      <span>
                        {activeCloudProvider === 'gemini'
                          ? 'Google AI Subscription & Account Recognition'
                          : activeCloudProvider === 'openai'
                            ? 'OpenAI Sign in with ChatGPT (Subscription Plan Usage)'
                            : 'Anthropic Claude Account & Console Linked Billing'}
                      </span>
                    </h4>
                    <p className="text-[11px] text-muted-foreground mt-0.5">
                      {activeConn?.policyNote}
                    </p>
                  </div>

                  {activeConn?.authMethod && (
                    <span className="text-[10px] px-2 py-0.5 rounded-full border border-border bg-background text-foreground font-medium">
                      Active route: {activeConn.authMethod}
                    </span>
                  )}
                </div>

                {/* Primary Subscription OAuth Actions */}
                <div className="flex flex-wrap items-center gap-2">
                  {activeCloudProvider === 'gemini' && (
                    <>
                      <button
                        type="button"
                        disabled={connectingOAuth || loading || !ipcAvailable}
                        onClick={() => void handleStartOAuth('google_ai_oauth')}
                        className="px-3.5 py-2 bg-primary text-primary-foreground text-xs font-medium rounded-md hover:bg-primary/90 disabled:opacity-50 inline-flex items-center space-x-1.5 transition-colors"
                      >
                        {connectingOAuth ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Crown className="w-3.5 h-3.5" />
                        )}
                        <span>
                          {connectingOAuth
                            ? 'Waiting for Google Browser Sign-In...'
                            : activeConn?.status === 'connected'
                              ? 'Connect Another Google Account'
                              : 'Connect Google Account'}
                        </span>
                      </button>

                      {activeConn && activeConn.status !== 'not_connected' && (
                        <button
                          type="button"
                          disabled={providerConnectionsLoading || loading || !ipcAvailable}
                          onClick={() => void refreshProviderModels('gemini')}
                          className="px-3 py-2 border border-border bg-background hover:bg-muted text-foreground text-xs font-medium rounded-md inline-flex items-center space-x-1.5 disabled:opacity-50 transition-colors"
                        >
                          <RefreshCw className={cn('w-3.5 h-3.5', providerConnectionsLoading && 'animate-spin')} />
                          <span>Refresh Usage &amp; Models</span>
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => setShowGoogleMatrix(!showGoogleMatrix)}
                        className="px-3 py-2 border border-border bg-background hover:bg-muted text-foreground text-xs font-medium rounded-md transition-colors"
                      >
                        {showGoogleMatrix ? 'Hide Plan Matrix' : 'View Google Plan Matrix'}
                      </button>
                    </>
                  )}

                  {activeCloudProvider === 'openai' && (
                    <>
                      <button
                        type="button"
                        disabled={connectingOAuth || loading || !ipcAvailable}
                        onClick={() => void handleStartOAuth('chatgpt_oauth')}
                        className="px-3.5 py-2 bg-primary text-primary-foreground text-xs font-medium rounded-md hover:bg-primary/90 disabled:opacity-50 inline-flex items-center space-x-1.5 transition-colors"
                      >
                        {connectingOAuth ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Crown className="w-3.5 h-3.5" />
                        )}
                        <span>{connectingOAuth ? 'Waiting for ChatGPT Browser Sign-In...' : 'Connect ChatGPT Account'}</span>
                      </button>
                      <span className="text-[11px] text-muted-foreground">
                        Status:{' '}
                        <strong className="text-foreground">
                          {activeConn?.chatgptPlanEligibility === 'connected'
                            ? 'Connected via ChatGPT OAuth'
                            : activeConn?.chatgptPlanEligibility === 'available'
                              ? 'Participating-app OAuth configured'
                              : 'Pending participating-app OAuth client registration'}
                        </strong>
                      </span>
                    </>
                  )}

                  {activeCloudProvider === 'anthropic' && (
                    <button
                      type="button"
                      disabled={connectingOAuth || loading || !ipcAvailable}
                      onClick={() => void handleStartOAuth('anthropic_linked_billing')}
                      className="px-3.5 py-2 bg-primary text-primary-foreground text-xs font-medium rounded-md hover:bg-primary/90 disabled:opacity-50 inline-flex items-center space-x-1.5 transition-colors"
                    >
                      {connectingOAuth ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Shield className="w-3.5 h-3.5" />
                      )}
                      <span>Check Console Linked Billing Eligibility</span>
                    </button>
                  )}

                  {connectingOAuth && (
                    <button
                      type="button"
                      onClick={() => void cancelProviderOAuth()}
                      className="px-3 py-2 border border-red-800/60 bg-red-950/30 hover:bg-red-950/60 text-red-300 text-xs font-medium rounded-md transition-colors"
                    >
                      Cancel Sign-In
                    </button>
                  )}
                </div>

                {/* Google Cloud Project Selection (Official OAuth x-goog-user-project) */}
                {activeCloudProvider === 'gemini' && (
                  <div className="space-y-2 pt-1">
                    {activeConn?.connectedAccounts && activeConn.connectedAccounts.length > 0 && (
                      <div className="rounded-md border border-border/70 bg-background/70 p-2 space-y-1.5">
                        <div className="text-[10px] font-medium text-muted-foreground">
                          Connected Google Accounts ({activeConn.connectedAccounts.length})
                        </div>
                        <div className="space-y-1">
                          {activeConn.connectedAccounts.map((acct) => (
                            <div
                              key={acct.accountIdentity}
                              className={cn(
                                'flex flex-wrap items-center justify-between gap-2 rounded border px-2 py-1 text-[11px]',
                                acct.active
                                  ? 'border-emerald-700/60 bg-emerald-950/25 text-foreground'
                                  : 'border-border/70 bg-background text-muted-foreground'
                              )}
                            >
                              <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                                <span className="font-mono text-foreground truncate">{acct.accountIdentity}</span>
                                {acct.active && (
                                  <span className="text-[9px] px-1.5 py-0.5 rounded bg-emerald-900/60 text-emerald-300 border border-emerald-700/50">
                                    Active
                                  </span>
                                )}
                                {acct.projectId && (
                                  <span className="text-[10px] font-mono text-muted-foreground">
                                    · {acct.projectId}
                                  </span>
                                )}
                                <span className="text-[10px] text-muted-foreground">
                                  · {acct.availableModelCount} models
                                </span>
                              </div>
                              <div className="flex items-center gap-1.5 shrink-0">
                                {!acct.active && (
                                  <button
                                    type="button"
                                    disabled={connectingProvider || connectingOAuth}
                                    onClick={async () => {
                                      setConnectingProvider(true);
                                      setFeedback(null);
                                      try {
                                        const conns = await switchProviderAccount('gemini', acct.accountIdentity);
                                        const switched = conns.find((c) => c.providerType === 'gemini');
                                        const cfg = await agentManager.getProviderConfig();
                                        setProviderConfig(cfg);
                                        onProviderConfigChanged?.(cfg);
                                        if (switched?.availableModels?.length) {
                                          setSelectedModel(switched.availableModels[0]);
                                        }
                                        setFeedback({
                                          type: 'success',
                                          text: `Switched active Google account to ${acct.accountIdentity}.`,
                                        });
                                      } finally {
                                        setConnectingProvider(false);
                                      }
                                    }}
                                    className="px-2 py-0.5 rounded border border-primary/50 bg-primary/15 hover:bg-primary/25 text-primary text-[10px] font-medium"
                                  >
                                    Switch
                                  </button>
                                )}
                                <button
                                  type="button"
                                  disabled={connectingProvider || connectingOAuth}
                                  onClick={async () => {
                                    setConnectingProvider(true);
                                    setFeedback(null);
                                    try {
                                      await disconnectProvider('gemini', acct.accountIdentity);
                                      const cfg = await agentManager.getProviderConfig();
                                      setProviderConfig(cfg);
                                      onProviderConfigChanged?.(cfg);
                                      setFeedback({
                                        type: 'success',
                                        text: `Disconnected Google account ${acct.accountIdentity}.`,
                                      });
                                    } finally {
                                      setConnectingProvider(false);
                                    }
                                  }}
                                  className="px-2 py-0.5 rounded border border-red-800/60 bg-red-950/30 hover:bg-red-950/60 text-red-300 text-[10px] font-medium"
                                >
                                  Disconnect
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                    {activeConn?.eligibleProjects && activeConn.eligibleProjects.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[11px] text-muted-foreground">Discovered GCP Projects:</span>
                        {activeConn.eligibleProjects.map((proj) => (
                          <button
                            key={proj.projectId}
                            type="button"
                            disabled={connectingProvider || connectingOAuth}
                            onClick={async () => {
                              setCodeAssistProjectInput(proj.projectId);
                              setConnectingProvider(true);
                              setFeedback(null);
                              try {
                                const res = await connectProvider({
                                  providerType: 'gemini',
                                  authMethod: 'google_cloud_adc',
                                  projectId: proj.projectId,
                                });
                                if (res?.status === 'connected') {
                                  const cfg = await agentManager.getProviderConfig();
                                  setProviderConfig(cfg);
                                  onProviderConfigChanged?.(cfg);
                                  setFeedback({
                                    type: 'success',
                                    text: `Switched Google OAuth billing project to ${proj.projectId} (${res.availableModels.length} models).`,
                                  });
                                } else if (res) {
                                  setFeedback({ type: 'error', text: res.error || `Status: ${res.status}` });
                                }
                              } finally {
                                setConnectingProvider(false);
                              }
                            }}
                            className={cn(
                              'px-2 py-1 rounded border text-[10px] font-mono transition-colors',
                              activeConn.projectId === proj.projectId
                                ? 'border-primary bg-primary/15 text-primary'
                                : 'border-border bg-background hover:bg-muted text-foreground'
                            )}
                          >
                            {proj.projectId}
                            {proj.geminiApiEnabled ? ' · Gemini API Ready' : proj.vertexAiEnabled ? ' · Vertex AI' : ''}
                          </button>
                        ))}
                      </div>
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        value={codeAssistProjectInput}
                        onChange={(e) => setCodeAssistProjectInput(e.target.value)}
                        placeholder="Optional Google Cloud Project ID (generativelanguage.googleapis.com)"
                        className="flex-1 min-w-[220px] h-8 bg-background border border-border rounded-md px-2.5 text-xs font-mono text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                      />
                      <button
                        type="button"
                        disabled={connectingOAuth || connectingProvider || !codeAssistProjectInput.trim() || !ipcAvailable}
                        onClick={() => void handleStartOAuth('google_cloud_adc')}
                        className="h-8 px-3 border border-border bg-background hover:bg-muted text-foreground text-[11px] font-medium rounded-md disabled:opacity-50 transition-colors"
                      >
                        Connect Project via OAuth
                      </button>
                    </div>
                  </div>
                )}

                {/* Live Verification, Subscription Entitlement & Quota Panel */}
                {(activeConn?.subscription || activeConn?.verificationState || activeConn?.usage) && (
                  <div
                    className={cn(
                      'p-3 rounded-lg border text-xs space-y-2.5',
                      activeConn.status === 'usage_limit_reached'
                        ? 'border-amber-800/70 bg-amber-950/30 text-amber-100'
                        : activeConn.subscription?.thirdPartyExecutionPermitted
                          ? 'border-emerald-800/60 bg-emerald-950/20 text-emerald-100'
                          : 'border-border bg-background/70 text-foreground'
                    )}
                  >
                    {activeConn.subscription && (
                      <>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center space-x-2">
                            <span className="font-semibold">{activeConn.subscription.tierDisplayName}</span>
                            {activeConn.subscription.originLabel && (
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-200 border border-zinc-700">
                                {activeConn.subscription.originLabel}
                              </span>
                            )}
                            {activeConn.subscription.expiresAt && (
                              <span className="text-[10px] text-muted-foreground">
                                Expires: {activeConn.subscription.expiresAt}
                              </span>
                            )}
                          </div>
                          <span
                            className={cn(
                              'text-[10px] px-2 py-0.5 rounded border font-medium',
                              activeConn.subscription.thirdPartyExecutionPermitted
                                ? 'border-emerald-700/60 bg-emerald-950/60 text-emerald-300'
                                : 'border-amber-700/60 bg-amber-950/60 text-amber-300'
                            )}
                          >
                            {activeConn.subscription.thirdPartyExecutionPermitted
                              ? 'Authorized for Direct IDE Execution'
                              : 'Direct Third-Party Execution Restricted'}
                          </span>
                        </div>
                        <p className="text-[11px] opacity-90">{activeConn.subscription.explanation}</p>
                      </>
                    )}

                    {/* Four-State Verification Matrix */}
                    {activeConn.verificationState && (
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 pt-1 text-[10px]">
                        <div className="rounded border border-border/70 bg-background/60 px-2 py-1">
                          <div className="text-muted-foreground">Account</div>
                          <div className="font-medium text-foreground truncate">
                            {activeConn.verificationState.accountAuthenticated
                              ? activeConn.accountIdentity || 'Authenticated'
                              : 'Not Signed In'}
                          </div>
                        </div>
                        <div className="rounded border border-border/70 bg-background/60 px-2 py-1">
                          <div className="text-muted-foreground">Subscription Tier</div>
                          <div className="font-medium text-foreground">
                            {activeConn.verificationState.gcpProjectVerified
                              ? 'GCP Project Verified — Consumer Subscription Unverified'
                              : activeConn.verificationState.subscriptionTierStatus === 'verified'
                                ? 'Verified'
                                : activeConn.verificationState.subscriptionTierStatus === 'consumer_restricted'
                                  ? activeConn.verificationState.isTrialOrPromotional
                                    ? 'Consumer (Trial/Promo)'
                                    : 'Consumer Restricted'
                                  : activeConn.verificationState.subscriptionTierStatus === 'unverified'
                                    ? 'Tier Unverified'
                                    : 'Not Connected'}
                          </div>
                        </div>
                        <div className="rounded border border-border/70 bg-background/60 px-2 py-1">
                          <div className="text-muted-foreground">Model Access</div>
                          <div className="font-medium text-foreground">
                            {activeConn.verificationState.modelAccessStatus === 'verified'
                              ? `Verified (${activeConn.availableModels.length})`
                              : activeConn.verificationState.modelAccessStatus === 'restricted'
                                ? 'Restricted'
                                : 'Unverified'}
                          </div>
                        </div>
                        <div className="rounded border border-border/70 bg-background/60 px-2 py-1">
                          <div className="text-muted-foreground">Quota Sync</div>
                          <div className="font-medium text-foreground">
                            {activeConn.verificationState.quotaStatus === 'retrieved'
                              ? 'Retrieved (Live)'
                              : activeConn.verificationState.quotaStatus === 'partial'
                                ? 'Partial (Limits Only)'
                                : activeConn.verificationState.quotaStatus === 'exhausted'
                                  ? 'Quota Exhausted'
                                  : 'Unavailable'}
                          </div>
                        </div>
                      </div>
                    )}

                    {/* Dynamic Provider Quota & Window Panel */}
                    {activeConn.usage && (
                      <div className="rounded-md border border-border/70 bg-background/70 p-2.5 space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                          <span className="font-semibold text-foreground">
                            {activeConn.verificationState?.gcpProjectVerified
                              ? 'Live Google Cloud Project Quotas & Usage'
                              : 'Live Usage & Quota Status'}
                          </span>
                          <span className="text-[10px] text-muted-foreground">
                            {activeConn.usage.lastSyncedAt
                              ? `Last synced: ${new Date(activeConn.usage.lastSyncedAt).toLocaleTimeString()}`
                              : 'Not yet synced'}
                          </span>
                        </div>
                        <p className="text-[10px] text-muted-foreground">
                          {activeConn.usage.summaryText}
                        </p>

                        {activeConn.usage.quotaGroups && activeConn.usage.quotaGroups.length > 0 && (
                          <div className="space-y-1.5 pt-1">
                            {activeConn.usage.quotaGroups.slice(0, 6).map((group) => (
                              <div
                                key={group.id}
                                className="rounded border border-border/60 bg-background px-2.5 py-1.5 space-y-1 text-[10px]"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <span className="font-medium text-foreground truncate">{group.label}</span>
                                  <span className="text-muted-foreground shrink-0">
                                    {group.remaining !== undefined && group.limit !== undefined
                                      ? `${group.remaining.toLocaleString()} / ${group.limit.toLocaleString()} remaining`
                                      : group.limit !== undefined
                                        ? `Limit: ${group.limit.toLocaleString()} (${group.windowLabel || group.unit || 'project'})`
                                        : group.windowLabel || 'Quota tracked'}
                                  </span>
                                </div>
                                {group.remainingPercent !== undefined && (
                                  <div className="h-1.5 w-full rounded bg-zinc-800 overflow-hidden">
                                    <div
                                      className={cn(
                                        'h-full transition-all',
                                        group.exhausted
                                          ? 'bg-red-500'
                                          : group.remainingPercent <= 20
                                            ? 'bg-amber-400'
                                            : 'bg-emerald-500'
                                      )}
                                      style={{ width: `${group.remainingPercent}%` }}
                                    />
                                  </div>
                                )}
                                <div className="flex flex-wrap items-center justify-between gap-2 text-[9px] text-muted-foreground">
                                  <span>
                                    {group.modelIds?.length
                                      ? `Model dimension: ${group.modelIds.slice(0, 4).join(', ')}${group.modelIds.length > 4 ? ` +${group.modelIds.length - 4}` : ''}`
                                      : `Shared project-wide Cloud quota (${group.metric || 'project'})`}
                                  </span>
                                  {group.resetAt && (
                                    <span>Resets: {new Date(group.resetAt).toLocaleString()}</span>
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}

                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-1.5 pt-1 text-[10px] text-muted-foreground">
                          <div>
                            <span className="font-medium text-foreground">5-Hour Window:</span>{' '}
                            {activeConn.usage.fiveHourWindowStatus || 'Unavailable'}
                          </div>
                          <div>
                            <span className="font-medium text-foreground">Weekly Window:</span>{' '}
                            {activeConn.usage.weeklyWindowStatus || 'Unavailable'}
                          </div>
                          <div>
                            <span className="font-medium text-foreground">AI Credits:</span>{' '}
                            {typeof activeConn.usage.aiCreditsBalance === 'number'
                              ? `${activeConn.usage.aiCreditsBalance}`
                              : activeConn.usage.aiCreditsStatus || 'Unavailable'}
                          </div>
                        </div>
                      </div>
                    )}

                    {activeConn.recoveryHint && !activeConn.subscription?.thirdPartyExecutionPermitted && (
                      <p className="text-[11px] text-primary">{activeConn.recoveryHint}</p>
                    )}
                    {activeConn.status === 'usage_limit_reached' && (
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <button
                          type="button"
                          onClick={() => setSection('models')}
                          className="px-2.5 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-100 text-[11px] font-medium border border-zinc-700"
                        >
                          Use Local Offline Model
                        </button>
                        <button
                          type="button"
                          onClick={() => setShowDeveloperApiKey(true)}
                          className="px-2.5 py-1 rounded bg-primary/20 hover:bg-primary/30 text-primary text-[11px] font-medium border border-primary/40"
                        >
                          Switch Explicitly to Developer API Key
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {/* Discovered Model Catalogue (Available & Unavailable) */}
                {activeConn?.discoveredModelsMeta && activeConn.discoveredModelsMeta.length > 0 && (
                  <div className="rounded-lg border border-border bg-background/60 overflow-hidden">
                    <div className="px-3 py-1.5 border-b border-border text-[11px] font-semibold text-foreground flex items-center justify-between">
                      <span>Discovered Model Catalogue ({activeConn.availableModels.length} authorized)</span>
                      <span className="text-[10px] text-muted-foreground font-normal">
                        {activeConn.authMethod === 'api_key' ? 'API Key Route' : 'Google OAuth Route'}
                      </span>
                    </div>
                    <div className="max-h-40 overflow-y-auto divide-y divide-border/50 text-[11px]">
                      {activeConn.discoveredModelsMeta.slice(0, 12).map((m) => (
                        <div key={m.id} className="px-3 py-1.5 flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <div className="font-medium text-foreground truncate">
                              {m.displayName} <span className="font-mono text-[10px] text-muted-foreground">({m.id})</span>
                            </div>
                            {(m.description || m.unavailableReason) && (
                              <div className="text-[10px] text-muted-foreground truncate">
                                {m.unavailableReason || m.description}
                              </div>
                            )}
                          </div>
                          <span
                            className={cn(
                              'px-1.5 py-0.5 rounded border text-[9px] shrink-0 font-medium',
                              m.available
                                ? 'border-emerald-800/60 bg-emerald-950/50 text-emerald-300'
                                : 'border-zinc-700 bg-zinc-900 text-zinc-400'
                            )}
                          >
                            {m.available
                              ? m.inputTokenLimit
                                ? `${Math.round(m.inputTokenLimit / 1000)}k ctx`
                                : 'Available'
                              : 'Unavailable'}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Google Entitlement Matrix Reference */}
                {activeCloudProvider === 'gemini' && showGoogleMatrix && activeConn?.googleSubscriptionMatrix && (
                  <div className="rounded-lg border border-border bg-background/70 overflow-hidden">
                    <div className="px-3 py-2 border-b border-border text-[11px] font-semibold text-foreground">
                      Google AI Subscription Entitlement Matrix (Verified Official Rules)
                    </div>
                    <div className="divide-y divide-border/60 text-[11px]">
                      {activeConn.googleSubscriptionMatrix.map((row) => (
                        <div key={row.id} className="px-3 py-2 flex items-start justify-between gap-3">
                          <div className="space-y-0.5 min-w-0">
                            <div className="font-medium text-foreground">{row.label}</div>
                            <div className="text-muted-foreground">{row.supportedRoute}</div>
                          </div>
                          <span
                            className={cn(
                              'px-1.5 py-0.5 rounded border text-[10px] shrink-0 font-medium',
                              row.thirdPartyPermitted
                                ? 'border-emerald-800/60 bg-emerald-950/50 text-emerald-300'
                                : 'border-zinc-700 bg-zinc-900 text-zinc-300'
                            )}
                          >
                            {row.thirdPartyPermitted ? 'Direct IDE API' : 'No Direct IDE Grant'}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Secondary Alternative: Developer API Key Disclosure */}
                <div className="pt-2 border-t border-border/70">
                  <button
                    type="button"
                    onClick={() => setShowDeveloperApiKey(!showDeveloperApiKey)}
                    className="w-full flex items-center justify-between text-xs font-medium text-foreground py-1 hover:text-primary transition-colors"
                  >
                    <span className="flex items-center space-x-1.5">
                      <KeyRound className="w-3.5 h-3.5 text-muted-foreground" />
                      <span>
                        Alternative: Developer API Key & Custom Endpoint ({activeProviderMeta?.name || activeCloudProvider})
                      </span>
                    </span>
                    <span className="flex items-center space-x-1 text-[10px] text-muted-foreground">
                      {(activeConn?.keyHint || activeConn?.authMethod === 'api_key') && (
                        <span className="text-emerald-400 font-medium mr-1">API Key Stored</span>
                      )}
                      {showDeveloperApiKey ? (
                        <ChevronDown className="w-3.5 h-3.5" />
                      ) : (
                        <ChevronRight className="w-3.5 h-3.5" />
                      )}
                    </span>
                  </button>

                  {(showDeveloperApiKey || activeConn?.keyHint || activeConn?.authMethod === 'api_key') && (
                    <div className="space-y-4 pt-3">
                      <div className="space-y-1.5">
                        <label className="text-xs font-medium text-foreground">Default Model</label>
                        <select
                          value={selectedModel}
                          onChange={(e) => setSelectedModel(e.target.value)}
                          disabled={!activeConn?.availableModels?.length}
                          className="w-full h-9 bg-background border border-border rounded-md px-3 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-primary disabled:opacity-60"
                        >
                          {activeConn?.status === 'connected' && activeConn.availableModels.length > 0 ? (
                            activeConn.availableModels.map((m) => (
                              <option key={m} value={m}>
                                {m}
                              </option>
                            ))
                          ) : (
                            <option value="">
                              No verified models — connect account or validate API key first
                            </option>
                          )}
                        </select>
                      </div>

                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between">
                          <label className="text-xs font-medium text-foreground">
                            Developer API Key ({activeProviderMeta?.name || activeCloudProvider})
                          </label>
                          {(activeConn?.keyHint || activeConn?.authMethod === 'api_key') && (
                            <span className="text-[10px] text-emerald-400 font-medium">
                              Stored in OS Vault (leave blank to keep existing)
                            </span>
                          )}
                        </div>
                        <div className="flex items-center space-x-2">
                          <div className="relative flex-1">
                            <input
                              type={showApiKey ? 'text' : 'password'}
                              value={apiKeyInput}
                              onChange={(e) => setApiKeyInput(e.target.value)}
                              placeholder={
                                activeConn?.keyHint || activeConn?.authMethod === 'api_key'
                                  ? '•••••••••••••••• (configured — enter new key to replace)'
                                  : 'Paste developer API key...'
                              }
                              className="w-full h-9 bg-background border border-border rounded-md px-3 pr-9 text-xs font-mono text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                            />
                            <button
                              type="button"
                              onClick={() => setShowApiKey(!showApiKey)}
                              className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground p-1"
                              title={showApiKey ? 'Hide key' : 'Show key'}
                            >
                              {showApiKey ? (
                                <EyeOff className="w-3.5 h-3.5" />
                              ) : (
                                <Eye className="w-3.5 h-3.5" />
                              )}
                            </button>
                          </div>
                          {(activeConn?.keyHint || activeConn?.authMethod === 'api_key') && (
                            <button
                              type="button"
                              disabled={savingProvider}
                              onClick={() => void handleClearProviderKey()}
                              title="Remove stored API key"
                              className="h-9 px-2.5 rounded-md border border-border bg-background hover:bg-red-950/40 hover:border-red-800/60 text-muted-foreground hover:text-red-300 transition-colors"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="space-y-1.5">
                        <label className="text-xs font-medium text-foreground">
                          Custom Base URL{' '}
                          <span className="text-muted-foreground font-normal">(optional)</span>
                        </label>
                        <input
                          type="url"
                          value={baseUrlInput}
                          onChange={(e) => setBaseUrlInput(e.target.value)}
                          placeholder="Leave blank for official provider endpoint"
                          className="w-full h-9 bg-background border border-border rounded-md px-3 text-xs font-mono text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                        />
                      </div>

                      {testResult && (
                        <div
                          className={cn(
                            'p-2.5 rounded-lg border text-xs flex items-start space-x-2',
                            testResult.success
                              ? 'border-emerald-800/70 bg-emerald-950/40 text-emerald-200'
                              : 'border-red-800/70 bg-red-950/40 text-red-200'
                          )}
                        >
                          {testResult.success ? (
                            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                          ) : (
                            <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                          )}
                          <div className="space-y-0.5 min-w-0">
                            <div className="font-semibold">
                              {testResult.success
                                ? `Connection Verified (${testResult.latencyMs}ms)`
                                : 'Connection Test Failed'}
                            </div>
                            <div className="text-[11px] opacity-90 break-words">
                              {testResult.message || testResult.error}
                            </div>
                          </div>
                        </div>
                      )}

                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <button
                          type="button"
                          disabled={connectingProvider || savingProvider || loading || !ipcAvailable}
                          onClick={async () => {
                            if ((selectedProvider as string) === 'local') return;
                            setConnectingProvider(true);
                            setFeedback(null);
                            try {
                              const res = await connectProvider({
                                providerType: activeCloudProvider,
                                authMethod: 'api_key',
                                apiKey: apiKeyInput.trim() || undefined,
                                baseURL: baseUrlInput.trim() || undefined,
                                model: selectedModel,
                              });
                              if (res?.status === 'connected') {
                                setApiKeyInput('');
                                const cfg = await agentManager.getProviderConfig();
                                setProviderConfig(cfg);
                                onProviderConfigChanged?.(cfg);
                                setFeedback({
                                  type: 'success',
                                  text: `Connected ${res.displayName} via Developer API Key (${res.availableModels.length} accessible models verified).`,
                                });
                              } else if (res) {
                                setFeedback({
                                  type: 'error',
                                  text: res.error || `Connection status: ${res.status}`,
                                });
                              }
                            } catch (err: any) {
                              setFeedback({
                                type: 'error',
                                text: err?.message || 'Connection failed',
                              });
                            } finally {
                              setConnectingProvider(false);
                            }
                          }}
                          className="px-4 py-2 bg-primary text-primary-foreground text-xs font-medium rounded-md hover:bg-primary/90 disabled:opacity-50 transition-colors"
                        >
                          {connectingProvider ? 'Validating...' : 'Connect & Validate API Key'}
                        </button>

                        <button
                          type="button"
                          disabled={testingProvider || loading || !ipcAvailable}
                          onClick={() => void handleTestProvider()}
                          className="px-3.5 py-2 bg-muted hover:bg-muted/80 text-foreground text-xs font-medium rounded-md inline-flex items-center space-x-1.5 disabled:opacity-50 transition-colors"
                        >
                          {testingProvider ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <PlugZap className="w-3.5 h-3.5 text-primary" />
                          )}
                          <span>{testingProvider ? 'Testing...' : 'Test Model Ping'}</span>
                        </button>

                        {(activeConn?.keyHint ||
                          activeConn?.authMethod === 'api_key' ||
                          activeConn?.status === 'connected' ||
                          activeConn?.status === 'unsupported_subscription_auth' ||
                          activeConn?.status === 'usage_limit_reached') && (
                          <button
                            type="button"
                            disabled={connectingProvider || connectingOAuth || loading || !ipcAvailable}
                            onClick={async () => {
                              await disconnectProvider(activeCloudProvider);
                              const cfg = await agentManager.getProviderConfig();
                              setProviderConfig(cfg);
                              onProviderConfigChanged?.(cfg);
                              setFeedback({
                                type: 'success',
                                text: `Disconnected ${activeCloudProvider}. Credentials cleared.`,
                              });
                            }}
                            className="px-3.5 py-2 border border-red-800/60 bg-red-950/30 hover:bg-red-950/60 text-red-300 text-xs font-medium rounded-md transition-colors"
                          >
                            Disconnect
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            );
          })()}

          {/* Legacy provider tab selector kept hidden */}
          <div className="hidden">
            {(['gemini', 'anthropic', 'openai'] as AgentProtocol.SupportedProviderType[]).map(
              (type) => (
                <button key={type} type="button" onClick={() => handleSelectProvider(type)}>
                  {type}
                </button>
              )
            )}
          </div>
        </div>
      )}

      {/* 2. EXECUTION TIMEOUTS */}
      {section === 'timeouts' && (
        <div className="space-y-4">
          <div className="space-y-1">
            <h3 className="text-base font-semibold text-foreground flex items-center space-x-2">
              <Clock className="w-4 h-4 text-primary" />
              <span>Command Timeout & Process Termination</span>
            </h3>
            <p className="text-xs text-muted-foreground">
              Configure backend-enforced command timeouts, warning thresholds (75% / 90%), grace
              periods, and bounded extensions.
            </p>
          </div>

          <div className="space-y-4 bg-card/50 border border-border rounded-xl p-4">
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <label className="text-xs font-medium text-foreground">
                  Default Command Timeout
                </label>
                <span className="text-xs font-mono text-primary font-semibold">
                  {formatDurationReadable(defaultTimeoutSec * 1000)}
                </span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {TIMEOUT_PRESETS.map((preset) => (
                  <button
                    key={preset.seconds}
                    type="button"
                    onClick={() => {
                      setDefaultTimeoutSec(preset.seconds);
                      if (preset.seconds > maxTimeoutSec) {
                        setMaxTimeoutSec(preset.seconds);
                      }
                    }}
                    className={cn(
                      'px-2.5 py-1 rounded-md text-xs border transition-colors',
                      defaultTimeoutSec === preset.seconds
                        ? 'bg-primary/20 border-primary text-primary font-medium'
                        : 'bg-background border-border text-muted-foreground hover:text-foreground'
                    )}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
              <div className="flex items-center space-x-3 pt-1">
                <input
                  type="number"
                  min={1}
                  max={maxTimeoutSec}
                  value={defaultTimeoutSec}
                  onChange={(e) => setDefaultTimeoutSec(Math.max(1, Number(e.target.value) || 1))}
                  className="w-28 h-8 bg-background border border-border rounded-md px-2.5 text-xs font-mono text-foreground"
                />
                <span className="text-xs text-muted-foreground">seconds (default: 2m 0s)</span>
              </div>
            </div>

            <div className="space-y-2 pt-3 border-t border-border">
              <div className="flex items-center justify-between">
                <label className="text-xs font-medium text-foreground flex items-center space-x-1.5">
                  <Shield className="w-3.5 h-3.5 text-primary" />
                  <span>Maximum Permitted Timeout</span>
                </label>
                <span className="text-xs font-mono text-primary font-semibold">
                  {formatDurationReadable(maxTimeoutSec * 1000)}
                </span>
              </div>
              <div className="flex items-center space-x-3">
                <input
                  type="number"
                  min={10}
                  max={HARD_CEILING_SECONDS}
                  value={maxTimeoutSec}
                  onChange={(e) => setMaxTimeoutSec(Math.max(10, Number(e.target.value) || 10))}
                  className="w-28 h-8 bg-background border border-border rounded-md px-2.5 text-xs font-mono text-foreground"
                />
                <span className="text-xs text-muted-foreground">
                  seconds (ceiling: {formatDurationReadable(HARD_CEILING_SECONDS * 1000)})
                </span>
              </div>
            </div>

            <div className="space-y-2 pt-3 border-t border-border">
              <div className="flex items-center justify-between">
                <label className="text-xs font-medium text-foreground">
                  Termination Grace Period
                </label>
                <span className="text-xs font-mono text-primary font-semibold">
                  {formatDurationReadable(gracePeriodSec * 1000)}
                </span>
              </div>
              <div className="flex items-center space-x-3">
                <input
                  type="number"
                  min={1}
                  max={30}
                  value={gracePeriodSec}
                  onChange={(e) =>
                    setGracePeriodSec(Math.min(30, Math.max(1, Number(e.target.value) || 1)))
                  }
                  className="w-28 h-8 bg-background border border-border rounded-md px-2.5 text-xs font-mono text-foreground"
                />
                <span className="text-xs text-muted-foreground">
                  seconds (1s – 30s before forced process-tree termination)
                </span>
              </div>
            </div>

            <div className="space-y-3 pt-3 border-t border-border">
              <label className="flex items-start space-x-2.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={allowAgentExtension}
                  onChange={(e) => setAllowAgentExtension(e.target.checked)}
                  className="mt-0.5 rounded border-border"
                />
                <div className="text-xs">
                  <div className="font-medium text-foreground">
                    Allow agent to request additional execution time
                  </div>
                  <div className="text-muted-foreground">
                    Permits bounded extensions up to your configured maximum.
                  </div>
                </div>
              </label>

              <label className="flex items-start space-x-2.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={requireConfirmationForLongCommands}
                  onChange={(e) => setRequireConfirmationForLongCommands(e.target.checked)}
                  className="mt-0.5 rounded border-border"
                />
                <div className="text-xs">
                  <div className="font-medium text-foreground">
                    Require confirmation for long-running commands
                  </div>
                  <div className="text-muted-foreground">
                    Commands exceeding default timeout prompt for explicit approval.
                  </div>
                </div>
              </label>
            </div>
          </div>

          <div className="flex items-center space-x-2">
            <button
              type="button"
              disabled={savingTimeout || loading || !ipcAvailable}
              onClick={() => void handleSaveTimeoutPolicy()}
              className="px-4 py-2 bg-primary text-primary-foreground text-xs font-medium rounded-md hover:bg-primary/90 disabled:opacity-50 transition-colors"
            >
              {savingTimeout ? 'Saving...' : 'Save Timeout Settings'}
            </button>
            <button
              type="button"
              disabled={savingTimeout || loading}
              onClick={() => void handleResetDefaults()}
              className="px-3 py-2 bg-muted hover:bg-muted/80 text-foreground text-xs font-medium rounded-md inline-flex items-center space-x-1.5 disabled:opacity-50 transition-colors"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Reset Defaults</span>
            </button>
          </div>
        </div>
      )}

      {/* 3. AGENTROUTER SPECIALISTS */}
      {section === 'specialists' && (
        <div className="space-y-4 min-w-0">
          <div className="space-y-1">
            <h3 className="text-base font-semibold text-foreground flex items-center space-x-2">
              <Cpu className="w-4 h-4 text-primary shrink-0" />
              <span className="truncate">AgentRouter Specialists</span>
            </h3>
            <p className="text-xs text-muted-foreground leading-relaxed">
              Connect anonymously to AgentRouter MCP to register approved specialist agents.
              Specialists have zero access to local files, secrets, or terminal execution.
            </p>
          </div>

          <div className="p-3 rounded-xl bg-card/50 border border-border space-y-2.5 min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-1 text-xs">
              <div className="flex items-center space-x-1.5 min-w-0">
                <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" />
                <span className="font-medium text-foreground truncate">
                  {specialistsStatus?.connected ? 'Connected to AgentRouter' : 'Ready to Discover'}
                </span>
              </div>
              {specialistsStatus && (
                <span className="text-[11px] text-muted-foreground font-mono shrink-0">
                  {specialistsStatus.registeredCount}/{specialistsStatus.approvedCount} active
                </span>
              )}
            </div>

            <div className={cn('flex gap-2 min-w-0', compact ? 'flex-col' : 'items-center')}>
              <input
                type="url"
                value={routerEndpoint}
                onChange={(e) => setRouterEndpoint(e.target.value)}
                className="w-full min-w-0 flex-1 h-8 bg-background border border-border rounded-md px-2.5 text-xs font-mono text-foreground"
                placeholder="https://agent-router.org/mcp"
              />
              <button
                type="button"
                disabled={discoveringSpecialists || !ipcAvailable}
                onClick={() => void handleDiscoverSpecialists()}
                className={cn(
                  'h-8 px-3 rounded-md bg-primary text-primary-foreground text-xs font-medium inline-flex items-center justify-center space-x-1.5 hover:bg-primary/90 disabled:opacity-50 transition-colors shrink-0',
                  compact && 'w-full'
                )}
              >
                {discoveringSpecialists ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="w-3.5 h-3.5" />
                )}
                <span>{discoveringSpecialists ? 'Discovering...' : 'Discover Specialists'}</span>
              </button>
            </div>
          </div>

          <div className="space-y-2 max-h-[360px] overflow-y-auto overflow-x-hidden pr-1">
            {(specialistsStatus?.specialists || []).map((spec) => (
              <div
                key={spec.name}
                className={cn(
                  'p-2.5 rounded-xl bg-card/50 border border-border gap-2 min-w-0',
                  compact ? 'flex flex-col' : 'flex items-start justify-between'
                )}
              >
                <div className="space-y-1 min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                    <span className="font-mono font-semibold text-xs text-foreground truncate max-w-full">
                      {spec.name}
                    </span>
                    <span
                      className={cn(
                        'px-1.5 py-0.5 rounded text-[10px] font-medium border shrink-0',
                        spec.riskLevel === 'execute'
                          ? 'bg-red-950/50 text-red-300 border-red-800/70'
                          : spec.riskLevel === 'write'
                            ? 'bg-amber-950/50 text-amber-300 border-amber-800/70'
                            : 'bg-sky-950/50 text-sky-300 border-sky-800/70'
                      )}
                    >
                      {spec.riskLevel}
                    </span>
                    {spec.discovered && (
                      <span className="px-1.5 py-0.5 rounded text-[10px] bg-emerald-950/50 text-emerald-300 border border-emerald-800/60 shrink-0">
                        discovered
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-muted-foreground leading-snug break-words">
                    {spec.description}
                  </p>
                </div>

                <label className="inline-flex items-center space-x-1.5 shrink-0 cursor-pointer pt-0.5">
                  <input
                    type="checkbox"
                    checked={spec.enabled}
                    disabled={togglingSpecialist === spec.name || !ipcAvailable}
                    onChange={(e) => void handleToggleSpecialist(spec.name, e.target.checked)}
                    className="rounded border-border"
                  />
                  <span className="text-[11px] text-muted-foreground">
                    {spec.enabled ? 'Enabled' : 'Disabled'}
                  </span>
                </label>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 1B. LOCAL OFFLINE MODELS MARKETPLACE */}
      {section === 'models' && <ModelMarketplaceView compact={compact} />}
    </div>
  );
}
