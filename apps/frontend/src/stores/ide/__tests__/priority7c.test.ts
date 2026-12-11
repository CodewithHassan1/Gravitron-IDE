import { describe, it, expect, beforeEach } from 'vitest';
import { useAgentStore } from '../../useAgentStore';
import { computeInlineLineDiff, isSafeLinkUrl } from '../../../lib/editor/diffAndMarkdownUtils';
import { useNotificationPreferencesStore } from '../notificationPreferencesStore';

describe('Priority 7C Frontend — Compaction, Side Questions, Inline Diff, Safe Markdown & Notifications', () => {
  beforeEach(() => {
    useAgentStore.getState().clear();
    useNotificationPreferencesStore.getState().clearHistory();
  });

  it('Part D: compactConversation preserves original history and side questions do not mutate main task', () => {
    const store = useAgentStore.getState();
    store.createNewConversation('D:\\ws-compact');
    store.addUserMessage('Build the authentication service');
    store.addUserMessage('Add token refresh and tests');

    const summary = store.compactConversation();
    expect(summary).not.toBeNull();
    expect(summary?.originalMessageCount).toBe(2);
    expect(summary?.objective).toContain('Build the authentication service');
    // Full original history preserved intact
    expect(useAgentStore.getState().displayMessages).toHaveLength(2);

    // Side question must NOT mutate displayMessages or compactedSummary
    useAgentStore.getState().recordSideQuestion('What port does Auth use?', 'Port 3001');
    expect(useAgentStore.getState().sideQuestionEntries).toHaveLength(1);
    expect(useAgentStore.getState().displayMessages).toHaveLength(2);
    expect(useAgentStore.getState().compactedSummary?.objective).toBe(summary?.objective);
  });

  it('Part F: computeInlineLineDiff highlights exact word/character spans including Unicode, and isSafeLinkUrl blocks unsafe protocols', () => {
    const diff = computeInlineLineDiff('const price = "€10";', 'const price = "€25";');
    expect(diff.oldSegments.find((s) => s.changed)?.text).toBe('10');
    expect(diff.newSegments.find((s) => s.changed)?.text).toBe('25');

    expect(isSafeLinkUrl('https://gravitron.dev/docs')).toBe(true);
    expect(isSafeLinkUrl('./README.md')).toBe(true);
    expect(isSafeLinkUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeLinkUrl('file:///C:/Windows/win.ini')).toBe(false);
    expect(isSafeLinkUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
  });

  it('Part G: notification preferences respect toggles, deduplicate eventKeys, and never suppress approvalRequired', () => {
    const notif = useNotificationPreferencesStore.getState();
    notif.setPreference('agentTaskComplete', false);

    // Disabled category is suppressed
    expect(
      useNotificationPreferencesStore.getState().notify({
        eventKey: 'task-done-1',
        category: 'agentTaskComplete',
        title: 'Done',
        message: 'Task complete',
      })
    ).toBe(false);

    // Security-critical approvalRequired is NEVER suppressed and deduplicates by eventKey
    expect(
      useNotificationPreferencesStore.getState().notify({
        eventKey: 'approval-1',
        category: 'approvalRequired',
        title: 'Approval Required',
        message: 'Approve write_file',
      })
    ).toBe(true);
    expect(
      useNotificationPreferencesStore.getState().notify({
        eventKey: 'approval-1',
        category: 'approvalRequired',
        title: 'Approval Required',
        message: 'Duplicate event',
      })
    ).toBe(false);
    expect(useNotificationPreferencesStore.getState().history).toHaveLength(1);
  });
});
