import { describe, expect, it, vi } from 'vitest';
import { indexLegacyLogs, reservationIdentity, selectMonthlyLog, type MonthlyLog } from '../src/monthly-log';

const scope = { actorGeneration: 'actor-1', profileGeneration: 'dest-1', profile: 'sample', currentRevision: 'v1' };
const arrival = new Date('2025-01-01T00:59:59.999+01:00');
const later = new Date('2025-08-01T00:00:00Z');
const keyed = {
  source: 'website' as const, revision: 'v1',
  payload: { dedupe_key: 'A/B', action: 'shoot', pass_time: '2024-01-01T00:00:00Z' },
};
const append = { source: 'device' as const, revision: 'v1', appendToken: 'action-a', payload: { action: 'shoot' } };

function saved(log: MonthlyLog) {
  return new Map<string, MonthlyLog>([[log.identity!, log]]);
}

describe('first monthly reservation', () => {
  it('keeps the winning bytes, scope and UTC receipt across routes, actors, revisions and months', () => {
    const details = { rating: 3 };
    const first = selectMonthlyLog(scope, { ...keyed, payload: { ...keyed.payload, details } }, arrival, new Map());
    const retry = { ...keyed, source: 'device' as const, revision: 'v2', payload: { ...keyed.payload, action: 'skip' } };
    const other = { ...scope, actorGeneration: 'actor-2', currentRevision: 'v2', profile: 'other-alias' };
    details.rating = 1;
    expect(Object.isFrozen(first)).toBe(true);
    expect(first.destination).toBe('log/202412/~v2~sample~d~AEEALwBC.json');
    expect(first.receivedAt).toBe('2024-12-31T23:59:59Z');
    expect(JSON.parse(first.body)).toEqual({ ...keyed.payload, profile: 'sample', received_at: first.receivedAt, details: { rating: 3 } });
    for (const clock of [arrival, new Date('2025-01-01T00:00:00Z'), later]) {
      expect(selectMonthlyLog(other, retry, clock, saved(first))).toEqual(first);
    }
    expect(first.actorGeneration).toBe('actor-1');
    expect(first.revision).toBe('v1');
  });

  it.each([
    ['a', 'AGE'], ['\ud800', '2AA'], ['\udc00', '3AA'], ['\ufffd', '__0'],
    ['📷', '2D3c9w'], ['\ufbff\uffff', '-____w'],
  ] as const)('preserves original UTF-16 units in base64url vector %#', (key, encoded) => {
    const out = selectMonthlyLog(scope, { ...keyed, payload: { dedupe_key: key } }, arrival, new Map());
    expect(out.destination).toBe('log/202412/~v2~sample~d~' + encoded + '.json');
    expect(JSON.parse(out.body).dedupe_key).toBe(key);
  });

  it('drops score_provenance only on new writes and preserves the remaining payload', () => {
    const supplied = { score_provenance: 'discard', target_name: 'synthetic', score_at_time: 0, action: 'shoot' };
    for (const attempt of [keyed, append]) {
      const payload = { ...attempt.payload, ...supplied, profile: 'ignored', received_at: 'ignored' };
      const chosen = selectMonthlyLog(scope, { ...attempt, payload }, arrival, new Map());
      expect(JSON.parse(chosen.body)).toEqual({
        ...attempt.payload, target_name: 'synthetic', score_at_time: 0,
        profile: 'sample', received_at: '2024-12-31T23:59:59Z',
      });
      expect(payload.score_provenance).toBe('discard');
    }
  });

  it('separates collisions from old sanitization, truncation and ambiguous prefix joins', () => {
    const make = (profile: string, key: string) => selectMonthlyLog(
      { ...scope, profile, profileGeneration: profile }, { ...keyed, payload: { dedupe_key: key } }, arrival, new Map(),
    );
    const prefix = 'q'.repeat(128);
    const logs = [
      make('x', 'a-b'), make('x-a', 'b'), make('x', 'a/b'), make('x', 'ab'),
      make('x', prefix + '1'), make('x', prefix + '2'), make('x', 'é'), make('x', 'e\u0301'),
    ];
    expect(new Set(logs.map(x => x.destination)).size).toBe(logs.length);
    expect(new Set(logs.map(x => x.identity)).size).toBe(logs.length);
    const fresh = { ...scope, profileGeneration: 'dest-2' };
    expect(reservationIdentity(fresh, keyed)).not.toBe(reservationIdentity(scope, keyed));
  });

  it('keeps native append UUIDs stable while separating every scope component and website append', () => {
    const winner = selectMonthlyLog(scope, append, arrival, new Map());
    expect(winner.destination).toMatch(/^log\/202412\/~v2~sample~a~[a-f0-9-]{36}\.json$/);
    const state = saved(winner);
    const retry = { ...append, payload: { action: 'rate', dedupe_key: '' } };
    expect(selectMonthlyLog(scope, retry, later, state)).toEqual(winner);
    const others = [
      selectMonthlyLog(scope, { ...append, appendToken: 'action-b' }, arrival, state),
      selectMonthlyLog({ ...scope, actorGeneration: 'actor-2' }, append, arrival, state),
      selectMonthlyLog({ ...scope, profileGeneration: 'dest-2' }, append, arrival, state),
      selectMonthlyLog({ ...scope, currentRevision: 'v2' }, { ...append, revision: 'v2' }, arrival, state),
      selectMonthlyLog(scope, { ...keyed, payload: { dedupe_key: append.appendToken } }, arrival, state),
    ];
    expect(new Set([winner,...others].map(x => x.identity)).size).toBe(6);
    const website = [undefined, ''].map(dedupe_key => selectMonthlyLog(
      scope, { ...keyed, payload: { dedupe_key } }, arrival, state,
    ));
    expect(website.map(x => x.identity)).toEqual([null,null]);
    expect(new Set([winner,...others,...website].map(x => x.destination)).size).toBe(8);
  });

  it('rejects invalid attempts before reservation lookup', () => {
    const state = new Map<string, MonthlyLog>();
    const read = vi.spyOn(state, 'get');
    for (const appendToken of [undefined, '', 'two words', '\n', '\u0000']) {
      expect(() => selectMonthlyLog(scope, { ...append, appendToken }, arrival, state)).toThrow('invalid append token');
    }
    for (const bad of [
      { ...keyed, revision: 'v0' }, { ...append, revision: 'v0' }, { ...keyed, revision: '' },
      { ...keyed, appendToken: 'ambiguous' }, { ...keyed, payload: { dedupe_key: 3 } },
      { ...keyed, payload: { dedupe_key: 'x'.repeat(201) } },
    ]) expect(() => selectMonthlyLog(scope, bad, arrival, state)).toThrow();
    expect(read).not.toHaveBeenCalled();
  });

  it('rejects a misindexed winner', () => {
    const first = selectMonthlyLog(scope, keyed, arrival, new Map());
    for (const wrong of [{ ...first, identity: null }, { ...first, profileGeneration: 'dest-2' }]) {
      expect(() => selectMonthlyLog(scope, keyed, later, new Map([[first.identity!, wrong]]))).toThrow('mismatched reservation');
    }
  });
});

