import type {
GoogleMatrixEntry,
ProviderAccessLayer,
SubscriptionEntitlementInfo,
SubscriptionOrigin,
} from '@ag/protocol';

export const GOOGLE_AI_ENTITLEMENT_MATRIX: GoogleMatrixEntry[] = [
  {
    id: 'google_ai_unknown',
    label: 'Google Account (Consumer Tier Unverified)',
    thirdPartyPermitted: false,
    supportedRoute:
      'Google OAuth does not expose consumer Google AI plans; enable Generative Language API in a GCP project or use a Gemini API Key',
  },
  {
    id: 'google_ai_free',
    label: 'Google AI Free (Consumer)',
    thirdPartyPermitted: false,
    supportedRoute: 'Consumer Google surfaces only; third-party IDEs use an enabled GCP project (OAuth) or Gemini API Key',
  },
  {
    id: 'google_ai_plus',
    label: 'Google AI Plus (Consumer)',
    thirdPartyPermitted: false,
    supportedRoute: 'Consumer Google surfaces only; third-party IDEs use an enabled GCP project (OAuth) or Gemini API Key',
  },
  {
    id: 'google_ai_pro_trial',
    label: 'Google AI Pro Trial / Promotional',
    thirdPartyPermitted: false,
    supportedRoute:
      'Trial consumer surfaces only (lower model/quota scope than paid Pro); third-party IDEs require an enabled GCP project or Gemini API Key',
  },
  {
    id: 'google_ai_pro',
    label: 'Google AI Pro (Paid Direct or Partner Offer e.g. Jio)',
    thirdPartyPermitted: false,
    supportedRoute:
      'Consumer surfaces only; apply monthly Google Cloud credits to a GCP project with Gemini API / Vertex AI enabled, or use an API Key',
  },
  {
    id: 'google_ai_ultra',
    label: 'Google AI Ultra (Consumer)',
    thirdPartyPermitted: false,
    supportedRoute:
      'Consumer surfaces only; apply monthly Google Cloud credits to a GCP project with Gemini API / Vertex AI enabled, or use an API Key',
  },
  {
    id: 'gemini_oauth_project',
    label: 'Google Account OAuth (GCP Project with Gemini API Enabled)',
    thirdPartyPermitted: true,
    supportedRoute:
      'Official Google OAuth 2.0 Bearer + x-goog-user-project against generativelanguage.googleapis.com (no API key required)',
  },
  {
    id: 'gemini_developer_api',
    label: 'Gemini Developer API Key (Optional)',
    thirdPartyPermitted: true,
    supportedRoute: 'Direct Gemini Developer API key (generativelanguage.googleapis.com)',
  },
];

const ORIGIN_LABELS: Record<SubscriptionOrigin, string> = {
  direct: 'Direct Google Subscription',
  partner_jio: 'Jio Partner Bundle',
  partner_edu: 'Educational Partner Bundle',
  partner_other: 'Authorized Partner Bundle',
  workspace_org: 'Google Workspace Organization',
  developer_platform: 'Google AI Studio / Cloud',
  unknown: 'Unverified by Google OAuth',
};

