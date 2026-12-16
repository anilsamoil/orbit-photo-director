import { readFileSync } from 'node:fs';
import { URL, fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { validateTarget } from '../src/profiles';

const fixture = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../fixtures/name-utf16.json', import.meta.url)), 'utf8'),
) as { unit: string; limit: number; accepted: string; rejected: string };

function target(name: string) {
  return {
    id: 'personal:alpha:reef',
    name,
    lat: 12.5,
    lon: 40.25,
    priority: 5,
    createdAt: '2026-12-03T00:00:00.123Z',
  };
}

describe('personal target name length', () => {
  it('counts UTF-16 code units, the same limit the Swift store reads', () => {
    expect(fixture.unit).toBe('utf16');
    expect(fixture.limit).toBe(200);
    expect(fixture.accepted.length).toBe(200);
    expect(fixture.rejected.length).toBe(202);
    expect(validateTarget(target(fixture.accepted), 'alpha')).toBeNull();
    expect(validateTarget(target(fixture.rejected), 'alpha')).toBe('name_too_long');
  });
});
