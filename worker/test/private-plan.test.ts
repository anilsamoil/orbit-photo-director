import { describe, expect, it } from 'vitest';

import { privatePlanResponse } from '../src/private-plan';

describe('private ios passes', () => {
  it('denies another profile before reading the body', async () => {
    let reads = 0;
    const response = await privatePlanResponse('jack', 'chris', async () => {
      reads += 1;
      return '{"passes":[]}';
    });
    expect(response.status).toBe(403);
    expect(reads).toBe(0);
    expect(await response.json()).toEqual({ error: 'profile_forbidden' });
  });

  it('returns the body only for the same profile', async () => {
    const response = await privatePlanResponse('jack', 'jack', async () => '{"passes":[{"target_id":"reef"}]}');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ passes: [{ target_id: 'reef' }] });
  });
});
