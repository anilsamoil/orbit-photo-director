// Internal transitions only. An authenticated caller supplies the request digest,
// trusted dependency links and owner replies. These records confer no public access.
export interface SharingStore {
  get<T>(key: string): T | undefined;
  put<T>(key: string, value: T): void;
  transactionSync<T>(run: () => T): T;
}

type Realm = 'fixture' | 'production';
// A fresh account or profile generation gets a fresh opaque scope ID.
export interface Scope { id: string; account: number; profile: number; revision: number }
type Rights = 'read' | 'write';
type GrantChange = { recipient: Scope; expectedGrant: number } &
  ({ action: 'grant'; rights: Rights } | { action: 'withdraw' });
export type Change = { id: string; digest: string; owner: Scope } &
  (GrantChange | { action: 'erase'; receipt: string; job: string });

// receipt is the one-way hash. Never pass or persist the bearer credential.
type Erasure = Extract<Change, { action: 'erase' }>;
type Claim = { pending: string } | 'spent' | null;
type Dependency = 'target' | 'log' | 'source' | 'writer';
interface Link { from: string; to: string; kind: Dependency | 'grant'; candidate?: string }
interface Membership { version: number; links: Link[] }
interface Version { scope: Scope; epoch: number }
interface Stamp extends Version { realm: Realm }
interface Reservation extends Version { queue: string[]; retired: boolean }
interface Participant extends Version { revise: boolean }
type Phase = 'prepare' | 'apply' | 'rollback' | 'verify';
interface Operation {
  change: Change;
  participants: Participant[];
  phase: Phase | 'committed' | 'aborted';
  replies: string[];
}
export interface Work { realm: Realm; phase: Phase; change: Change; participant: Participant }
export interface Reply {
  realm: Realm; phase: Phase; id: string; digest: string; owner: string; epoch: number;
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function next(n: number): number {
  check(Number.isSafeInteger(n) && n >= 0 && n < Number.MAX_SAFE_INTEGER, 'invalid counter');
  return n + 1;
}

function same(a: Scope, b: Scope): boolean {
  return a.id === b.id && a.account === b.account && a.profile === b.profile && a.revision === b.revision;
}

function matches(a: Change, b: Change): boolean {
  if (a.id !== b.id || a.digest !== b.digest || a.action !== b.action || !same(a.owner, b.owner)) return false;
  if (a.action === 'erase' || b.action === 'erase') {
    return a.action === 'erase' && b.action === 'erase' && a.receipt === b.receipt && a.job === b.job;
  }
  return same(a.recipient, b.recipient) && a.expectedGrant === b.expectedGrant &&
    (a.action === 'withdraw' || (b.action === 'grant' && a.rights === b.rights));
}

export class SharingCoordinator {
  constructor(private readonly store: SharingStore, private readonly realm: Realm) {}

  private key(kind: string, id = '') { return JSON.stringify(['sharing', this.realm, kind, id]); }
  private membership(): Membership {
    return this.store.get<Membership>(this.key('index')) ?? { version: 0, links: [] };
  }
  private update(index: Membership) {
    this.store.put(this.key('index'), { links: index.links, version: next(index.version) });
  }
  private scope(id: string) {
    const state = this.store.get<Reservation>(this.key('scope', id));
    check(state, 'unknown scope');
    return state;
  }
  private operation(id: string) {
    const op = this.store.get<Operation>(this.key('operation', id));
    check(op, 'unknown operation');
    return op;
  }

  register(scope: Scope) {
    this.store.transactionSync(() => {
      const key = this.key('scope', scope.id);
      check(scope.id && !this.store.get(key), 'invalid or reused scope');
      for (const n of [scope.account, scope.profile, scope.revision]) next(n);
      this.store.put<Reservation>(key, { scope, queue: [], epoch: 0, retired: false });
    });
  }

  version() { return this.membership().version; }
  phase(id: string) { return this.operation(id).phase; }

  retirement(id: string) {
    const { phase, change } = this.operation(id);
    if (change.action !== 'erase' || !['apply', 'verify', 'committed'].includes(phase)) return null;
    return { receipt: change.receipt, job: change.job, complete: phase === 'committed' };
  }

