import { create } from 'zustand';

const STORAGE_KEY = 'ag_ide_preferences_v1';

export type QueueDeliveryMode = 'auto' | 'manual';
export type QueueCombineMode = 'individual' | 'combined';
export type SendShortcutMode = 'enter' | 'ctrl_enter';
export type ConversationDensity = 'compact' | 'balanced' | 'detailed';
export type ConversationWidth = 'narrow' | 'standard' | 'wide' | 'full';
export type BrowserJsPolicy = 'disabled' | 'ask' | 'allowed';
export type AgentSoundEvent = 'complete' | 'error' | 'approval' | 'test';

export interface IdePreferences {
  // Input Box
  queueDeliveryMode: QueueDeliveryMode;
  queueCombineMode: QueueCombineMode;
  sendShortcut: SendShortcutMode;
  // Appearance
  conversationDensity: ConversationDensity;
  conversationWidth: ConversationWidth;
  screenReaderMode: boolean;
  // Sound Notifications
  soundEnabled: boolean;
  soundVolume: number; // 0-100
  // Models & Usage (Orchestrator vs Executor)
  orchestratorModel: string;
  executorModel: string;
  // Browser Subagent Policy
  browserJsPolicy: BrowserJsPolicy;
  browserAllowedDomains: string[];
  browserDeniedDomains: string[];
  // Global Network Access Rules (persisted preference synced with policy)
  networkAllowRules: string[];
  networkDenyRules: string[];
}

export const DEFAULT_IDE_PREFERENCES: IdePreferences = {
  queueDeliveryMode: 'auto',
  queueCombineMode: 'individual',
  sendShortcut: 'enter',
  conversationDensity: 'balanced',
  conversationWidth: 'standard',
  screenReaderMode: false,
  soundEnabled: false,
  soundVolume: 60,
  orchestratorModel: '',
  executorModel: '',
  browserJsPolicy: 'ask',
  browserAllowedDomains: [],
  browserDeniedDomains: [],
  networkAllowRules: [],
  networkDenyRules: [],
};

let lastSoundPlayedAt = 0;

/**
 * Plays a subtle, original Web Audio tone locally (zero remote audio, debounced).
 */
export function playAgentSound(event: AgentSoundEvent, volumePercent: number): boolean {
  if (typeof window === 'undefined') return false;
  const now = Date.now();
  if (event !== 'test' && now - lastSoundPlayedAt < 1200) {
    return false; // Prevent overlapping rapid sounds
  }
  const AudioCtx = (window as any).AudioContext || (window as any).webkitAudioContext;
  if (!AudioCtx) return false;
  try {
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const vol = Math.max(0, Math.min(1, volumePercent / 100)) * 0.15;
    osc.type = event === 'error' ? 'triangle' : 'sine';
    osc.frequency.value =
      event === 'complete' ? 660 : event === 'approval' ? 520 : event === 'error' ? 310 : 580;
    gain.gain.setValueAtTime(vol, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.18);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.19);
    lastSoundPlayedAt = now;
    setTimeout(() => {
      void ctx.close?.();
    }, 300);
    return true;
  } catch {
    return false;
  }
}

export function normalizeDomainRule(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || /\s/.test(trimmed)) return null;
  try {
    const urlStr = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const u = new URL(urlStr);
    if (!u.hostname || u.hostname.length > 253) return null;
    return u.hostname;
  } catch {
    return null;
  }
}

function loadPreferences(): IdePreferences {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') {
    return { ...DEFAULT_IDE_PREFERENCES };
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_IDE_PREFERENCES };
    const parsed = JSON.parse(raw);
    return {
      ...DEFAULT_IDE_PREFERENCES,
      ...parsed,
      soundVolume: Math.max(0, Math.min(100, Number(parsed?.soundVolume ?? 60))),
      browserAllowedDomains: Array.isArray(parsed?.browserAllowedDomains) ? parsed.browserAllowedDomains : [],
      browserDeniedDomains: Array.isArray(parsed?.browserDeniedDomains) ? parsed.browserDeniedDomains : [],
      networkAllowRules: Array.isArray(parsed?.networkAllowRules) ? parsed.networkAllowRules : [],
      networkDenyRules: Array.isArray(parsed?.networkDenyRules) ? parsed.networkDenyRules : [],
    };
  } catch {
    return { ...DEFAULT_IDE_PREFERENCES };
  }
}

function savePreferences(prefs: IdePreferences): void {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
}

interface IdePreferencesStore {
  preferences: IdePreferences;
  updatePreferences: (patch: Partial<IdePreferences>) => void;
  addDomainRule: (
    bucket: 'networkAllowRules' | 'networkDenyRules' | 'browserAllowedDomains' | 'browserDeniedDomains',
    rawRule: string
  ) => { ok: boolean; normalized?: string; error?: string };
  removeDomainRule: (
    bucket: 'networkAllowRules' | 'networkDenyRules' | 'browserAllowedDomains' | 'browserDeniedDomains',
    rule: string
  ) => void;
  triggerSound: (event: AgentSoundEvent) => boolean;
}

export const useIdePreferencesStore = create<IdePreferencesStore>((set, get) => ({
  preferences: loadPreferences(),

  updatePreferences: (patch) => {
    const next: IdePreferences = {
      ...get().preferences,
      ...patch,
      soundVolume:
        patch.soundVolume !== undefined
          ? Math.max(0, Math.min(100, Number(patch.soundVolume)))
          : get().preferences.soundVolume,
    };
    savePreferences(next);
    set({ preferences: next });
  },

  addDomainRule: (bucket, rawRule) => {
    const normalized = normalizeDomainRule(rawRule);
    if (!normalized) {
      return { ok: false, error: 'Enter a valid hostname or URL (e.g. api.github.com).' };
    }
    const current = get().preferences[bucket];
    if (current.includes(normalized)) {
      return { ok: true, normalized };
    }
    const next: IdePreferences = {
      ...get().preferences,
      [bucket]: [...current, normalized],
    };
    savePreferences(next);
    set({ preferences: next });
    return { ok: true, normalized };
  },

  removeDomainRule: (bucket, rule) => {
    const next: IdePreferences = {
      ...get().preferences,
      [bucket]: get().preferences[bucket].filter((r) => r !== rule),
    };
    savePreferences(next);
    set({ preferences: next });
  },

  triggerSound: (event) => {
    const { soundEnabled, soundVolume } = get().preferences;
    if (event !== 'test' && !soundEnabled) return false;
    return playAgentSound(event, soundVolume);
  },
}));