describe('retained monthly records', () => {
  const earliest = { path: 'log/202401/a.json', body: '{ "dedupe_key": "A/B", "received_at": "2024-01-15T10:00:00Z" }\n' };
  const same = { path: 'log/202401/b.json', body: '{"profile":"alias","dedupe_key":"A/B","received_at":"2024-01-15T10:00:00.000Z"}' };
  const newer = { path: 'log/202402/a.json', body: '{"profile":"alias","dedupe_key":"A/B","received_at":"2024-02-01T00:00:00Z"}' };
  const registry = (name?: string) => name === undefined || name === 'alias' ? 'dest-1' : undefined;

  it('adopts the earliest exact bytes with a path tie-break regardless of listing order', () => {
    for (const order of [[same, newer, earliest], [earliest, newer, same], [newer, same, earliest]]) {
      const { records, reservations } = indexLegacyLogs(order, registry);
      expect(records.map(x => x.body)).toEqual(order.map(x => x.body));
      expect(reservations.size).toBe(1);
      const log = selectMonthlyLog(scope, keyed, later, reservations);
      expect(log).toMatchObject({ body: earliest.body, destination: earliest.path, receivedAt: '2024-01-15T10:00:00Z', actorGeneration: null });
      const other = selectMonthlyLog({ ...scope, profileGeneration: 'dest-2' }, keyed, later, reservations);
      expect(other.destination).not.toBe(earliest.path);
    }
  });

  it('prefers receipt time over a lower path and retains historical score_provenance', () => {
    const older = {
      path: 'log/202401/z.json',
      body: '{ "dedupe_key":"A/B", "score_provenance":"legacy", "received_at":"2024-01-01T00:00:00Z" }\n',
    };
    for (const rows of [[older, earliest], [earliest, older]]) {
      const { reservations } = indexLegacyLogs(rows, registry);
      const log = selectMonthlyLog(scope, keyed, later, reservations);
      expect(log.body).toBe(older.body);
      expect(log.destination).toBe(older.path);
    }
  });

  it('indexes untagged and empty-key appends without deduplication', () => {
    const logs = [undefined, ''].map((dedupe_key,i) => ({
      path: 'log/202312/' + i + '.json', body: JSON.stringify({ dedupe_key, received_at: '2023-12-10T10:00:00Z' }),
    }));
    const { records, reservations } = indexLegacyLogs(logs, registry);
    expect(records.map(x => [x.profileGeneration,x.identity])).toEqual([['dest-1',null],['dest-1',null]]);
    expect(reservations.size).toBe(0);
  });

  it('refuses unresolved aliases, malformed receipts and duplicate physical rows', () => {
    expect(() => indexLegacyLogs([earliest], () => undefined)).toThrow();
    expect(() => indexLegacyLogs([same], () => undefined)).toThrow();
    expect(() => indexLegacyLogs([same,same], registry)).toThrow('invalid legacy path');
    expect(() => indexLegacyLogs([{ ...same, body: same.body.replace('01-15','02-30') }], registry)).toThrow();
    expect(() => indexLegacyLogs([{ ...same, path: 'log/202401/~v2~x~d~AGE.json' }], registry)).toThrow();
  });
});
