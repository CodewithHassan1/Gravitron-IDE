import { create } from 'zustand';

const STORAGE_KEY = 'ag_notification_preferences_v1';

export type NotificationCategory =
  | 'agentTaskComplete'
  | 'agentTaskFailed'
  | 'approvalRequired'
  | 'providerAuthOrQuota'
  | 'backgroundTaskStatus';

export interface NotificationPreferences {
  agentTaskComplete: boolean;
  agentTaskFailed: boolean;
  /** Security-critical approvals can NEVER be suppressed */
  approvalRequired: true;
  providerAuthOrQuota: boolean;
  backgroundTaskStatus: boolean;
}

export interface NotificationHistoryItem {
  id: string;
  eventKey: string;
  category: NotificationCategory;
  title: string;
  message: string;
  timestamp: number;
  read: boolean;
}

const DEFAULT_PREFERENCES: NotificationPreferences = {
  agentTaskComplete: true,
  agentTaskFailed: true,
  approvalRequired: true,
  providerAuthOrQuota: true,
  backgroundTaskStatus: true,
};

function loadPreferences(): NotificationPreferences {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') {
    return { ...DEFAULT_PREFERENCES };
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PREFERENCES };
    const parsed = JSON.parse(raw);
    return {
      agentTaskComplete: parsed?.agentTaskComplete ?? true,
      agentTaskFailed: parsed?.agentTaskFailed ?? true,
      approvalRequired: true, // Always enforced
      providerAuthOrQuota: parsed?.providerAuthOrQuota ?? true,
      backgroundTaskStatus: parsed?.backgroundTaskStatus ?? true,
    };
  } catch {
    return { ...DEFAULT_PREFERENCES };
  }
}

function savePreferences(prefs: NotificationPreferences): void {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...prefs, approvalRequired: true }));
  } catch {
    // ignore storage quota errors
  }
}

interface NotificationPreferencesState {
  preferences: NotificationPreferences;
  history: NotificationHistoryItem[];
  setPreference: (
    category: Exclude<NotificationCategory, 'approvalRequired'>,
    enabled: boolean
  ) => void;
  notify: (params: {
    eventKey: string;
    category: NotificationCategory;
    title: string;
    message: string;
  }) => boolean;
  markAllRead: () => void;
  clearHistory: () => void;
}

export const useNotificationPreferencesStore = create<NotificationPreferencesState>((set, get) => ({
  preferences: loadPreferences(),
  history: [],

  setPreference: (category, enabled) => {
    const next: NotificationPreferences = {
      ...get().preferences,
      [category]: Boolean(enabled),
      approvalRequired: true, // Security-critical approvals cannot be suppressed
    };
    savePreferences(next);
    set({ preferences: next });
  },

  notify: ({ eventKey, category, title, message }) => {
    const { preferences, history } = get();
    // Never suppress security-critical approval requests
    const allowed = category === 'approvalRequired' ? true : Boolean(preferences[category]);
    if (!allowed) return false;

    // Deduplicate identical eventKey
    if (history.some((h) => h.eventKey === eventKey)) {
      return false;
    }

    const entry: NotificationHistoryItem = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      eventKey,
      category,
      title,
      message,
      timestamp: Date.now(),
      read: false,
    };
    set({ history: [entry, ...history].slice(0, 50) });
    return true;
  },

  markAllRead: () =>
    set((s) => ({ history: s.history.map((h) => ({ ...h, read: true })) })),

  clearHistory: () => set({ history: [] }),
}));
