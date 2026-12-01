import { describe, it, expect } from 'vitest';
import { CLOUD_MODEL_CATALOG, resolveCloudEntitlements } from '../entitlements';

describe('resolveCloudEntitlements (No Gravitron Subscription Model Locking)', () => {
  it('does not lock external cloud models behind Gravitron FREE/PRO/ENTERPRISE tiers', () => {
    const freeRes = resolveCloudEntitlements('FREE', 'INACTIVE');
    expect(freeRes.permittedCloudModels).toEqual(CLOUD_MODEL_CATALOG.map((m) => m.id));
    expect(freeRes.cloudModels.every((m) => m.accessibleViaSubscription === false)).toBe(true);

    const proRes = resolveCloudEntitlements('PRO', 'ACTIVE');
    expect(proRes.permittedCloudModels).toEqual(CLOUD_MODEL_CATALOG.map((m) => m.id));
    expect(proRes.cloudModels.every((m) => m.accessibleViaSubscription === false)).toBe(true);
  });
});
