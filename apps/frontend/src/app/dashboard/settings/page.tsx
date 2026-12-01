'use client';

import React, { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { cn } from '@/lib/utils';
import { ArrowLeft, Clock, KeyRound } from 'lucide-react';
import { AgentSettingsView } from '../../../components/ide/ai/AgentSettingsView';
import { useAuthStore } from '../../../stores/auth';

export default function SettingsPage() {
  const router = useRouter();
  const user = useAuthStore((s) => s.user);
  const [activeTab, setActiveTab] = useState<'profile' | 'agent' | 'providers'>('profile');

  useEffect(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const tab = params.get('tab');
      if (tab === 'agent' || tab === 'providers' || tab === 'profile') {
        setActiveTab(tab);
      }
    }
  }, []);

  return (
    <div className="flex flex-1 overflow-y-auto p-8 max-w-4xl mx-auto w-full">
      <div className="w-52 border-r border-border pr-6 shrink-0">
        <button
          type="button"
          onClick={() => router.back()}
          className="inline-flex items-center space-x-1.5 text-xs text-muted-foreground hover:text-foreground mb-4 transition-colors"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>Back to Workspace</span>
        </button>

        <h2 className="font-semibold text-lg mb-4">Settings</h2>
        <div className="space-y-1.5 text-sm">
          <button
            type="button"
            onClick={() => setActiveTab('profile')}
            className={cn(
              'w-full text-left p-2 rounded-md transition-colors',
              activeTab === 'profile'
                ? 'bg-muted text-foreground font-medium'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            Profile
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('agent')}
            className={cn(
              'w-full text-left p-2 rounded-md transition-colors',
              activeTab === 'agent'
                ? 'bg-muted text-foreground font-medium'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            AI Agent & Timeouts
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('providers')}
            className={cn(
              'w-full text-left p-2 rounded-md transition-colors',
              activeTab === 'providers'
                ? 'bg-muted text-foreground font-medium'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            AI Provider Connections
          </button>
        </div>
      </div>

      <div className="flex-1 pl-8">
        {activeTab === 'profile' && (
          <div>
            <h3 className="text-xl font-medium mb-6">Gravitron Account Profile</h3>
            <div className="space-y-6">
              <div className="space-y-2">
                <label className="text-sm font-medium text-muted-foreground">Email Address</label>
                <input
                  type="email"
                  disabled
                  value={user?.email || 'Not signed in'}
                  className="w-full max-w-md h-9 bg-card border border-border rounded-md px-3 text-sm text-muted-foreground opacity-80"
                />
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium text-foreground">Display Name</label>
                <input
                  type="text"
                  disabled
                  value={user?.displayName || 'Local User'}
                  className="w-full max-w-md h-9 bg-card border border-border rounded-md px-3 text-sm text-foreground opacity-80"
                />
              </div>
              <div className="p-4 rounded-lg border border-border bg-card/60 max-w-md space-y-1.5">
                <div className="text-sm font-medium text-foreground">Identity &amp; External AI Access</div>
                <p className="text-xs text-muted-foreground">
                  Your Gravitron account (Email or Google Sign-In) is solely for Gravitron identity.
                  Connect Gemini, OpenAI, and Anthropic Claude separately under AI Provider Connections.
                </p>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'agent' && (
          <div className="space-y-4">
            <div className="space-y-1">
              <div className="flex items-center space-x-2">
                <Clock className="w-5 h-5 text-primary" />
                <h3 className="text-xl font-medium">AI Agent Configuration</h3>
              </div>
              <p className="text-sm text-muted-foreground">
                Configure AI provider credentials, test connections, set command execution timeouts,
                and govern AgentRouter specialists.
              </p>
            </div>
            <AgentSettingsView initialSection="timeouts" />
          </div>
        )}

        {activeTab === 'providers' && (
          <div className="space-y-4">
            <div className="space-y-1">
              <div className="flex items-center space-x-2">
                <KeyRound className="w-5 h-5 text-primary" />
                <h3 className="text-xl font-medium">AI Provider Connections</h3>
              </div>
              <p className="text-sm text-muted-foreground">
                Connect your Google Gemini, OpenAI, and Anthropic Claude developer accounts.
                Local GGUF models work independently without any cloud account.
              </p>
            </div>
            <AgentSettingsView initialSection="providers" />
          </div>
        )}
      </div>
    </div>
  );
}
