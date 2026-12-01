import { create } from 'zustand';

export interface DebugVariable {
  name: string;
  value: string;
  type: string;
  objectId?: string;
}

export interface DebugScope {
  name: string;
  type: string;
  objectId?: string;
  variables: DebugVariable[];
}

export interface DebugCallFrame {
  callFrameId: string;
  functionName: string;
  filePath: string;
  line: number;
  column: number;
  scopes: DebugScope[];
}

export interface DebugWatchItem {
  id: string;
  expression: string;
  value?: string;
  type?: string;
  error?: string;
}

export interface DebugConsoleEntry {
  kind: 'stdout' | 'stderr' | 'exception' | 'eval';
  text: string;
}

interface DebugState {
  status: 'idle' | 'starting' | 'running' | 'paused' | 'stopped';
  sessionId: string | null;
  entryFile: string;
  stopOnEntry: boolean;
  breakpoints: Record<string, number[]>;
  verifiedBreakpoints: Record<string, { line: number; verified: boolean }[]>;
  callFrames: DebugCallFrame[];
  selectedFrameIndex: number;
  watches: DebugWatchItem[];
  consoleOutput: DebugConsoleEntry[];
  error: string | null;
  setEntryFile: (file: string) => void;
  setStopOnEntry: (v: boolean) => void;
  toggleBreakpoint: (filePath: string, line: number) => Promise<void>;
  removeBreakpoint: (filePath: string, line: number) => Promise<void>;
  setSelectedFrameIndex: (idx: number) => void;
  addWatch: (expression: string) => Promise<void>;
  removeWatch: (id: string) => void;
  refreshWatches: () => Promise<void>;
  appendConsole: (entry: DebugConsoleEntry) => void;
  clearConsole: () => void;
  applyEvent: (ev: any) => void;
  resetSession: () => void;
}

export const useDebugStore = create<DebugState>((set, get) => ({
  status: 'idle',
  sessionId: null,
  entryFile: 'index.js',
  stopOnEntry: false,
  breakpoints: {},
  verifiedBreakpoints: {},
  callFrames: [],
  selectedFrameIndex: 0,
  watches: [],
  consoleOutput: [],
  error: null,

  setEntryFile: (entryFile) => set({ entryFile }),
  setStopOnEntry: (stopOnEntry) => set({ stopOnEntry }),
  setSelectedFrameIndex: (selectedFrameIndex) => set({ selectedFrameIndex }),

  toggleBreakpoint: async (filePath, line) => {
    const cur = get().breakpoints[filePath] || [];
    const exists = cur.includes(line);
    const next = exists ? cur.filter((l) => l !== line) : [...cur, line].sort((a, b) => a - b);
    set((s) => ({ breakpoints: { ...s.breakpoints, [filePath]: next } }));
    const debugApi = typeof window !== 'undefined' ? (window as any).agApi?.debug : null;
    if (debugApi?.setBreakpoints) {
      try {
        const res = await debugApi.setBreakpoints(filePath, next);
        if (Array.isArray(res?.breakpoints)) {
          set((s) => ({
            verifiedBreakpoints: {
              ...s.verifiedBreakpoints,
              [filePath]: res.breakpoints.map((b: any) => ({ line: b.line, verified: b.verified })),
            },
          }));
        }
      } catch {
        // ignore pre-session sync failure
      }
    }
  },

  removeBreakpoint: async (filePath, line) => {
    const cur = get().breakpoints[filePath] || [];
    const next = cur.filter((l) => l !== line);
    set((s) => ({ breakpoints: { ...s.breakpoints, [filePath]: next } }));
    const debugApi = typeof window !== 'undefined' ? (window as any).agApi?.debug : null;
    if (debugApi?.setBreakpoints) {
      await debugApi.setBreakpoints(filePath, next).catch(() => {});
    }
  },

  addWatch: async (expression) => {
    const trimmed = expression.trim();
    if (!trimmed) return;
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    set((s) => ({ watches: [...s.watches, { id, expression: trimmed }] }));
    await get().refreshWatches();
  },

  removeWatch: (id) => set((s) => ({ watches: s.watches.filter((w) => w.id !== id) })),

  refreshWatches: async () => {
    const { status, watches, callFrames, selectedFrameIndex } = get();
    const debugApi = typeof window !== 'undefined' ? (window as any).agApi?.debug : null;
    if (!debugApi?.evaluate || (status !== 'paused' && status !== 'running')) return;
    const frameId = callFrames[selectedFrameIndex]?.callFrameId;
    const updated = await Promise.all(
      watches.map(async (w) => {
        try {
          const res = await debugApi.evaluate(w.expression, frameId);
          return { ...w, value: res.value, type: res.type, error: undefined };
        } catch (err: any) {
          return { ...w, error: err?.message || 'Error', value: undefined };
        }
      })
    );
    set({ watches: updated });
  },

  appendConsole: (entry) =>
    set((s) => ({ consoleOutput: [...s.consoleOutput.slice(-299), entry] })),

  clearConsole: () => set({ consoleOutput: [] }),

  applyEvent: (ev) => {
    if (!ev?.type) return;
    if (ev.type === 'started') {
      set({ status: 'running', sessionId: ev.sessionId || null, error: null, callFrames: [] });
    } else if (ev.type === 'paused') {
      set({
        status: 'paused',
        callFrames: Array.isArray(ev.callFrames) ? ev.callFrames : [],
        selectedFrameIndex: 0,
      });
      void get().refreshWatches();
    } else if (ev.type === 'resumed') {
      set({ status: 'running', callFrames: [] });
    } else if (ev.type === 'stopped' || ev.type === 'exited') {
      set({ status: 'stopped', callFrames: [] });
    } else if (ev.type === 'output' && ev.text) {
      get().appendConsole({ kind: ev.category === 'stderr' ? 'stderr' : 'stdout', text: ev.text });
    } else if (ev.type === 'exception' && ev.text) {
      get().appendConsole({ kind: 'exception', text: ev.text });
    }
  },

  resetSession: () =>
    set({
      status: 'idle',
      sessionId: null,
      callFrames: [],
      selectedFrameIndex: 0,
      error: null,
    }),
}));
