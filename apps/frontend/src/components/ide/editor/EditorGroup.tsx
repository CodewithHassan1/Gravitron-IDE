import React, { useEffect, useState } from 'react';
import { EditorGroup as EditorGroupType } from '../../../stores/ide/editorLayoutStore';
import { EditorTabs } from './EditorTabs';
import { MonacoEditor } from './MonacoEditor';
import { Breadcrumbs } from './Breadcrumbs';
import { MarkdownPreview } from './MarkdownPreview';
import { VirtualDocumentProvider } from '../../../services/editor/VirtualDocumentProvider';
import { ModelManager } from '../../../services/editor/ModelManager';
import { WorkspaceManager } from '../../../services/workspace/WorkspaceManager';

interface EditorGroupProps {
  group: EditorGroupType;
}

export function EditorGroup({ group }: EditorGroupProps) {
  const activeTab = group.tabs.find((t) => t.id === group.activeTabId);
  const [markdownPreviewMode, setMarkdownPreviewMode] = useState(false);
  const [markdownSource, setMarkdownSource] = useState('');

  const isMarkdownTab = Boolean(
    activeTab && /\.(md|markdown|mdx)$/i.test(activeTab.path || '')
  );

  useEffect(() => {
    setMarkdownPreviewMode(false);
  }, [activeTab?.id]);

  useEffect(() => {
    if (!markdownPreviewMode || !activeTab) return;
    let cancelled = false;
    const loadSource = async () => {
      try {
        const model = ModelManager.getModel(activeTab.path);
        if (model) {
          if (!cancelled) setMarkdownSource(model.getValue());
          return;
        }
      } catch {
        // fall through to disk read
      }
      try {
        const activeWs = WorkspaceManager.getActiveWorkspaceId?.();
        const readApi = (window as any)?.agApi?.workspace?.readFile;
        if (activeWs && readApi) {
          const res = await readApi(activeWs, activeTab.path.replace(/^\/+/, ''));
          const text = typeof res === 'string' ? res : String(res?.payload ?? '');
          if (!cancelled) setMarkdownSource(text);
        }
      } catch {
        if (!cancelled) setMarkdownSource('');
      }
    };
    void loadSource();
    return () => {
      cancelled = true;
    };
  }, [markdownPreviewMode, activeTab]);

  const renderContent = () => {
    if (!activeTab) {
      return <div className="w-full h-full bg-background" />;
    }

    if (VirtualDocumentProvider.isVirtualDocument(activeTab.path)) {
      const doc = VirtualDocumentProvider.getDocument(activeTab.path);
      if (doc) {
        const VirtualComponent = doc.component;
        return <VirtualComponent uri={activeTab.path} />;
      }
    }

    if (isMarkdownTab && markdownPreviewMode) {
      return <MarkdownPreview content={markdownSource} />;
    }

    return <MonacoEditor uri={activeTab.path} tabId={activeTab.id} groupId={group.id} />;
  };

  return (
    <div className="flex-1 flex flex-col min-w-0 min-h-0 border-r border-ide-border last:border-r-0">
      <EditorTabs group={group} />
      {activeTab && (
        <div className="flex items-center justify-between border-b border-ide-border pr-2">
          <div className="min-w-0 flex-1">
            <Breadcrumbs path={activeTab.path} />
          </div>
          {isMarkdownTab && (
            <button
              type="button"
              data-testid="markdown-preview-toggle"
              aria-pressed={markdownPreviewMode}
              onClick={() => setMarkdownPreviewMode((prev) => !prev)}
              className="px-2 py-0.5 rounded-pill text-[11px] font-medium border border-ide-border bg-white/5 hover:bg-white/10 text-ide-foreground shrink-0"
            >
              {markdownPreviewMode ? 'Edit Source' : 'Preview Markdown'}
            </button>
          )}
        </div>
      )}
      <div className="flex-1 relative overflow-hidden">{renderContent()}</div>
    </div>
  );
}
