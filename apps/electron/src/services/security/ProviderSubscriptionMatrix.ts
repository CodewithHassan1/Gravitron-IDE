import type {
  GoogleMatrixEntry,
  ProviderAccessLayer,
  SubscriptionEntitlementInfo,
  SubscriptionOrigin,
} from '@ag/protocol';

export const GOOGLE_AI_ENTITLEMENT_MATRIX: GoogleMatrixEntry[] = [
  {
    id: 'google_ai_free',
    label: 'Google AI Free',
    thirdPartyPermitted: false,
    supportedRoute: 'Gemini Developer API Free Tier or Local Models',
  },
  {
    id: 'google_ai_plus',
    label: 'Google AI Plus',
    thirdPartyPermitted: false,
    supportedRoute: 'Gemini Developer API or Google Workspace Code Assist',
  },
  {
    id: 'google_ai_pro',
    label: 'Google AI Pro (Direct or Partner Offer e.g. Jio)',
    thirdPartyPermitted: false,
    supportedRoute:
      'Consumer app/Cloud benefits only; third-party IDEs require Gemini Developer API key or Code Assist GCP project',
  },
  {
    id: 'google_ai_ultra',
    label: 'Google AI Ultra',
    thirdPartyPermitted: false,
    supportedRoute:
      'Consumer Ultra benefits only; third-party IDEs require Gemini Developer API key or Code Assist GCP project',
  },
  {
    id: 'gemini_code_assist_free',
    label: 'Google AI / Gemini Code Assist (Individual Free)',
    thirdPartyPermitted: true,
    supportedRoute:
      'Official Google OAuth Gemini Code Assist individual free tier (auto-onboarded, no paid API key required)',
  },
  {
    id: 'gemini_code_assist',
    label: 'Google Workspace / Gemini Code Assist',
    thirdPartyPermitted: true,
    supportedRoute: 'Official Google Cloud Project + Code Assist / Vertex route',
  },
  {
    id: 'gemini_developer_api',
    label: 'Gemini Developer API',
    thirdPartyPermitted: true,
    supportedRoute: 'Direct Gemini Developer API (generativelanguage.googleapis.com)',
  },
];

const ORIGIN_LABELS: Record<SubscriptionOrigin, string> = {
  direct: 'Direct Google Subscription',
  partner_jio: 'Jio Partner Bundle',
  partner_edu: 'Educational Partner Bundle',
  partner_other: 'Authorized Partner Bundle',
  workspace_org: 'Google Workspace Organization',
  developer_platform: 'Google AI Studio / Cloud',
  unknown: 'Unverified Origin',
};

