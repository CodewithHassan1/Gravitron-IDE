import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useEditorStore } from '../../../stores/ide/editorStore';
import { useEditorLayoutStore } from '../../../stores/ide/editorLayoutStore';
import { EditorManager } from '../../../services/editor/EditorManager';
import { ModelManager } from '../../../services/editor/ModelManager';
import { ViewStateManager } from '../../../services/editor/ViewStateManager';
import { LanguageRegistry } from '../../../lib/editor/LanguageRegistry';
import { WorkspaceManager } from '../../../services/workspace/WorkspaceManager';
import { EditorPerformance } from '../../../services/editor/EditorPerformance';
import { NavigationEngine } from '../../../services/navigation/NavigationEngine';
import { useDebugStore } from '../../../stores/ide/debugStore';

interface TsReferenceItem {
  uri: string;
  filePath: string;
  line: number;
  column: number;
  isWriteAccess: boolean;
  preview: string;
}

interface TsRenameEditItem {
  uri: string;
  filePath: string;
  line: number;
  column: number;
  start: number;
  length: number;
  oldText: string;
  newText: string;
}

interface MonacoEditorProps {
  uri: string;
  tabId: string;
  groupId: string;
}

export function MonacoEditor({ uri, tabId, groupId }: MonacoEditorProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<any>(null);
  const currentUriRef = useRef<string | null>(null);
  const config = useEditorStore((state) => state.config);
  const updateTabDirtyState = useEditorLayoutStore((state) => state.updateTabDirtyState);
  const changeDisposableRef = useRef<any>(null);

  const [tsNotice, setTsNotice] = useState<string | null>(null);
  const [references, setReferences] = useState<TsReferenceItem[] | null>(null);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameNewName, setRenameNewName] = useState('');
  const [renamePos, setRenamePos] = useState<{ line: number; column: number } | null>(null);
  const [renamePreview, setRenamePreview] = useState<{
    displayName?: string;
    edits: TsRenameEditItem[];
  } | null>(null);
  const [renameBusy, setRenameBusy] = useState(false);

  const collectBufferOverrides = useCallback((): Record<string, string> => {
    const overrides: Record<string, string> = {};
    const curModel = editorRef.current?.getModel?.();
    if (curModel && typeof curModel.getValue === 'function') {
      overrides[uri.replace(/^\/+/, '')] = curModel.getValue();
    }
    return overrides;
  }, [uri]);

  const navigateToLocation = useCallback((relUri: string, line: number, column: number) => {
    const normalized = relUri.startsWith('/') ? relUri : `/${relUri}`;
    NavigationEngine.revealLine(normalized, line, column);
  }, []);

  const triggerGoToDefinition = useCallback(async () => {
    const ws = WorkspaceManager.getActiveWorkspaceId?.();
    const api = (window as any)?.agApi?.workspace;
    const pos = editorRef.current?.getPosition?.();
    if (!ws || !api?.tsDefinition || !pos) return;
    setTsNotice(null);
    try {
      const defs = await api.tsDefinition(ws, uri, pos.lineNumber, pos.column, collectBufferOverrides());
      if (Array.isArray(defs) && defs.length > 0) {
        navigateToLocation(defs[0].uri, defs[0].line, defs[0].column);
      } else {
        setTsNotice('No cross-file definition found for symbol at cursor.');
      }
    } catch (err: any) {
      setTsNotice(err?.message || 'Go to Definition failed.');
    }
  }, [uri, collectBufferOverrides, navigateToLocation]);

  const triggerFindReferences = useCallback(async () => {
    const ws = WorkspaceManager.getActiveWorkspaceId?.();
    const api = (window as any)?.agApi?.workspace;
    const pos = editorRef.current?.getPosition?.();
    if (!ws || !api?.tsReferences || !pos) return;
    setTsNotice(null);
    try {
      const refs = await api.tsReferences(ws, uri, pos.lineNumber, pos.column, collectBufferOverrides());
      if (Array.isArray(refs) && refs.length > 0) {
        setReferences(refs);
      } else {
        setReferences(null);
        setTsNotice('No cross-file references found for symbol at cursor.');
      }
    } catch (err: any) {
      setTsNotice(err?.message || 'Find References failed.');
    }
  }, [uri, collectBufferOverrides]);

  const triggerOpenRename = useCallback(() => {
    const pos = editorRef.current?.getPosition?.();
    const model = editorRef.current?.getModel?.();
    if (!pos || !model) return;
    const word = model.getWordAtPosition?.(pos)?.word || '';
    setRenamePos({ line: pos.lineNumber, column: pos.column });
    setRenameNewName(word);
    setRenamePreview(null);
    setTsNotice(null);
    setRenameOpen(true);
  }, []);

  const handlePreviewRename = async () => {
    const ws = WorkspaceManager.getActiveWorkspaceId?.();
    const api = (window as any)?.agApi?.workspace;
    if (!ws || !api?.tsRenamePreview || !renamePos) return;
    setRenameBusy(true);
    setTsNotice(null);
    try {
      const res = await api.tsRenamePreview(
        ws,
        uri,
        renamePos.line,
        renamePos.column,
        renameNewName.trim(),
        collectBufferOverrides()
      );
      if (!res?.canRename) {
        setTsNotice(res?.reason || 'Symbol cannot be renamed.');
        setRenamePreview(null);
      } else {
        setRenamePreview({ displayName: res.displayName, edits: res.edits || [] });
      }
    } catch (err: any) {
      setTsNotice(err?.message || 'Rename preview failed.');
    } finally {
      setRenameBusy(false);
    }
  };

  const handleConfirmRename = async () => {
    const ws = WorkspaceManager.getActiveWorkspaceId?.();
    const api = (window as any)?.agApi?.workspace;
    if (!ws || !api?.tsRenameApply || !renamePreview) return;
    setRenameBusy(true);
    setTsNotice(null);
    try {
      const res = await api.tsRenameApply(ws, renamePreview.edits);
      if (!res?.ok) {
        setTsNotice(res?.error || 'Rename apply failed.');
      } else {
        // Reload current buffer if modified on disk
        const curModel = editorRef.current?.getModel?.();
        if (curModel && api.readFile) {
          const fresh = await api.readFile(ws, uri.replace(/^\/+/, '')).catch(() => null);
          const freshText = typeof fresh === 'string' ? fresh : fresh?.payload;
          if (typeof freshText === 'string' && freshText !== curModel.getValue()) {
            curModel.setValue(freshText);
          }
        }
        setRenameOpen(false);
        setRenamePreview(null);
        setTsNotice(`Renamed symbol across ${res.filesModified?.length || 0} file(s).`);
        editorRef.current?.focus?.();
      }
    } catch (err: any) {
      setTsNotice(err?.message || 'Rename apply failed.');
    } finally {
      setRenameBusy(false);
    }
  };

  useEffect(() => {
    if (!containerRef.current) return;

    let mounted = true;

    const initEditor = async () => {
      EditorPerformance.markStart('editorInitialization');
      await EditorManager.initialize();
      if (!mounted) return;

      const languageId = LanguageRegistry.getLanguageByExtension(uri);

      let content = '';
      const nodeId = WorkspaceManager.resolvePath(uri);
      try {
        if (nodeId) {
          const buffer = await WorkspaceManager.contentManager.openFile(nodeId);
          content = buffer.content;
        } else {
          content = await WorkspaceManager.readFile(uri);
        }
      } catch (err) {
        content = '// File content not found';
      }

      if (!mounted) return;

      const editorOptions = {
        theme: config.theme,
        wordWrap: config.wordWrap,
        minimap: { enabled: config.minimap },
        fontSize: config.fontSize,
        tabSize: config.tabSize,
        renderWhitespace: config.renderWhitespace,
        bracketPairColorization: { enabled: config.bracketPairColorization },
        smoothScrolling: config.smoothScrolling,
        fontLigatures: config.fontLigatures,
        formatOnSave: config.formatOnSave,
        cursorBlinking: config.cursorBlinking || 'blink',
        cursorStyle: config.cursorStyle || 'line',
        lineNumbers: config.lineNumbers || 'on',
        glyphMargin: true,
        guides: config.guides || { indentation: true },
        scrollBeyondLastLine:
          config.scrollBeyondLastLine !== undefined ? config.scrollBeyondLastLine : true,
        autoClosingBrackets: config.autoClosingBrackets || 'languageDefined',
        autoIndent: config.autoIndent || 'full',
        stickyScroll: { enabled: config.stickyScrollEnabled || false },
        automaticLayout: true,
      };

      const editor = EditorManager.getOrCreateEditor(groupId, containerRef.current!, editorOptions);
      editorRef.current = editor;

      const model = ModelManager.getModel(uri, languageId, content);

      // Setup dirty state listener
      if (changeDisposableRef.current) {
        changeDisposableRef.current.dispose();
      }

      let initialVersionId = model.getAlternativeVersionId();
      changeDisposableRef.current = model.onDidChangeContent(() => {
        const isDirty = initialVersionId !== model.getAlternativeVersionId();
        updateTabDirtyState(groupId, tabId, isDirty);

        if (nodeId) {
          WorkspaceManager.contentManager.updateContent(nodeId, model.getValue());
        }
      });

      // Listen for save events to reset dirty tracking
      const onSaveListener = WorkspaceManager.onEvent('FileSaved' as any, (event: any) => {
        if (event.payload?.path === uri) {
          initialVersionId = model.getAlternativeVersionId();
          updateTabDirtyState(groupId, tabId, false);
        }
      });

      // Save view state of previous model if swapping
      if (currentUriRef.current && currentUriRef.current !== uri) {
        ViewStateManager.saveViewState(currentUriRef.current, editor);
      }

      EditorPerformance.markStart('editorSetModel');
      editor.setModel(model);
      ViewStateManager.restoreViewState(uri, editor);

      const mouseDisposable = editor.onMouseDown((e: any) => {
        // Click on glyph margin (type 2 in Monaco MouseTargetType) toggles a debugger breakpoint
        if (e.target?.type === 2 && e.target?.position?.lineNumber) {
          void useDebugStore.getState().toggleBreakpoint(uri, e.target.position.lineNumber);
        }
      });

      const keyDisposable = editor.onKeyDown?.((e: any) => {
        if (!/\.(ts|tsx|js|jsx)$/i.test(uri)) return;
        const browserKey = e?.browserEvent?.key;
        if (browserKey === 'F12' && !e.shiftKey && !e.ctrlKey && !e.altKey) {
          e.preventDefault();
          e.stopPropagation();
          void triggerGoToDefinition();
        } else if (browserKey === 'F12' && e.shiftKey && !e.ctrlKey && !e.altKey) {
          e.preventDefault();
          e.stopPropagation();
          void triggerFindReferences();
        } else if (browserKey === 'F2' && !e.shiftKey && !e.ctrlKey && !e.altKey) {
          e.preventDefault();
          e.stopPropagation();
          triggerOpenRename();
        }
      });
      editor.focus();
      currentUriRef.current = uri;
      EditorPerformance.markEnd('editorSetModel');
      EditorPerformance.markEnd('editorInitialization', true);

      return () => {
        if (onSaveListener) {
          onSaveListener();
        }
        mouseDisposable?.dispose?.();
        keyDisposable?.dispose?.();
      };
    };

    let cleanup: any;
    initEditor().then((res) => (cleanup = res));

    return () => {
      mounted = false;
      if (changeDisposableRef.current) {
        changeDisposableRef.current.dispose();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uri, groupId, tabId, updateTabDirtyState]); // We explicitly don't include config dependencies here

  // Sync config changes dynamically without recreating editor
  useEffect(() => {
    if (editorRef.current) {
      editorRef.current.updateOptions({
        theme: config.theme,
        wordWrap: config.wordWrap,
        minimap: { enabled: config.minimap },
        fontSize: config.fontSize,
        tabSize: config.tabSize,
        renderWhitespace: config.renderWhitespace,
        bracketPairColorization: { enabled: config.bracketPairColorization },
        smoothScrolling: config.smoothScrolling,
        fontLigatures: config.fontLigatures,
        formatOnSave: config.formatOnSave,
        cursorBlinking: config.cursorBlinking || 'blink',
        cursorStyle: config.cursorStyle || 'line',
        lineNumbers: config.lineNumbers || 'on',
        glyphMargin: true,
        guides: config.guides || { indentation: true },
        scrollBeyondLastLine:
          config.scrollBeyondLastLine !== undefined ? config.scrollBeyondLastLine : true,
        autoClosingBrackets: config.autoClosingBrackets || 'languageDefined',
        autoIndent: config.autoIndent || 'full',
        stickyScroll: { enabled: config.stickyScrollEnabled || false },
      });
    }
  }, [config]);

  // Handle group unmount completely
  useEffect(() => {
    return () => {
      // When the component representing the editor unmounts (e.g. group closed), we destroy it.
      if (editorRef.current && currentUriRef.current) {
        ViewStateManager.saveViewState(currentUriRef.current, editorRef.current);
      }
      EditorManager.disposeEditorGroup(groupId);
    };
  }, [groupId]);

  // Bind cross-file TypeScript keyboard shortcuts (F12, Shift+F12, F2) on the editor container
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !/\.(ts|tsx|js|jsx)$/i.test(uri)) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'F12' && !e.shiftKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        void triggerGoToDefinition();
      } else if (e.key === 'F12' && e.shiftKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        void triggerFindReferences();
      } else if (e.key === 'F2' && !e.shiftKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        triggerOpenRename();
      }
    };
    el.addEventListener('keydown', onKeyDown, true);
    return () => el.removeEventListener('keydown', onKeyDown, true);
  }, [uri, triggerGoToDefinition, triggerFindReferences, triggerOpenRename]);

  return (
    <div className="relative w-full h-full flex flex-col">
      <div ref={containerRef} className="flex-1 w-full h-full min-h-0" />

      {tsNotice && (
        <div
          data-testid="ts-editor-notice"
          className="absolute top-2 right-3 z-30 px-3 py-1.5 rounded bg-zinc-900/95 border border-zinc-700 text-xs text-zinc-200 shadow-lg flex items-center gap-2"
        >
          <span>{tsNotice}</span>
          <button type="button" onClick={() => setTsNotice(null)} className="text-zinc-400 hover:text-white">
            ✕
          </button>
        </div>
      )}

      {renameOpen && (
        <div
          data-testid="ts-rename-modal"
          className="absolute top-10 right-3 z-40 w-96 rounded-lg bg-[#161619] border border-zinc-700 shadow-2xl p-3 text-xs text-zinc-200 space-y-2"
        >
          <div className="flex items-center justify-between">
            <span className="font-semibold">Rename Symbol (Cross-File)</span>
            <button
              type="button"
              onClick={() => {
                setRenameOpen(false);
                setRenamePreview(null);
                editorRef.current?.focus?.();
              }}
              className="text-zinc-400 hover:text-white"
            >
              ✕
            </button>
          </div>
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              data-testid="ts-rename-input"
              value={renameNewName}
              onChange={(e) => setRenameNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handlePreviewRename();
                if (e.key === 'Escape') setRenameOpen(false);
              }}
              className="flex-1 px-2 py-1 rounded bg-zinc-900 border border-zinc-700 font-mono text-xs text-zinc-100 outline-none focus:border-[#00f0ff]"
              autoFocus
            />
            <button
              type="button"
              disabled={renameBusy}
              data-testid="ts-rename-preview-btn"
              onClick={() => void handlePreviewRename()}
              className="px-2.5 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-100 font-medium"
            >
              Preview
            </button>
          </div>
          {renamePreview && (
            <div data-testid="ts-rename-preview-list" className="space-y-1.5">
              <div className="text-[11px] text-amber-300">
                Preview ({renamePreview.edits.length} edit(s) across{' '}
                {new Set(renamePreview.edits.map((e) => e.uri)).size} file(s) — no files modified yet):
              </div>
              <div className="max-h-36 overflow-y-auto space-y-1 font-mono text-[10px] bg-zinc-950 p-1.5 rounded border border-zinc-800">
                {renamePreview.edits.map((e, i) => (
                  <div key={i} className="truncate">
                    {e.uri}:{e.line}:{e.column} — {e.oldText} → {e.newText}
                  </div>
                ))}
              </div>
              <div className="flex justify-end gap-1.5">
                <button
                  type="button"
                  onClick={() => setRenamePreview(null)}
                  className="px-2 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={renameBusy}
                  data-testid="ts-rename-confirm-btn"
                  onClick={() => void handleConfirmRename()}
                  className="px-2.5 py-1 rounded bg-[#0055ff] hover:bg-[#1a66ff] text-white font-medium"
                >
                  Confirm Rename
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {references && (
        <div
          data-testid="ts-references-panel"
          className="h-44 border-t border-border bg-[#121215] flex flex-col text-xs shrink-0"
        >
          <div className="px-3 py-1.5 border-b border-border flex items-center justify-between text-[11px] text-zinc-300">
            <span className="font-semibold">
              Cross-File References ({references.length})
            </span>
            <button
              type="button"
              onClick={() => setReferences(null)}
              className="text-zinc-400 hover:text-white"
            >
              ✕
            </button>
          </div>
          <div className="flex-1 overflow-y-auto divide-y divide-border/40">
            {references.map((ref, idx) => (
              <button
                key={idx}
                type="button"
                onClick={() => navigateToLocation(ref.uri, ref.line, ref.column)}
                className="w-full text-left px-3 py-1 hover:bg-muted/50 flex items-center justify-between gap-2 font-mono text-[11px]"
              >
                <span className="text-sky-300 shrink-0">
                  {ref.uri}:{ref.line}:{ref.column}
                </span>
                <span className="text-zinc-400 truncate flex-1">{ref.preview}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
