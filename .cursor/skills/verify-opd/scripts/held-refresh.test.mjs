import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

import { installHeldRefreshProbe } from './drive.mjs';

test('the captured Host transport sees the held refresh fault only while armed', async () => {
  const calls = [];
  const page = {
    document: { cookie: 'fixture=1; opd-verify-session=expired' },
    location: new URL('http://localhost/?e2e'),
    fetch: async (input, init) => { calls.push([input, init]); return 'live'; },
  };
  runInNewContext(`(${installHeldRefreshProbe.toString()})(window);`, { window: page, URL });
  const captured = page.fetch;
  const options = { cache: 'no-store' };
  assert.equal(await captured('/manifest.json', options), 'live');
  page.__opdHoldFetches = 0;
  await assert.rejects(captured('/manifest.json?refresh=1'), /Failed to fetch/);
  assert.equal(page.__opdHoldFetches, 1);
  await assert.rejects(captured('https://foreign.example/manifest.json'), /Failed to fetch/);
  await assert.rejects(captured('/other/manifest.json'), /Failed to fetch/);
  assert.equal(page.__opdHoldFetches, 1);
  delete page.__opdHoldFetches;
  assert.equal(await captured('/manifest.json', options), 'live');
  assert.deepEqual(calls, [['/manifest.json', options], ['/manifest.json', options]]);
});