export function resolveGoogleSubscriptionEntitlement(params: {
  rawPlan?: string | null;
  origin?: SubscriptionOrigin;
  active?: boolean;
  expiresAt?: string;
  hasProjectLicense?: boolean;
  hasOAuthProjectAccess?: boolean;
  projectId?: string;
}): SubscriptionEntitlementInfo {
  const normalizedPlan = (params.rawPlan || 'google_ai_unknown').trim().toLowerCase();
  const origin: SubscriptionOrigin = params.origin || 'unknown';
  const expired = Boolean(params.expiresAt && Date.parse(params.expiresAt) <= Date.now());
  const active = params.active !== false && !expired;

  if (
    normalizedPlan === 'gemini_oauth_project' ||
    normalizedPlan === 'gemini_code_assist' ||
    params.hasOAuthProjectAccess ||
    params.hasProjectLicense
  ) {
    const resolvedOrigin: SubscriptionOrigin =
      origin === 'workspace_org' ? 'workspace_org' : 'developer_platform';
    return {
      tierId: 'gemini_oauth_project',
      tierDisplayName: params.projectId
        ? `Google Cloud Project OAuth (${params.projectId})`
        : 'Google Cloud Project OAuth (Gemini API)',
      origin: resolvedOrigin,
      originLabel: ORIGIN_LABELS[resolvedOrigin],
      active,
      expiresAt: params.expiresAt,
      thirdPartyExecutionPermitted: active,
      executionRoute: 'official_third_party_subscription',
      explanation:
        'Authorized via official Google OAuth 2.0 against your Google Cloud Generative Language API project (no separate Gemini API key required). Consumer Google AI subscription tiers remain unverified by Google OAuth.',
    };
  }

  // Distinguish Pro trial / promotional plans separately from paid Google AI Pro.
  if (
    normalizedPlan === 'google_ai_pro_trial' ||
    normalizedPlan === 'pro_trial' ||
    (normalizedPlan.includes('pro') && normalizedPlan.includes('trial'))
  ) {
    return {
      tierId: 'google_ai_pro_trial',
      tierDisplayName: 'Google AI Pro (Trial)',
      origin,
      originLabel: ORIGIN_LABELS[origin],
      active,
      expiresAt: params.expiresAt,
      thirdPartyExecutionPermitted: false,
      executionRoute: 'consumer_subscription',
      explanation: active
        ? `Google AI Pro Trial (${ORIGIN_LABELS[origin]}) applies only to first-party Google apps with trial limits and differs from paid Google AI Pro. Third-party IDEs require an enabled GCP project (OAuth) or a Gemini API key.`
        : `Google AI Pro Trial (${ORIGIN_LABELS[origin]}) has expired or is inactive.`,
    };
  }

  // Distinguish subscription origin from underlying tier entitlement when explicitly verified.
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
        ? `Google AI Pro (${ORIGIN_LABELS[origin]}) applies to first-party Google apps. Third-party IDEs cannot directly consume consumer AI Pro quotas via OAuth; enable Generative Language API on a Google Cloud project (where monthly Cloud credits apply) or use a Gemini API key.`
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
        'Google AI Ultra applies to first-party Google surfaces. For third-party IDE execution, connect a Google Cloud project with Gemini API enabled (applying monthly Cloud credits) or a Gemini API key.',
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
        'Google AI Plus consumer benefits apply to first-party Google surfaces; third-party IDE execution requires an enabled GCP project (OAuth) or a Gemini API key.',
    };
  }

  if (normalizedPlan === 'google_ai_free') {
    return {
      tierId: 'google_ai_free',
      tierDisplayName: 'Google AI Free',
      origin: origin === 'unknown' ? 'direct' : origin,
      originLabel: ORIGIN_LABELS[origin === 'unknown' ? 'direct' : origin],
      active: true,
      thirdPartyExecutionPermitted: false,
      executionRoute: 'consumer_subscription',
      explanation:
        'Google AI Free consumer plan does not include third-party OAuth API quota. Enable Generative Language API on a Google Cloud project (with billing/free-tier quota) or enter a Gemini API key from Google AI Studio.',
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
      explanation: 'Authorized via optional Gemini Developer API key (generativelanguage.googleapis.com).',
    };
  }

  return {
    tierId: 'google_ai_unknown',
    tierDisplayName: 'Google Account Authenticated (Subscription Tier Unverified)',
    origin: origin === 'unknown' ? 'unknown' : origin,
    originLabel: ORIGIN_LABELS[origin === 'unknown' ? 'unknown' : origin],
    active: true,
    thirdPartyExecutionPermitted: false,
    executionRoute: 'identity_auth',
    explanation:
      'Google account identity verified, but Google does not expose consumer Google AI subscription tiers via public OAuth and no Google Cloud project with Generative Language API enabled was authorized for this account.',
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
