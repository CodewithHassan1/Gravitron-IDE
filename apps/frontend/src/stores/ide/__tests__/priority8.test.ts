import { describe, it, expect, beforeEach } from 'vitest';
import { useAgentStore } from '../../useAgentStore';
import {
  useIdePreferencesStore,
  DEFAULT_IDE_PREFERENCES,
  normalizeDomainRule,
} from '../idePreferencesStore';

describe('Priority 8 — Agent Message Queue & IDE Preferences', () => {
  beforeEach(() => {
    useAgentStore.getState().clearMessageQueue();
    useIdePreferencesStore.setState({
      preferences: { ...DEFAULT_IDE_PREFERENCES },
    });
  });

  it('Phase 2: supports enqueue, edit, reorder, remove, idempotent claim, and combined batching', () => {
    const store = useAgentStore.getState();
    const m1 = store.enqueueMessage('First follow-up');
    const m2 = store.enqueueMessage('Second follow-up');
    const m3 = store.enqueueMessage('Third follow-up');
    expect(m1 && m2 && m3).toBeTruthy();
    expect(useAgentStore.getState().queuedMessages).toHaveLength(3);

    // Edit second item
    useAgentStore.getState().editQueuedMessage(m2!.id, 'Second follow-up edited');
    expect(useAgentStore.getState().queuedMessages[1].content).toBe('Second follow-up edited');

    // Reorder: move third item up
    useAgentStore.getState().moveQueuedMessage(m3!.id, 'up');
    expect(useAgentStore.getState().queuedMessages[1].id).toBe(m3!.id);

    // Remove second item (m3)
    useAgentStore.getState().removeQueuedMessage(m3!.id);
    expect(useAgentStore.getState().queuedMessages).toHaveLength(2);

    // Claim one by one atomically (idempotent — refuses second claim while first is still 'sending')
    const firstClaim = useAgentStore.getState().claimNextQueuedMessage(undefined, false);
    expect(firstClaim).toBeTruthy();
    expect(firstClaim?.id).toBe(m1!.id);
    expect(useAgentStore.getState().queuedMessages[0].status).toBe('sending');

    // Concurrent claim while 'sending' must return null (prevents duplicate delivery)
    expect(useAgentStore.getState().claimNextQueuedMessage(undefined, false)).toBeNull();

    // Mark first sent -> next queued item is now claimable
    useAgentStore.getState().markQueuedMessageStatus(m1!.id, 'sent');
    const secondClaim = useAgentStore.getState().claimNextQueuedMessage(undefined, false);
    expect(secondClaim).toBeTruthy();
    expect(secondClaim?.id).toBe(m2!.id);

    // Mark second sent -> nothing left to claim
    useAgentStore.getState().markQueuedMessageStatus(m2!.id, 'sent');
    const thirdClaim = useAgentStore.getState().claimNextQueuedMessage(undefined, false);
    expect(thirdClaim).toBeNull();

    // Combine all mode
    useAgentStore.getState().clearMessageQueue();
    useAgentStore.getState().enqueueMessage('Part A');
    useAgentStore.getState().enqueueMessage('Part B');
    const combined = useAgentStore.getState().claimNextQueuedMessage(undefined, true);
    expect(combined).toBeTruthy();
    expect(combined?.content).toContain('Part A');
    expect(combined?.content).toContain('Part B');
  });

  it('Phases 1/3/4/5/6: validates domain rules, clamps sound volume, and persists preferences', () => {
    expect(normalizeDomainRule('https://Docs.GitHub.com/en/actions')).toBe('docs.github.com');
    expect(normalizeDomainRule('not a valid domain!!')).toBeNull();

    const store = useIdePreferencesStore.getState();
    store.updatePreferences({
      sendShortcut: 'ctrl_enter',
      conversationDensity: 'compact',
      conversationWidth: 'wide',
      screenReaderMode: true,
      soundEnabled: true,
      soundVolume: 150,
      orchestratorModel: 'gemini-3.5-flash-lite',
      executorModel: 'gemini-3.5-flash',
      browserJsPolicy: 'disabled',
    });
    store.addDomainRule('networkAllowRules', 'https://api.github.com/repos');
    store.addDomainRule('networkDenyRules', 'internal.local');

    const updated = useIdePreferencesStore.getState().preferences;
    expect(updated.sendShortcut).toBe('ctrl_enter');
    expect(updated.conversationDensity).toBe('compact');
    expect(updated.conversationWidth).toBe('wide');
    expect(updated.screenReaderMode).toBe(true);
    expect(updated.soundEnabled).toBe(true);
    expect(updated.soundVolume).toBe(100);
    expect(updated.orchestratorModel).toBe('gemini-3.5-flash-lite');
    expect(updated.executorModel).toBe('gemini-3.5-flash');
    expect(updated.browserJsPolicy).toBe('disabled');
    expect(updated.networkAllowRules).toContain('api.github.com');
    expect(updated.networkDenyRules).toContain('internal.local');
  });
});
