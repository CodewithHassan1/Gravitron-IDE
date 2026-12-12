'use client';

import React, { useState } from 'react';
import { useSearchStore } from '../../../stores/ide/searchStore';
import { WorkspaceManager } from '../../../services/workspace/WorkspaceManager';
import { NavigationEngine } from '../../../services/navigation/NavigationEngine';
import { useEditorLayoutStore } from '../../../stores/ide/editorLayoutStore';
import { ReplaceAll } from 'lucide-react';

export function ReplacePanel() {
  const { query, replace, setReplace, results, setResults, caseSensitive, wholeWord, regex } =
    useSearchStore();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  const uniqueFiles = Array.from(new Set((results || []).map((r: any) => r.path).filter(Boolean)));

  const handleReplaceAll = async () => {
    if (!query || uniqueFiles.length === 0) return;
    setBusy(true);
    setStatus(null);
    try {
      const dirtyPaths = new Set<string>();
      for (const grp of useEditorLayoutStore.getState().groups) {
        for (const tab of grp.tabs) {
          if (tab.dirty && tab.path) dirtyPaths.add(tab.path);
        }
      }

      const flags = caseSensitive ? 'g' : 'gi';
      const escaped = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const pattern = wholeWord ? `\\b${escaped}\\b` : escaped;
      const re = new RegExp(pattern, flags);

      let updatedFiles = 0;
      let skippedDirty = 0;
      for (const filePath of uniqueFiles) {
        if (dirtyPaths.has(filePath)) {
          skippedDirty += 1;
          continue;
        }
        const content = await WorkspaceManager.readFile(filePath);
        if (typeof content !== 'string') continue;
        const next = content.replace(re, replace);
        if (next !== content) {
          const res = await WorkspaceManager.writeFile(filePath, next);
          if (res.success) updatedFiles += 1;
        }
      }
      setConfirming(false);
      setStatus(
        skippedDirty > 0
          ? `Replaced in ${updatedFiles} file(s); skipped ${skippedDirty} unsaved buffer(s).`
          : `Replaced in ${updatedFiles} file(s).`
      );
      const refreshed = await NavigationEngine.searchText(query, {
        isCaseSensitive: caseSensitive,
        isWordMatch: wholeWord,
        isRegex: regex,
      });
      setResults(refreshed);
    } catch (err: any) {
      setStatus(err?.message || 'Replace failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-1.5 px-4 pb-2 border-b border-ide-border">
      <div className="flex items-center gap-1.5">
        <input
          type="text"
          placeholder="Replace"
          value={replace}
          onChange={(e) => {
            setReplace(e.target.value);
            setStatus(null);
          }}
          className="flex-1 h-7 px-2 text-xs bg-ide-background border border-ide-border rounded-control focus:outline-none focus:border-ide-accent transition-colors text-ide-foreground placeholder:text-ide-muted"
        />
        {!confirming ? (
          <button
            type="button"
            disabled={!query || uniqueFiles.length === 0 || busy}
            title="Replace All across matched files"
            onClick={() => setConfirming(true)}
            className="h-7 px-2 rounded-control bg-white/5 hover:bg-white/10 text-ide-foreground disabled:opacity-40 inline-flex items-center gap-1 text-[11px]"
          >
            <ReplaceAll className="w-3.5 h-3.5" />
          </button>
        ) : (
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleReplaceAll()}
              className="h-7 px-2 rounded-control bg-gt-accent-2 text-white text-[11px]"
            >
              {busy ? '...' : `Replace (${uniqueFiles.length})`}
            </button>
            <button
              type="button"
              onClick={() => setConfirming(false)}
              className="h-7 px-1.5 text-[11px] text-ide-muted hover:text-ide-foreground"
            >
              Cancel
            </button>
          </div>
        )}
      </div>
      {status && <div className="text-[11px] text-emerald-400">{status}</div>}
    </div>
  );
}