export function resolveGoogleSubscriptionEntitlement(params: {
  rawPlan?: string | null;
  origin?: SubscriptionOrigin;
  active?: boolean;
  expiresAt?: string;
  hasProjectLicense?: boolean;
  hasFreeCodeAssistTier?: boolean;
}): SubscriptionEntitlementInfo {
  const normalizedPlan = (params.rawPlan || 'google_ai_free').trim().toLowerCase();
  const origin: SubscriptionOrigin = params.origin || 'unknown';
  const expired = Boolean(params.expiresAt && Date.parse(params.expiresAt) <= Date.now());
  const active = params.active !== false && !expired;

  // Distinguish subscription origin from underlying tier entitlement:
  // A verified Jio Google AI Pro membership resolves directly to Google AI Pro.
  if (
    normalizedPlan === 'google_ai_pro' ||
    normalizedPlan === 'one_ai_pro' ||
    normalizedPlan === 'jio_google_ai_pro' ||
    normalizedPlan.includes('ai pro')
  ) {
    return {
      tierId: 'google_ai_pro',
      tierDisplayName: 'Google AI Pro',
      origin,
      originLabel: ORIGIN_LABELS[origin],
      active,
      expiresAt: params.expiresAt,
      thirdPartyExecutionPermitted: false,
      executionRoute: 'consumer_subscription',
      explanation: active
        ? `Verified Google AI Pro membership (${ORIGIN_LABELS[origin]}). Google restricts direct consumer AI Pro quota to first-party Google apps and prohibits extracting Gemini CLI tokens; configure a Gemini Developer API key or Workspace Code Assist project for direct IDE execution.`
        : `Google AI Pro membership (${ORIGIN_LABELS[origin]}) is inactive or expired.`,
    };
  }

  if (normalizedPlan === 'google_ai_ultra' || normalizedPlan.includes('ultra')) {
    return {
      tierId: 'google_ai_ultra',
      tierDisplayName: 'Google AI Ultra',
      origin,
      originLabel: ORIGIN_LABELS[origin],
      active,
      expiresAt: params.expiresAt,
      thirdPartyExecutionPermitted: false,
      executionRoute: 'consumer_subscription',
      explanation:
        'Verified Google AI Ultra membership. Google restricts consumer Ultra quota to first-party surfaces; connect a Gemini Developer API key or Code Assist project for third-party IDE agent execution.',
    };
  }

  if (normalizedPlan === 'google_ai_plus' || normalizedPlan.includes('plus')) {
    return {
      tierId: 'google_ai_plus',
      tierDisplayName: 'Google AI Plus',
      origin,
      originLabel: ORIGIN_LABELS[origin],
      active,
      expiresAt: params.expiresAt,
      thirdPartyExecutionPermitted: false,
      executionRoute: 'consumer_subscription',
      explanation:
        'Google AI Plus consumer subscription detected. Third-party IDE execution requires Gemini Developer API credentials or Workspace Code Assist.',
    };
  }

  if (normalizedPlan === 'gemini_code_assist' || params.hasProjectLicense) {
    return {
      tierId: 'gemini_code_assist',
      tierDisplayName: 'Gemini Code Assist (Google Workspace / Cloud)',
      origin: 'workspace_org',
      originLabel: ORIGIN_LABELS.workspace_org,
      active,
      expiresAt: params.expiresAt,
      thirdPartyExecutionPermitted: active,
      executionRoute: 'official_third_party_subscription',
      explanation:
        'Eligible Google Cloud / Workspace Gemini Code Assist license tied to your organization project.',
    };
  }

  if (
    normalizedPlan === 'gemini_code_assist_free' ||
    normalizedPlan === 'free-tier' ||
    params.hasFreeCodeAssistTier
  ) {
    const resolvedOrigin = origin === 'unknown' ? 'direct' : origin;
    return {
      tierId: 'gemini_code_assist_free',
      tierDisplayName: 'Gemini Code Assist (Individual Free)',
      origin: resolvedOrigin,
      originLabel: ORIGIN_LABELS[resolvedOrigin],
      active,
      expiresAt: params.expiresAt,
      thirdPartyExecutionPermitted: active,
      executionRoute: 'official_third_party_subscription',
      explanation:
        'Authorized via your Google account on the Gemini Code Assist individual free tier (companion project, no paid API key required).',
    };
  }

  if (normalizedPlan === 'gemini_developer_api') {
    return {
      tierId: 'gemini_developer_api',
      tierDisplayName: 'Gemini Developer API',
      origin: 'developer_platform',
      originLabel: ORIGIN_LABELS.developer_platform,
      active: true,
      thirdPartyExecutionPermitted: true,
      executionRoute: 'developer_api',
      explanation: 'Authorized via Gemini Developer API credentials.',
    };
  }

  return {
    tierId: 'google_ai_free',
    tierDisplayName: 'Google AI Free',
    origin: origin === 'unknown' ? 'direct' : origin,
    originLabel: ORIGIN_LABELS[origin === 'unknown' ? 'direct' : origin],
    active: true,
    thirdPartyExecutionPermitted: false,
    executionRoute: 'identity_auth',
    explanation:
      'Google account identity authenticated, with no direct third-party subscription API grant. Connect a Gemini Developer API key, Google Cloud Code Assist project, or use local Qwen3-4B offline models.',
  };
}

export function resolveOpenAISubscriptionEntitlement(params: {
  planType?: string | null;
  active?: boolean;
  executionPermitted: boolean;
}): SubscriptionEntitlementInfo {
  const plan = (params.planType || 'unknown').trim().toLowerCase();
  const displayMap: Record<string, string> = {
    go: 'ChatGPT Go',
    plus: 'ChatGPT Plus',
    pro: 'ChatGPT Pro',
    business: 'ChatGPT Business',
    enterprise: 'ChatGPT Enterprise',
    team: 'ChatGPT Team',
    free: 'ChatGPT Free',
  };
  const tierDisplayName = displayMap[plan] || (plan !== 'unknown' ? `ChatGPT (${plan})` : 'ChatGPT Account');
  const eligiblePlan = ['go', 'plus', 'pro', 'business', 'team', 'enterprise'].includes(plan);
  const executionRoute: ProviderAccessLayer =
    params.executionPermitted && eligiblePlan
      ? 'official_third_party_subscription'
      : 'consumer_subscription';

  return {
    tierId: `chatgpt_${plan}`,
    tierDisplayName,
    origin: 'direct',
    originLabel: 'OpenAI ChatGPT Account',
    active: params.active !== false,
    thirdPartyExecutionPermitted: params.executionPermitted && eligiblePlan,
    executionRoute,
    explanation:
      params.executionPermitted && eligiblePlan
        ? `${tierDisplayName} authorized for official Sign in with ChatGPT plan usage (subject to per-app weekly caps).`
        : `${tierDisplayName} recognized, but third-party plan execution requires official participating-app ChatGPT OAuth approval or an OpenAI Platform API key.`,
  };
}
