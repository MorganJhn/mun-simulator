import { describe, it, expect } from 'vitest';
import { ProviderConfigurationService, reasonToRole } from '../../packages/application/src/provider-configuration.js';

describe('resolveModelFor', () => {
  it('prefers delegateModels over roleModels over fallback', () => {
    const run = {
      config: {
        provider: { model: 'fallback' },
        delegateModels: { del_1: 'delegate-model' },
        roleModels: { chair: 'chair-model', monitor: 'monitor-model' },
      },
    } as any;
    const svc = new ProviderConfigurationService({} as any, {} as any, {} as any);
    expect(svc.resolveModelFor(run, 'del_1', 'preparation_research')).toBe('delegate-model');
    expect(svc.resolveModelFor(run, 'del_unknown', 'chair_ruling' as any)).toBe('chair-model');
    expect(svc.resolveModelFor(run, 'del_unknown', 'monitor' as any)).toBe('monitor-model');
    expect(svc.resolveModelFor(run, undefined, undefined)).toBe('fallback');
  });

  it('reasonToRole maps correctly', () => {
    expect(reasonToRole('chair_ruling')).toBe('chair');
    expect(reasonToRole('chair')).toBe('chair');
    expect(reasonToRole('monitor')).toBe('monitor');
    expect(reasonToRole('preparation_research')).toBe(null);
    expect(reasonToRole(undefined)).toBe(null);
  });
});
