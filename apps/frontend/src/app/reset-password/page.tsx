'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Eye, EyeOff, CheckCircle2, AlertCircle, Loader2, ArrowRight } from 'lucide-react';
import { getGatewayUrl } from '../../utils/gateway';

export default function ResetPasswordPage() {
  const searchParams = useSearchParams();
  const token = (searchParams.get('token') || '').trim();

  const [tokenState, setTokenState] = useState<'validating' | 'valid' | 'used' | 'invalid'>('validating');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [error, setError] = useState('');
  const [handoffTicket, setHandoffTicket] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (!token) {
      setTokenState('invalid');
      return;
    }
    const gw = getGatewayUrl();
    if (!gw) {
      setTokenState('valid');
      return;
    }
    fetch(`${gw.replace(/\/+$/, '')}/api/v1/auth/reset-password/validate?token=${encodeURIComponent(token)}`)
      .then((r) => r.json())
      .then((data) => {
        if (data?.valid) setTokenState('valid');
        else if (data?.status === 'used') setTokenState('used');
        else setTokenState('invalid');
      })
      .catch(() => setTokenState('valid'));
  }, [token]);

  const lenOk = password.length >= 8;
  const matchOk = lenOk && password === confirmPassword;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting || !token) return;
    setError('');
    if (!lenOk) {
      setError('Password must be at least 8 characters long.');
      return;
    }
    if (!matchOk) {
      setError('Passwords do not match.');
      return;
    }

    const gw = getGatewayUrl();
    if (!gw) {
      setError('Gateway URL is not configured.');
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await fetch(`${gw.replace(/\/+$/, '')}/api/v1/auth/reset-password/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, newPassword: password }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body?.success) {
        if (body?.code === 'TOKEN_ALREADY_USED') {
          setTokenState('used');
          return;
        }
        if (body?.code === 'TOKEN_INVALID_OR_EXPIRED') {
          setTokenState('invalid');
          return;
        }
        throw new Error(body?.error || 'Failed to reset password.');
      }
      setHandoffTicket(body.handoffTicket || null);
      setSuccess(true);
    } catch (err: any) {
      setError(err?.message || 'Failed to reset password. Please try again.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#05050a] text-zinc-100 flex items-center justify-center p-6">
      <div className="w-full max-w-md rounded-2xl border border-white/10 bg-[#0b0d18]/90 p-8 shadow-2xl space-y-6">
        <div className="flex justify-center">
          <div className="bg-white/95 px-3.5 py-1.5 rounded-xl shadow-sm">
            <img src="/brand/gravitron-logo.png" alt="Gravitron IDE" className="h-7 w-auto object-contain" />
          </div>
        </div>

        {tokenState === 'validating' && (
          <div className="text-center space-y-2 py-4">
            <Loader2 className="w-6 h-6 animate-spin text-[#00f0ff] mx-auto" />
            <h2 className="text-lg font-semibold">Validating recovery link</h2>
            <p className="text-xs text-zinc-400">Checking your password-reset request...</p>
          </div>
        )}

        {(tokenState === 'invalid' || tokenState === 'used') && !success && (
          <div className="text-center space-y-4">
            <AlertCircle className="w-10 h-10 text-red-400 mx-auto" />
            <h2 className="text-xl font-bold">
              {tokenState === 'used' ? 'Recovery link already used' : 'Recovery link invalid or expired'}
            </h2>
            <p className="text-xs text-zinc-400">
              {tokenState === 'used'
                ? 'This password-reset link has already been used. Request a new recovery email.'
                : 'This password recovery link is invalid or has expired. Request a new recovery email.'}
            </p>
            <Link
              href="/forgot-password"
              className="inline-flex w-full items-center justify-center rounded-lg bg-gradient-to-r from-[#0055ff] to-[#0088ff] py-2.5 text-sm font-semibold text-white"
            >
              Request New Recovery Link
            </Link>
          </div>
        )}

        {tokenState === 'valid' && !success && (
          <>
            <div className="text-center space-y-1">
              <h2 className="text-xl font-bold">Reset your password</h2>
              <p className="text-xs text-zinc-400">Choose a new password for your Gravitron account.</p>
            </div>

            {error && (
              <div className="rounded-lg bg-red-500/10 border border-red-500/30 p-3 text-xs text-red-300">
                {error}
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-4" noValidate>
              <div className="space-y-1">
                <label className="block text-xs font-medium text-zinc-300">New Password</label>
                <div className="relative">
                  <input
                    type={showPassword ? 'text' : 'password'}
                    placeholder="Minimum 8 characters"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="w-full rounded-lg border border-white/10 bg-[#070912] pl-3 pr-9 py-2 text-sm text-white focus:outline-none focus:ring-2 focus:ring-[#00f0ff]/50"
                    required
                    minLength={8}
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-200"
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-medium text-zinc-300">Confirm Password</label>
                <div className="relative">
                  <input
                    type={showConfirmPassword ? 'text' : 'password'}
                    placeholder="Re-enter new password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    className="w-full rounded-lg border border-white/10 bg-[#070912] pl-3 pr-9 py-2 text-sm text-white focus:outline-none focus:ring-2 focus:ring-[#00f0ff]/50"
                    required
                    minLength={8}
                  />
                  <button
                    type="button"
                    onClick={() => setShowConfirmPassword((v) => !v)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-200"
                  >
                    {showConfirmPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              <div className="rounded-lg border border-white/10 bg-[#070912]/70 p-3 text-xs space-y-1">
                <div className={lenOk ? 'text-emerald-400' : 'text-zinc-400'}>• At least 8 characters</div>
                <div className={matchOk ? 'text-emerald-400' : 'text-zinc-400'}>• Passwords match</div>
              </div>

              <button
                type="submit"
                disabled={isSubmitting || !lenOk || !matchOk}
                className="w-full inline-flex items-center justify-center space-x-2 rounded-lg bg-gradient-to-r from-[#0055ff] to-[#0088ff] py-2.5 text-sm font-semibold text-white disabled:opacity-50"
              >
                {isSubmitting ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
                <span>{isSubmitting ? 'Resetting Password...' : 'Reset Password'}</span>
                {!isSubmitting && <ArrowRight className="w-4 h-4" />}
              </button>
            </form>
          </>
        )}

        {success && (
          <div className="text-center space-y-4">
            <CheckCircle2 className="w-10 h-10 text-emerald-400 mx-auto" />
            <h2 className="text-xl font-bold">Your password has been reset successfully.</h2>
            <p className="text-xs text-zinc-400">
              Your Gravitron account is ready. Return to Gravitron IDE to continue.
            </p>
            <a
              href={
                handoffTicket
                  ? `gravitron://auth/callback?ticket=${encodeURIComponent(handoffTicket)}`
                  : 'gravitron://auth/signin'
              }
              className="inline-flex w-full items-center justify-center rounded-lg bg-gradient-to-r from-[#0055ff] to-[#0088ff] py-2.5 text-sm font-semibold text-white"
            >
              Open Gravitron IDE
            </a>
            <Link
              href="/login"
              className="inline-flex w-full items-center justify-center rounded-lg border border-white/15 py-2 text-xs text-zinc-300 hover:bg-white/5"
            >
              Back to Sign In
            </Link>
          </div>
        )}
      </div>
    </div>
  );
}
