export type SubscriptionTier = 'FREE' | 'PLUS' | 'PRO' | 'ENTERPRISE';
export type SubscriptionStatus = 'ACTIVE' | 'INACTIVE' | 'PAST_DUE' | 'CANCELLED' | 'TRIALING';

export interface CloudModelCatalogEntry {
  id: string;
  providerType: 'gemini' | 'openai' | 'anthropic';
  name: string;
  description: string;
  requiredPlan: SubscriptionTier;
  contextWindow: number;
  supportsTools: boolean;
  supportsVision: boolean;
}

export const CLOUD_MODEL_CATALOG: CloudModelCatalogEntry[] = [
  {
    id: 'gemini-2.5-flash-lite',
    providerType: 'gemini',
    name: 'Gemini 2.5 Flash Lite',
    description: 'Lightweight, fast Gemini 2.5 model for quick queries and edits.',
    requiredPlan: 'FREE',
    contextWindow: 1000000,
    supportsTools: true,
    supportsVision: true,
  },
  {
    id: 'gemini-2.5-flash',
    providerType: 'gemini',
    name: 'Gemini 2.5 Flash',
    description: 'Recommended Gemini 2.5 coding and tool-calling model with 1M context.',
    requiredPlan: 'FREE',
    contextWindow: 1000000,
    supportsTools: true,
    supportsVision: true,
  },
  {
    id: 'gemini-2.5-pro',
    providerType: 'gemini',
    name: 'Gemini 2.5 Pro',
    description: 'High-capability Gemini 2.5 reasoning and complex repository refactoring model.',
    requiredPlan: 'PRO',
    contextWindow: 1000000,
    supportsTools: true,
    supportsVision: true,
  },
  {
    id: 'gemini-3.5-flash-lite',
    providerType: 'gemini',
    name: 'Gemini 3.5 Flash Lite',
    description: 'Fast, low-latency starter coding and general assistant model.',
    requiredPlan: 'FREE',
    contextWindow: 1000000,
    supportsTools: true,
    supportsVision: true,
  },
  {
    id: 'gemini-3.5-flash',
    providerType: 'gemini',
    name: 'Gemini 3.5 Flash',
    description: 'Balanced speed and reasoning for repository tasks and multi-file edits.',
    requiredPlan: 'PRO',
    contextWindow: 1000000,
    supportsTools: true,
    supportsVision: true,
  },
  {
    id: 'gemini-3.8-flash',
    providerType: 'gemini',
    name: 'Gemini 3.8 Flash',
    description: 'Enhanced agentic tool calling and long-context code analysis.',
    requiredPlan: 'PRO',
    contextWindow: 1000000,
    supportsTools: true,
    supportsVision: true,
  },
  {
    id: 'gemini-4-hydrogen',
    providerType: 'gemini',
    name: 'Gemini 4 Hydrogen',
    description: 'High-efficiency speed-optimized Gemini 4 model with 1M context window.',
    requiredPlan: 'PRO',
    contextWindow: 1000000,
    supportsTools: true,
    supportsVision: true,
  },
  {
    id: 'gemini-3.1-pro-preview',
    providerType: 'gemini',
    name: 'Gemini 3.1 Pro',
    description: 'Deep frontier reasoning and complex architecture refactoring.',
    requiredPlan: 'ENTERPRISE',
    contextWindow: 2000000,
    supportsTools: true,
    supportsVision: true,
  },
  {
    id: 'gpt-4o-mini',
    providerType: 'openai',
    name: 'GPT-4o Mini',
    description: 'Compact OpenAI model for quick edits and tool-assisted tasks.',
    requiredPlan: 'PRO',
    contextWindow: 128000,
    supportsTools: true,
    supportsVision: true,
  },
  {
    id: 'gpt-4o',
    providerType: 'openai',
    name: 'GPT-4o',
    description: 'Full-capability OpenAI flagship for coding and multimodal workflows.',
    requiredPlan: 'ENTERPRISE',
    contextWindow: 128000,
    supportsTools: true,
    supportsVision: true,
  },
  {
    id: 'o3-mini',
    providerType: 'openai',
    name: 'OpenAI o3-mini',
    description: 'Dedicated reasoning model for complex debugging and planning.',
    requiredPlan: 'ENTERPRISE',
    contextWindow: 200000,
    supportsTools: true,
    supportsVision: false,
  },
  {
    id: 'claude-3-5-haiku-20241022',
    providerType: 'anthropic',
    name: 'Claude 3.5 Haiku',
    description: 'Fast Anthropic coding model with reliable tool calling.',
    requiredPlan: 'PRO',
    contextWindow: 200000,
    supportsTools: true,
    supportsVision: true,
  },
  {
    id: 'claude-3-5-sonnet-20241022',
    providerType: 'anthropic',
    name: 'Claude 3.5 Sonnet',
    description: 'High-precision Anthropic coding and multi-file agent model.',
    requiredPlan: 'ENTERPRISE',
    contextWindow: 200000,
    supportsTools: true,
    supportsVision: true,
  },
  {
    id: 'claude-3-7-sonnet-20250219',
    providerType: 'anthropic',
    name: 'Claude 3.7 Sonnet',
    description: 'Extended thinking Anthropic flagship for deep software engineering.',
    requiredPlan: 'ENTERPRISE',
    contextWindow: 200000,
    supportsTools: true,
    supportsVision: true,
  },
];

const PLAN_RANK: Record<SubscriptionTier, number> = {
  FREE: 0,
  PLUS: 1,
  PRO: 1,
  ENTERPRISE: 2,
};

export function resolveCloudEntitlements(tierRaw?: string | null, statusRaw?: string | null) {
  const tierUpper = (tierRaw || 'FREE').trim().toUpperCase();
  const requestedTier: SubscriptionTier =
    tierUpper === 'ENTERPRISE'
      ? 'ENTERPRISE'
      : tierUpper === 'PRO' || tierUpper === 'PRO_PLUS' || tierUpper === 'PRO+'
        ? 'PRO'
        : tierUpper === 'PLUS'
          ? 'PLUS'
          : 'FREE';

  const statusUpper = (statusRaw || 'INACTIVE').trim().toUpperCase();
  const status: SubscriptionStatus =
    statusUpper === 'ACTIVE' ||
    statusUpper === 'TRIALING' ||
    statusUpper === 'PAST_DUE' ||
    statusUpper === 'CANCELLED'
      ? (statusUpper as SubscriptionStatus)
      : 'INACTIVE';

  const effectivePlan: SubscriptionTier =
    status === 'ACTIVE' || status === 'TRIALING' ? requestedTier : 'FREE';

  // Gravitron does not sell AI subscriptions or gate external models by Gravitron tier.
  // Access is determined by the user's connected external provider credentials.
  const cloudModels = CLOUD_MODEL_CATALOG.map((entry) => ({
    ...entry,
    accessibleViaSubscription: false,
    reason: `Connect your ${entry.providerType} developer credentials in AI Provider Connections.`,
  }));

  return {
    effectivePlan,
    status,
    permittedCloudModels: CLOUD_MODEL_CATALOG.map((m) => m.id),
    cloudModels,
  };
}
