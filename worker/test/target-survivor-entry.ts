import { MonthlyAuthority } from '../src/monthly-authority';
import { targetR2 } from '../src/monthly-r2';
import { monthlyStore } from '../src/monthly-settlement';
import { sha256 } from '../src/target-documents';
import { TargetSettlement } from '../src/target-settlement';
import { Bucket } from './monthly-sqlite-entry';
import { storage } from './target-sqlite-entry';

export { default } from './target-approvals-entry';

export class ApprovalFixture implements DurableObject {
  constructor(private readonly state: DurableObjectState) {}

  async fetch(request: Request) {
    const stage = new URL(request.url).pathname;
    const ledger = monthlyStore(this.state.storage);
    const authority = new MonthlyAuthority(ledger, new Bucket(), {
      active: () => true, canWrite: () => true,
      targetsClean: (generation, revision) => generation === 'pd' && revision === ledger.get('fixture:clean'),
    });
    const owner = { profile: 'demo', profileGeneration: 'pd', actorGeneration: 'owner' };
    const client = storage(ledger, stage);
    const data = targetR2(client);
    const objects = () => ledger.list<number[]>('object:').map(bytes => JSON.stringify(bytes)).sort();
    if (stage === '/issue') {
      authority.register('pc', 'creator', 'creator');
      const currentRevision = authority.register('pd', 'owner', 'demo');
      ledger.put('fixture:original', currentRevision);
      const seed = new TargetSettlement(ledger, data, {
        admitted: (_, mode) => mode === 'seed', approved: (_, binding) => binding.mode === 'seed',
      });
      const stamp = '2026-12-16T13:00:00Z';
      const result = await seed.seed({ ...owner, currentRevision }, {
        targets: [{ id: 'personal:demo:one', name: 'Island', lat: 1, lon: -2, priority: 3, createdAt: stamp }],
        removed: { ids: ['coast'], updatedAt: stamp },
      }, crypto.randomUUID());
      ledger.put('fixture:objects', objects());
      // The contributor has an outstanding approval but never submits it.
      const sourceApproval = crypto.randomUUID();
      const replacement = { targets: [], removedCuratedIds: ['ridge'], removedCuratedUpdatedAt: stamp };
      const sourceSHA256 = await sha256(JSON.stringify(replacement));
      const payloadSHA256 = await sha256(JSON.stringify({ profileGeneration: 'pd', dataRevision: currentRevision,
        replacement, sourceApproval, sourceSHA256 }));
      const proof = {
        ...owner, dataRevision: currentRevision, revision: 1, origin: 'https://example.invalid',
        sourceApproval, sourceSHA256, payloadSHA256, contributors: ['creator'],
        sourceVersion: crypto.randomUUID(), provenance: crypto.randomUUID(),
      };
      const imports = authority.targetImports(data, ref => ref === sourceApproval ? proof : undefined);
      return Response.json({ seed: result.status, registered: await imports.register(sourceApproval) });
    }
    const original = ledger.get<string>('fixture:original')!;
    if (stage === '/delete') {
      const accepted = await authority.acceptDeletion({
        profile: 'creator', profileGeneration: 'pc', actorGeneration: 'creator', currentRevision: authority.revision('pc')!,
      });
      const current = authority.revision('pd')!;
      ledger.put('fixture:clean', current);
      return Response.json({ accepted, advanced: current !== original, live: ledger.list('target-import:live:').length });
    }
    const scope = { ...owner, currentRevision: authority.revision('pd')! };
    const get = client.getObject;
    let fault = false;
    client.getObject = async input => {
      if (stage === '/uncertain' && input.Key.endsWith('/removed-curated.json')) {
        fault = true;
        throw new Error('unconfirmed read');
      }
      const reply = await get(input);
      if (stage === '/altered' && input.Key.endsWith('/targets.json') && reply.ok) {
        fault = true;
        // Still valid JSON, but no longer the committed bytes.
        const Body = new Uint8Array([...reply.Body, 32]);
        return { ...reply, Body, ContentLength: Body.length };
      }
      return reply;
    };
    const imports = stage === '/detached' ? undefined : authority.targetImports(data, () => undefined);
    const pending = (await authority.recover()).pending;
    const old = await imports?.bootstrap.read({ ...owner, currentRevision: original });
    const read = await imports?.bootstrap.read(scope);
    return Response.json({
      pending, fault, old: old?.status, read: read?.status,
      unchanged: JSON.stringify(objects()) === JSON.stringify(ledger.get('fixture:objects')),
      ...(read?.status === 200 && {
        current: read.body.dataRevision === ledger.get('fixture:clean'), etag: read.etag, revision: read.body.revision,
        targets: read.body.targets, hides: read.body.removedCuratedIds, updatedAt: read.body.removedCuratedUpdatedAt,
      }),
    });
  }
}