  // Capture and recheck the entire dependency vector on each handoff.
  admit(scopes: Scope[]): Stamp[] | null {
    return this.store.transactionSync(() => {
      const stamps: Stamp[] = [];
      for (const scope of scopes) {
        const state = this.store.get<Reservation>(this.key('scope', scope.id));
        if (!state || state.retired || state.queue.length || !same(state.scope, scope)) return null;
        stamps.push({ realm: this.realm, scope: state.scope, epoch: state.epoch });
      }
      return stamps.length ? stamps : null;
    });
  }

  current(stamps: Stamp[]) {
    return this.store.transactionSync(() => this.valid(stamps));
  }

  private valid(stamps: Stamp[]) {
    return stamps.length > 0 && stamps.every(({ realm, scope, epoch }) => {
      if (realm !== this.realm) return false;
      const state = this.store.get<Reservation>(this.key('scope', scope.id));
      return state && !state.retired && !state.queue.length && state.epoch === epoch && same(state.scope, scope);
    });
  }

  // Record the actor -> destination edge *before* admitting its first write.
  indexWrite(stamps: Stamp[], kind: Dependency) {
    this.store.transactionSync(() => {
      const [actor, destination] = stamps;
      check(actor && destination && this.valid(stamps), 'stale admission');
      const index = this.membership();
      const from = actor.scope.id;
      const to = destination.scope.id;
      if (index.links.some(l => l.from === from && l.to === to && l.kind === kind)) return;
      index.links.push({ from, to, kind });
      this.update(index);
    });
  }

  // Both claims belong to the same transaction as reservation, acceptance or
  // final rollback. Every receipt-bearing route must share this realm authority.
  private claim(change: Erasure, phase: 'reserve' | 'prepare' | 'rollback') {
    for (const key of [this.key('receipt', change.receipt), this.key('job', change.job)]) {
      const prior = this.store.get<Claim>(key);
      if (phase === 'reserve') {
        check(!prior, 'deletion binding claimed');
        this.store.put<Claim>(key, { pending: change.id });
      } else {
        check(prior && prior !== 'spent' && prior.pending === change.id, 'deletion binding changed');
        this.store.put<Claim>(key, phase === 'prepare' ? 'spent' : null);
      }
    }
  }

  reserve(change: Change, observedVersion: number) {
    return this.store.transactionSync(() => {
      const key = this.key('operation', change.id);
      const prior = this.store.get<Operation>(key);
      if (prior) {
        check(matches(prior.change, change), 'operation changed');
        return prior.phase;
      }
      const index = this.membership();
      check(index.version === observedVersion, 'membership changed');
      check(change.id && change.digest, 'missing operation binding');
      const { owner } = change;
      const ids = new Set([owner.id]);
      const revise = new Set<string>();
      if (change.action === 'erase') {
        check(change.job && change.receipt, 'missing deletion binding');
        this.claim(change, 'reserve');
        revise.add(owner.id);
        for (const link of index.links) {
          if (link.from === owner.id && link.kind !== 'grant') revise.add(link.to);
        }
        // A surviving projection derived from affected data must also be retired.
        for (const id of revise) {
          for (const link of index.links) {
            if (link.from === id && link.kind === 'source') revise.add(link.to);
          }
        }
      } else {
        next(change.expectedGrant);
        const recipient = this.scope(change.recipient.id);
        check(!recipient.retired && same(recipient.scope, change.recipient), 'stale recipient');
        check(owner.id !== recipient.scope.id, 'self grant');
        ids.add(recipient.scope.id);
        // A queued erasure must see earlier grants even before their decision.
        if (change.action === 'grant') {
          index.links.push({ from: owner.id, to: recipient.scope.id, kind: 'grant', candidate: change.id });
          this.update(index);
        }
      }
      for (const link of index.links) {
        if (revise.has(link.from)) ids.add(link.to);
        if (revise.has(link.to) || (link.to === owner.id && link.kind === 'writer')) ids.add(link.from);
      }
      const principal = this.scope(owner.id);
      check(!principal.retired && same(principal.scope, owner), 'stale owner');
      const participants: Participant[] = [];
      for (const id of ids) {
        const state = this.scope(id);
        if (state.retired) continue;
        state.epoch = next(state.epoch);
        state.queue.push(change.id);
        this.store.put(this.key('scope', id), state);
        participants.push({ scope: state.scope, epoch: state.epoch, revise: revise.has(id) });
      }
      this.store.put<Operation>(key, { change, participants, phase: 'prepare', replies: [] });
      return 'prepare' as const;
    });
  }

