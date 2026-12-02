'use client';

import React, { useEffect, useState } from 'react';
import { UpdateProtocol } from '@ag/protocol';
import {
  Sparkles,
  Download,
  ShieldCheck,
  AlertTriangle,
  RotateCcw,
  X,
  CheckCircle2,
  Loader2,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

export function UpdateNotificationModal() {
  const [snapshot, setSnapshot] = useState<UpdateProtocol.UpdateStateSnapshot | null>(null);
  const [showNotes, setShowNotes] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const api = (window as any).agApi?.update;
    if (!api) return;
    api
      .getState()
      .then((s: UpdateProtocol.UpdateStateSnapshot) => {
        if (s) setSnapshot(s);
      })
      .catch(() => {});

    const sub = api.onStateChanged?.((next: UpdateProtocol.UpdateStateSnapshot) => {
      setSnapshot(next);
      if (next.status !== 'downloading' && next.status !== 'verifying' && next.status !== 'installing') {
        setBusy(false);
      }
    });

    return () => {
      sub?.dispose?.();
    };
  }, []);

  if (!snapshot || !snapshot.popupVisible) {
    return null;
  }

  const api = (window as any).agApi?.update;
  const release = snapshot.availableRelease;
  const isDownloading = snapshot.status === 'downloading';
  const isVerifying = snapshot.status === 'verifying';
  const isReady = snapshot.status === 'ready';
  const isInstalling = snapshot.status === 'installing';
  const isError = snapshot.status === 'error';

  const handleUpdateNow = async () => {
    if (!api || busy) return;
    setBusy(true);
    try {
      await api.downloadUpdate();
    } finally {
      setBusy(false);
    }
  };

  const handleRestartAndUpdate = async (force = false) => {
    if (!api) return;
    const res = await api.installAndRestart(force);
    if (res?.deferred) {
      const latest = await api.getState();
      setSnapshot(latest);
    }
  };

  const handleLater = async () => {
    if (!api) return;
    const next = await api.dismissUpdate(true);
    setSnapshot(next);
  };

  const handleCancel = async () => {
    if (!api) return;
    const next = await api.cancelDownload();
    setSnapshot(next);
    setBusy(false);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      data-testid="gravitron-update-modal"
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 backdrop-blur-sm p-4"
    >
      <div className="relative w-full max-w-md rounded-2xl border border-white/10 border-t-[#00f0ff]/30 bg-[#05050a] text-zinc-100 shadow-2xl overflow-hidden">
        <div className="pointer-events-none absolute -top-24 left-1/2 -translate-x-1/2 w-80 h-44 bg-gradient-to-b from-[#0055ff]/25 via-[#00f0ff]/10 to-transparent blur-2xl" />

        <button
          type="button"
          onClick={() => void handleLater()}
          aria-label="Close update dialog"
          className="absolute right-3.5 top-3.5 p-1.5 rounded-lg text-zinc-400 hover:text-white hover:bg-white/5 transition-colors"
        >
          <X className="w-4 h-4" />
        </button>

        <div className="relative p-6 space-y-5">
          {/* Brand Logo Header */}
          <div className="flex flex-col items-center text-center space-y-3">
            <div className="bg-white/95 px-3 py-1.5 rounded-xl shadow-md">
              <img
                src="/brand/gravitron-logo.png"
                alt="Gravitron IDE"
                className="h-6 w-auto object-contain"
              />
            </div>

            <div className="w-11 h-11 rounded-xl bg-[#0055ff]/15 border border-[#00f0ff]/30 flex items-center justify-center text-[#00f0ff]">
              {isDownloading || isVerifying || isInstalling ? (
                <Loader2 className="w-5 h-5 animate-spin" />
              ) : isReady ? (
                <CheckCircle2 className="w-5 h-5 text-emerald-400" />
              ) : isError ? (
                <AlertTriangle className="w-5 h-5 text-red-400" />
              ) : (
                <Sparkles className="w-5 h-5" />
              )}
            </div>

            <div className="space-y-1">
              <h2 className="text-lg font-bold tracking-tight text-white">
                {isReady
                  ? 'Update Ready to Install'
                  : isDownloading
                    ? 'Downloading Gravitron update'
                    : isVerifying
                      ? 'Verifying update integrity'
                      : isInstalling
                        ? 'Restarting to install update...'
                        : isError
                          ? 'Update Could Not Complete'
                          : 'A new Gravitron update is available'}
              </h2>
              <p className="text-xs text-zinc-400">
                {isReady
                  ? 'Restart Gravitron IDE to apply the verified update. Your workspaces, settings, and local models are preserved.'
                  : isDownloading
                    ? 'Downloading verified release package in the background...'
                    : isVerifying
                      ? 'Checking SHA-512 digest and Windows digital signature...'
                      : 'Your IDE is ready for an upgrade.'}
              </p>
            </div>
          </div>

          {/* Version Transition Pill */}
          {release && (
            <div className="flex items-center justify-between px-3.5 py-2.5 rounded-xl bg-[#0b0d18] border border-white/10 text-xs">
              <div className="flex items-center space-x-2 font-mono">
                <span className="text-zinc-400">{snapshot.currentVersion}</span>
                <span className="text-[#00f0ff]">&rarr;</span>
                <span className="text-white font-semibold">{release.version}</span>
                <span className="px-1.5 py-0.5 rounded bg-[#0055ff]/20 text-[#00f0ff] text-[10px] uppercase">
                  {release.channel}
                </span>
              </div>
              {release.sizeBytes ? (
                <span className="font-mono text-[11px] text-zinc-400">
                  {formatBytes(release.sizeBytes)}
                </span>
              ) : null}
            </div>
          )}

          {/* Download Progress */}
          {(isDownloading || isVerifying) && snapshot.progress && (
            <div className="space-y-2">
              <div className="h-2 w-full rounded-full bg-zinc-900 overflow-hidden border border-white/10">
                <div
                  className="h-full bg-gradient-to-r from-[#0055ff] to-[#00f0ff] transition-all duration-200"
                  style={{ width: `${snapshot.progress.percent}%` }}
                />
              </div>
              <div className="flex items-center justify-between text-[11px] font-mono text-zinc-400">
                <span>
                  {formatBytes(snapshot.progress.transferredBytes)}
                  {snapshot.progress.totalBytes
                    ? ` / ${formatBytes(snapshot.progress.totalBytes)}`
                    : ''}
                </span>
                <span>
                  {snapshot.progress.percent}%
                  {snapshot.progress.etaSeconds !== undefined
                    ? ` · ~${snapshot.progress.etaSeconds}s`
                    : ''}
                </span>
              </div>
            </div>
          )}

          {/* Verification & Active Work Notice */}
          {isReady && snapshot.signatureVerification && (
            <div className="p-3 rounded-xl bg-[#0b0d18] border border-white/10 text-[11px] space-y-1.5">
              <div className="flex items-center space-x-1.5 text-emerald-400 font-medium">
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>SHA-512 integrity verified</span>
              </div>
              <div className="text-zinc-400">
                Authenticode:{' '}
                <span className="text-zinc-200">
                  {snapshot.signatureVerification.signed
                    ? snapshot.signatureVerification.publisherSubject || 'Valid Signature'
                    : 'Unsigned build (no publisher certificate)'}
                </span>
              </div>
            </div>
          )}

          {isReady && snapshot.activeWork?.hasActiveWork && (
            <div className="p-3 rounded-xl bg-amber-950/35 border border-amber-700/50 text-xs text-amber-200 space-y-1">
              <div className="font-semibold flex items-center space-x-1.5">
                <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />
                <span>Active work in progress</span>
              </div>
              <p className="text-[11px] text-amber-200/80">
                Detected {snapshot.activeWork.reasons.join(', ')}. Save or finish your work before
                restarting.
              </p>
            </div>
          )}

          {/* Error Banner */}
          {isError && snapshot.error && (
            <div className="p-3 rounded-xl bg-red-950/40 border border-red-800/60 text-xs text-red-200 space-y-1">
              <div className="font-semibold">{snapshot.error}</div>
              {snapshot.recoveryHint && (
                <div className="text-[11px] text-red-300/80">{snapshot.recoveryHint}</div>
              )}
            </div>
          )}

          {/* Release Notes / What's New */}
          {release && !isDownloading && !isVerifying && !isError && (
            <div className="space-y-2">
              <button
                type="button"
                onClick={() => setShowNotes((v) => !v)}
                className="inline-flex items-center space-x-1 text-xs text-[#00f0ff] hover:underline"
              >
                <span>What&apos;s New?</span>
                {showNotes ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
              </button>
              {showNotes && (
                <ul className="p-3 rounded-xl bg-[#0b0d18] border border-white/10 space-y-1 text-xs text-zinc-300 max-h-32 overflow-y-auto">
                  {release.releaseNotes.map((note, idx) => (
                    <li key={idx}>• {note}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {/* Action Buttons */}
          <div className="space-y-2 pt-1">
            {snapshot.status === 'available' && (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleUpdateNow()}
                  className="w-full py-2.5 px-4 rounded-xl bg-gradient-to-r from-[#0055ff] to-[#0099ff] hover:opacity-95 text-white text-sm font-semibold inline-flex items-center justify-center space-x-2 shadow-lg shadow-[#0055ff]/25 disabled:opacity-50"
                >
                  <Download className="w-4 h-4" />
                  <span>Update Now</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleLater()}
                  className="w-full py-2 px-4 rounded-xl border border-white/10 hover:bg-white/5 text-zinc-300 text-xs font-medium"
                >
                  Later
                </button>
              </>
            )}

            {isDownloading && (
              <button
                type="button"
                onClick={() => void handleCancel()}
                className="w-full py-2 px-4 rounded-xl border border-white/15 hover:bg-white/5 text-zinc-300 text-xs font-medium"
              >
                Cancel Download
              </button>
            )}

            {isReady && (
              <>
                <button
                  type="button"
                  onClick={() => void handleRestartAndUpdate(true)}
                  className="w-full py-2.5 px-4 rounded-xl bg-gradient-to-r from-[#0055ff] to-[#0099ff] hover:opacity-95 text-white text-sm font-semibold inline-flex items-center justify-center space-x-2 shadow-lg shadow-[#0055ff]/25"
                >
                  <RotateCcw className="w-4 h-4" />
                  <span>
                    {snapshot.activeWork?.hasActiveWork
                      ? 'Restart and Update Anyway'
                      : 'Restart and Update'}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleLater()}
                  className="w-full py-2 px-4 rounded-xl border border-white/10 hover:bg-white/5 text-zinc-300 text-xs font-medium"
                >
                  Later
                </button>
              </>
            )}

            {isError && (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleUpdateNow()}
                  className="flex-1 py-2 px-4 rounded-xl bg-primary text-primary-foreground text-xs font-semibold"
                >
                  Retry
                </button>
                <button
                  type="button"
                  onClick={() => void handleLater()}
                  className="flex-1 py-2 px-4 rounded-xl border border-white/15 text-zinc-300 text-xs font-medium"
                >
                  Dismiss
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
