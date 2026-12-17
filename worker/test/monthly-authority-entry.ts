import { MonthlyAuthority } from '../src/monthly-authority';
import { monthlyStore } from '../src/monthly-settlement';
import { Bucket } from './monthly-sqlite-entry';

export class AuthorityFixture implements DurableObject {
  constructor(private readonly state: DurableObjectState) {}

  async fetch(): Promise<Response> {
    const bucket = new Bucket();
    const restart = (interrupt = false) => {
      const store = monthlyStore(this.state.storage);
      const put = store.put;
      if (interrupt) store.put = (key, value) => {
        put(key, value);
        if (key === 'monthly:authority:job:a') throw new Error('interrupted');
      };
      return new MonthlyAuthority(store, bucket, {
        active: () => true, canWrite: () => true, targetsClean: () => true,
      });
    };
    const a = { actorGeneration: 'a', profileGeneration: 'pa', profile: 'sample',
      currentRevision: restart().register('pa', 'a', 'sample') };
    const b = { actorGeneration: 'b', profileGeneration: 'pb', profile: 'sample',
      currentRevision: restart().register('pb', 'b', 'sample') };
    const write = { source: 'website' as const, revision: b.currentRevision, payload: { dedupe_key: 'shared' } };
    const byA = { ...b, actorGeneration: 'a' };
    const date = new Date('2026-05-01T00:00:00Z');
    if (await restart().submit(byA, write, date) !== 'committed') throw new Error('missing write');

    let rolledBack = false;
    try {
      await restart(true).acceptDeletion(a);
    } catch (error) {
      rolledBack = error instanceof Error && error.message === 'interrupted';
    }
    const unchanged = restart().revision('pa') === a.currentRevision
      && restart().revision('pb') === b.currentRevision && !restart().pending().length
      && await restart().submit(byA, write, date) === 'committed';
    const accepted = await restart().acceptDeletion(a);
    const advanced = restart().revision('pb') !== b.currentRevision;
    const settled = await restart().resume('a');
    const stale = await restart().submit(b, { ...write, source: 'device' }, date);
    const { receipts } = this.state.storage.sql.exec<{ receipts: number }>(
      'SELECT COUNT(*) AS receipts FROM monthly_closed',
    ).one();
    return Response.json({ rolledBack, unchanged, accepted, advanced, settled, stale, receipts,
      files: bucket.files.size, starts: bucket.starts.length, pending: restart().pending().length });
  }
}

export default {
  fetch(request: Request, env: { LOGS: DurableObjectNamespace }) {
    return env.LOGS.get(env.LOGS.idFromName('authority')).fetch(request);
  },
};