  // The durable outbox can be read again after any interruption. Only the head
  // of every participant queue may run, even when rolling back before prepare.
  work(id: string): Work[] {
    const { change, phase, participants, replies } = this.operation(id);
    if (phase === 'aborted' || phase === 'committed') return [];
    if (participants.some(p => this.scope(p.scope.id).queue[0] !== id)) return [];
    return participants.filter(p => !replies.includes(p.scope.id))
      .map(participant => ({ realm: this.realm, change, phase, participant }));
  }

  abort(id: string, digest: string) {
    this.store.transactionSync(() => {
      const op = this.operation(id);
      check(op.change.digest === digest, 'operation changed');
      if (op.phase === 'rollback' || op.phase === 'aborted') return;
      check(op.phase === 'prepare', 'already committed');
      this.store.put<Operation>(this.key('operation', id), { ...op, phase: 'rollback', replies: [] });
    });
  }

  acknowledge(reply: Reply) {
    return this.store.transactionSync(() => {
      const { id, owner, phase } = reply;
      const op = this.operation(id);
      check(reply.realm === this.realm && reply.digest === op.change.digest, 'operation changed');
      const task = this.work(id).find(w => w.participant.scope.id === owner);
      if (!task || phase !== task.phase || reply.epoch !== task.participant.epoch) return false;
      op.replies.push(owner);
      if (op.replies.length === op.participants.length) this.advance(op, phase);
      this.store.put(this.key('operation', id), op);
      return true;
    });
  }

  private advance(op: Operation, phase: Phase) {
    const { change } = op;
    op.replies = [];
    if ((phase === 'prepare' || phase === 'rollback') && change.action === 'erase') this.claim(change, phase);
    if ((phase === 'prepare' || phase === 'rollback') && change.action === 'grant') {
      const index = this.membership();
      index.links = index.links.filter(l => l.candidate !== change.id);
      const from = change.owner.id;
      const to = change.recipient.id;
      const known = index.links.some(l => !l.candidate && l.kind === 'grant' && l.from === from && l.to === to);
      if (phase === 'prepare' && !known) index.links.push({ from, to, kind: 'grant' });
      this.update(index);
    }
    if (phase === 'prepare') {
      // Persist the irreversible decision, receipt/job and revision advances together.
      op.phase = 'apply';
      for (const { scope, revise } of op.participants) {
        if (!revise) continue;
        const state = this.scope(scope.id);
        state.scope.revision = next(scope.revision);
        state.retired = scope.id === change.owner.id;
        this.store.put(this.key('scope', scope.id), state);
      }
      return;
    }
    if (phase === 'apply' && change.action === 'erase') {
      op.phase = 'verify';
      return;
    }
    op.phase = phase === 'rollback' ? 'aborted' : 'committed';
    for (const { scope } of op.participants) {
      const state = this.scope(scope.id);
      check(state.queue.shift() === change.id, 'queue changed');
      this.store.put(this.key('scope', scope.id), state);
    }
  }
}

interface Grant {
  recipient: string;
  account: number;
  profile: number;
  generation: number;
  rights: Rights | null;
}
interface Ledger { scope: Scope; retired: boolean; epoch: number; fence?: string; grants: Grant[] }
interface RecordOfWork { change: Change; participant: Participant; reply?: Reply; verified?: Reply }

function grantFor(state: Ledger, recipient: Scope) {
  return state.grants.find(g => g.recipient === recipient.id && g.account === recipient.account &&
    g.profile === state.scope.profile);
}

// One ledger per owner. A prepare settles prior writes. A verify confirms data
// cleanup, retained provenance and retirement of all affected projections.
// Both hooks must be retryable and must fail closed when proof is unavailable.
export class GrantOwner {
  private readonly key: string;
  constructor(private readonly store: SharingStore, private readonly realm: Realm, private readonly id: string) {
    this.key = JSON.stringify(['grant-owner', realm, id]);
  }

  // Only the authoritative owner can initialize a generation. An incoming
  // prepare must never reconstruct a missing ledger from the proposed change.
  register(scope: Scope) {
    this.store.transactionSync(() => {
      check(scope.id === this.id && !this.store.get(this.key), 'invalid or reused owner');
      this.store.put<Ledger>(this.key, { scope, retired: false, epoch: 0, grants: [] });
    });
  }

