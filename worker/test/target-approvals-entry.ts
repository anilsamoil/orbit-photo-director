import { MonthlyAuthority } from '../src/monthly-authority';
import { targetR2 } from '../src/monthly-r2';
import { monthlyStore } from '../src/monthly-settlement';
import type { ReviewedImport } from '../src/target-approvals';
import { sha256 } from '../src/target-documents';
import { TargetSettlement } from '../src/target-settlement';
import { Bucket } from './monthly-sqlite-entry';
import { storage } from './target-sqlite-entry';

const origin = 'https://example.invalid';
const id = '11111111-1111-4111-8111-111111111111';
const version = '22222222-2222-4222-8222-222222222222';
const stamp = '2026-12-16T13:00:00Z';

export class ApprovalFixture implements DurableObject {
  constructor(private readonly state: DurableObjectState) {}

  async fetch(request: Request) {
    const stage = new URL(request.url).pathname;
    const ledger = monthlyStore(this.state.storage);
    const authority = new MonthlyAuthority(ledger, new Bucket(), {
      active: () => true, canWrite: () => true, targetsClean: () => false,
    });
    const data = targetR2(storage(ledger, stage));
    if (stage === '/issue') {
      authority.register('pc', 'creator', 'creator');
      authority.register('pd', 'owner', 'demo');
    }
    const scope = { profile: 'demo', profileGeneration: 'pd', actorGeneration: 'editor',
      currentRevision: authority.revision('pd')! };
    const replacement = { targets: [], removedCuratedIds: ['ridge'], removedCuratedUpdatedAt: stamp };
    const sourceSHA256 = await sha256(JSON.stringify(replacement));
    const body = JSON.stringify({ profileGeneration: 'pd', dataRevision: scope.currentRevision,
      replacement, sourceApproval: id, sourceSHA256 });
    const proof: ReviewedImport = {
      profile: 'demo', profileGeneration: 'pd', dataRevision: scope.currentRevision, actorGeneration: 'editor',
      origin, revision: 1, sourceApproval: id, sourceVersion: version, sourceSHA256, payloadSHA256: await sha256(body),
      provenance: '33333333-3333-4333-8333-333333333333', contributors: ['creator'],
    };
    if (stage === '/issue') {
      const seed = new TargetSettlement(ledger, data, {
        admitted: (_, mode) => mode === 'seed', approved: (_, binding) => binding.mode === 'seed',
      });
      await seed.seed(scope, { targets: [], removed: { ids: [], updatedAt: stamp } }, crypto.randomUUID());
    }
    const imports = authority.targetImports(data, ref => stage !== '/apply' && ref === id ? proof : undefined);
    if (!await imports.recover()) throw new Error('Unexpected unsettled upload');
    const apply = () => imports.bootstrap.replacePair(scope, origin, '"1"', new TextEncoder().encode(body));
    if (stage === '/issue') return Response.json({ registered: await imports.register(id) });
    if (stage === '/apply') return Response.json({ status: (await apply()).status, objects: ledger.list('object:').length });
    if (stage === '/retire') {
      await imports.retire(version);
      return Response.json({ live: ledger.list('target-import:live:').length });
    }
    if (stage === '/delete') {
      const accepted = await authority.acceptDeletion({
        profile: 'creator', profileGeneration: 'pc', actorGeneration: 'creator', currentRevision: authority.revision('pc')!,
      });
      return Response.json({ accepted, advanced: authority.revision('pd') !== scope.currentRevision });
    }
    return Response.json({ registered: await imports.register(id), status: (await apply()).status,
      read: (await imports.bootstrap.read(scope)).status, pending: (await authority.recover()).pending.length });
  }
}

export default {
  fetch(request: Request, env: { APPROVALS: DurableObjectNamespace }) {
    return env.APPROVALS.get(env.APPROVALS.idFromName('demo')).fetch(request);
  },
};
