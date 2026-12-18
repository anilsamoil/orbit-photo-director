import { MonthlyAuthority } from '../src/monthly-authority';
import { targetR2 } from '../src/monthly-r2';
import { monthlyStore } from '../src/monthly-settlement';
import { Bucket } from './monthly-sqlite-entry';
import { ApprovalFixture as Approvals } from './target-approvals-entry';
import { storage } from './target-sqlite-entry';

export { default } from './target-approvals-entry';

export class ApprovalFixture extends Approvals {
  constructor(private readonly context: DurableObjectState) { super(context); }

  override async fetch(request: Request) {
    const stage = new URL(request.url).pathname;
    if (['/issue', '/apply', '/delete'].includes(stage)) return super.fetch(request);
    const ledger = monthlyStore(this.context.storage);
    const authority = new MonthlyAuthority(ledger, new Bucket(), {
      active: () => true, canWrite: () => true, targetsClean: () => false,
    });
    if (stage === '/creator') {
      const accepted = await authority.acceptDeletion({
        profile: 'creator', profileGeneration: 'pc', actorGeneration: 'creator', currentRevision: authority.revision('pc')!,
      });
      return Response.json({ accepted, settled: await authority.resume('creator') });
    }
    if (stage === '/owner') {
      const accepted = await authority.acceptDeletion({
        profile: 'demo', profileGeneration: 'pd', actorGeneration: 'owner', currentRevision: authority.revision('pd')!,
      });
      return Response.json({ accepted, current: ledger.list('targets:current:').length,
        retired: ledger.list('targets:retired:').length, objects: ledger.list('object:').length });
    }
    if (stage !== '/detached') {
      const target = storage(ledger, stage);
      const read = target.getObject;
      target.getObject = input => {
        if (stage === '/uncertain' && input.Key.endsWith('/removed-curated.json')) throw new Error('uncertain');
        return read(input);
      };
      authority.targetImports(targetR2(target), () => undefined);
    }
    const { pending } = await authority.recover();
    return Response.json({ pending: pending.sort(), objects: ledger.list('object:').length,
      pairs: ledger.list('targets:').length });
  }
}