  snapshot() {
    const state = this.store.get<Ledger>(this.key);
    check(state, 'owner unavailable');
    return state;
  }

  // The owner checks the exact generation. An active grant alone does not
  // replace the caller's full dependency and epoch checks at handoff.
  holds(owner: Scope, recipient: Scope, generation: number, rights: Rights) {
    const state = this.snapshot();
    const grant = grantFor(state, recipient);
    return !state.retired && !state.fence && same(state.scope, owner) &&
      grant?.generation === generation && grant.rights === rights;
  }

  async handle(task: Work, confirm: (task: Work) => Promise<boolean>): Promise<Reply> {
    const work = structuredClone(task);
    const reply = this.store.transactionSync(() => this.transition(work, false));
    if (reply) return reply;
    check(await confirm(structuredClone(work)), 'settlement or cleanup incomplete');
    return this.store.transactionSync(() => this.transition(work, true))!;
  }

  private transition(work: Work, confirmed: boolean): Reply | null {
    const { realm, change, participant, phase } = work;
    const { scope, epoch } = participant;
    const { id, digest } = change;
    const state = this.snapshot();
    check(this.realm === realm && state.scope.id === scope.id, 'wrong owner');
    check(['prepare', 'apply', 'rollback', 'verify'].includes(phase), 'invalid phase');
    const key = this.key + JSON.stringify(id);
    const record = this.store.get<RecordOfWork>(key);
    if (record) {
      check(matches(record.change, change) && record.participant.epoch === epoch &&
        record.participant.revise === participant.revise && same(record.participant.scope, scope), 'operation changed');
      if (record.reply?.phase === phase) return record.reply;
      if (phase === 'verify' && record.verified) return record.verified;
    }
    const previous = record?.reply?.phase;
    if (phase === 'verify') {
      check(previous === 'apply' && change.action === 'erase', 'unexpected verification');
      if (!confirmed) return null;
    } else {
      check(!previous || previous === 'prepare', 'decision recorded');
      check(state.fence === id || (!state.fence && epoch > state.epoch), 'stale fence');
      if (phase !== 'rollback') {
        check(!state.retired && same(state.scope, scope), 'stale owner');
        if (change.owner.id === scope.id) check(same(change.owner, scope), 'stale owner');
        if (change.action !== 'erase' && change.recipient.id === scope.id) {
          check(same(change.recipient, scope), 'stale recipient');
        }
        if (change.action !== 'erase' && change.owner.id === scope.id) {
          const grant = grantFor(state, change.recipient);
          check((grant?.generation ?? 0) === change.expectedGrant, 'grant changed');
          check(change.action === 'grant' || grant?.rights, 'grant absent');
        }
      }
      state.epoch = epoch;
      if (phase === 'prepare') {
        state.fence = id;
        if (!confirmed) {
          this.store.put(this.key, state);
          this.store.put<RecordOfWork>(key, { change, participant });
          return null;
        }
      } else {
        if (phase === 'apply') {
          check(previous === 'prepare', 'prepare required');
          this.apply(state, change, participant);
        }
        delete state.fence;
      }
      this.store.put(this.key, state);
    }
    const reply: Reply = { id, digest, phase, realm, owner: scope.id, epoch };
    this.store.put<RecordOfWork>(key, phase === 'verify'
      ? { change, participant, reply: record?.reply, verified: reply }
      : { change, participant, reply });
    return reply;
  }

  private apply(state: Ledger, change: Change, participant: Participant) {
    const principal = state.scope.id === change.owner.id;
    if (change.action === 'erase') {
      state.retired = principal;
      if (participant.revise) state.scope.revision = next(state.scope.revision);
      for (const grant of state.grants) {
        if (grant.rights && (principal || grant.recipient === change.owner.id)) {
          grant.generation = next(grant.generation);
          grant.rights = null;
        }
      }
    } else if (principal) {
      const grant = grantFor(state, change.recipient);
      const rights = change.action === 'grant' ? change.rights : null;
      const generation = next(change.expectedGrant);
      if (grant) Object.assign(grant, { generation, rights });
      else state.grants.push({ recipient: change.recipient.id, account: change.recipient.account,
        profile: state.scope.profile, generation, rights });
    }
  }
}
