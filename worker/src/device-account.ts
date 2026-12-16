import { constantTimeEqual } from './shared';
import { type Publication, stillPublished } from './private-plan';
import type { DeviceEnv } from './device-auth';

export const RELEASE_CHUNK_BYTES = 64 * 1024;

export interface AccountProfile { name: string; displayName: string }
export interface AccountTarget { id: string; name: string; lat: number; lon: number }
export interface AccountInstallation {
  device_id: string;
  account_id: string;
  public_key: string;
  counter: number;
  revoked: boolean;
  provider_revoked: boolean;
  realm: 'production' | 'fixture';
  build: string | null;
  token_hash: string;
  issued_at: number;
  committed?: boolean;
  attempt?: string;
}

export interface AccountView {
  account_id: string;
  generation: number;
  provider: 'google' | 'apple';
  issuer: string;
  subject_hash: string;
  profile: AccountProfile;
  deleted: boolean;
  deletion_verifier: string;
  spare_verifier: string;
  installation_count: number;
  log_count: number;
  targets_by_profile: Record<string, AccountTarget[]>;
  credential_issued_at: number;
  realm: 'production' | 'fixture';
  epoch: number;
  apple_deleted: boolean;
  target_revision: number;
  consent_cutoff?: number | null;
}

interface AccountState {
  view: AccountView;
  installations: Record<string, AccountInstallation>;
}

interface SyncStore {
  get<T>(key: string): T | undefined;
  put<T>(key: string, value: T): void;
  transactionSync<T>(run: () => T): T;
}

interface DeletionBinding {
  receipt_hash: string;
  attempt_digest: string;
  generation: number;
  accepted_at: number;
}

interface GateHooks {
  pauseCommit: (() => Promise<void> | null) | null;
  failCommit: (() => boolean) | null;
  noteOp: () => void;
}

interface Admission {
  publication?: Publication;
  epoch: number;
  revision: number;
  name: string;
}

const EMPTY_HOOKS: GateHooks = { pauseCommit: null, failCommit: null, noteOp: () => {} };

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export class AccountGate {
  epoch = 0;
  revision = 0;
  private readonly hooks: GateHooks;

  constructor(private readonly store: SyncStore, private readonly env: DeviceEnv, hooks: GateHooks = EMPTY_HOOKS) {
    this.hooks = hooks;
  }

  private transition<T>(run: () => T): T {
    this.hooks.noteOp();
    return this.store.transactionSync(() => {
      const result = run();
      this.remember(this.store.get<AccountState>('account'));
      return result;
    });
  }

  private state(): AccountState | undefined {
    return this.store.get<AccountState>('account');
  }

  private save(state: AccountState): void {
    this.store.put('subject', state.view.subject_hash);
    this.store.put('profile-owner', state.view.profile.name);
    this.store.put('account', state);
    this.remember(state);
  }

  private remember(state: AccountState | undefined): void {
    if (!state) return;
    this.epoch = state.view.epoch;
    this.revision = state.view.target_revision;
  }

  async fetch(request: Request): Promise<Response> {
    const body = await request.json() as { op: string } & Record<string, unknown>;
    if (body.op === 'release') return this.release(body);
    if (body.op === 'emit-session') return this.emitSession(body);
    if (body.op === 'emit-manifest') return this.emitManifest(body);
    if (body.op === 'emit-targets') return this.emitTargets(body);
    return Response.json(await this.dispatch(body));
  }

  private async dispatch(body: { op: string } & Record<string, unknown>): Promise<unknown> {
    switch (body.op) {
      case 'create': return this.create(body);
      case 'read': return this.read(body.realm as string);
      case 'issue': return this.issue(body);
      case 'load': return this.load(String(body.deviceId), String(body.realm));
      case 'advance': return this.advance(body);
      case 'revoke': return this.revoke(String(body.deviceId));
      case 'withdraw': return this.withdraw();
      case 'withdraw-until': return this.withdrawUntil(Number(body.eventTime));
      case 'retire': return this.retire(body);
      case 'acceptance': return this.acceptance(body);
      case 'provider-delete': return this.providerDelete(Boolean(body.appleDeleted));
      case 'targets': return await this.targets(body);
      case 'log': return this.log(String(body.deviceId), Number(body.count));
      default: return { error: 'rejected' };
    }
  }

  private live(state: AccountState, realm: string): boolean {
    return state.view.realm === realm && !state.view.deleted;
  }

  private create(body: Record<string, unknown>): unknown {
    const realm = String(body.realm);
    try {
      return this.transition(() => {
        const existing = this.state();
        if (existing) return { ok: false as const, reason: 'exists' as const, account: this.viewOf(existing) };
        const view = body.view as AccountView;
        if (view.realm !== realm) return { ok: false as const, reason: 'realm' as const };
        const state: AccountState = { view, installations: {} };
        this.save(state);
        return { ok: true as const, account: this.viewOf(state) };
      });
    } catch {
      return { ok: false as const, reason: 'failed' as const };
    }
  }

  private viewOf(state: AccountState): AccountView {
    const view = clone(state.view);
    view.targets_by_profile = { [view.profile.name]: clone(state.view.targets_by_profile[view.profile.name] ?? []) };
    return view;
  }

  private read(realm: string): unknown {
    const state = this.state();
    if (!state || state.view.realm !== realm) return { ok: false as const };
    return {
      ok: true as const, account: this.viewOf(state), installations: clone(state.installations),
      profileOwner: this.store.get<string>('profile-owner') ?? null,
    };
  }

  private async issue(body: Record<string, unknown>): Promise<unknown> {
    const phase = body.phase === 'stage' || body.phase === 'commit' ? body.phase : 'prepare';
    if (phase === 'prepare') {
      if (this.hooks.pauseCommit) await this.hooks.pauseCommit();
      return { ok: true as const };
    }
    if (phase === 'stage') return this.transition(() => this.stageInstallation(body));
    const covered = this.transition(() => {
      const state = this.state();
      if (!state || !this.authorizationCovered(state, body)) return false;
      this.dropUncommitted();
      return true;
    });
    if (covered) return { ok: false as const, reason: 'reauthorization' as const };
    const staged = this.transition(() => {
      this.dropUncommitted();
      return this.stageInstallation(body);
    });
    if (!staged || typeof staged !== 'object' || !('ok' in staged) || staged.ok !== true) return staged;
    if (this.hooks.failCommit?.()) throw new Error('commit failed');
    return this.transition(() => this.commitInstallation(body));
  }

  private dropUncommitted(): { ok: true } {
    const state = this.state();
    if (!state) return { ok: true as const };
    for (const [id, installation] of Object.entries(state.installations)) {
      if (installation.committed === false) delete state.installations[id];
    }
    this.save(state);
    return { ok: true as const };
  }

  private stageInstallation(body: Record<string, unknown>): unknown {
    const state = this.state();
    const realm = String(body.realm);
    if (!state || !this.live(state, realm)) return { ok: false as const, reason: 'deleted' as const };
    const installation = body.installation as AccountInstallation;
    installation.committed = false;
    if (installation.realm !== realm || state.installations[installation.device_id]) return { ok: false as const, reason: 'rejected' as const };
    state.installations[installation.device_id] = installation;
    this.save(state);
    return { ok: true as const };
  }

  private commitInstallation(body: Record<string, unknown>): unknown {
    const state = this.state();
    const realm = String(body.realm);
    if (!state || !this.live(state, realm)) return { ok: false as const, reason: 'deleted' as const };
    const installation = state.installations[String(body.deviceId)];
    if (!installation || installation.committed !== false) return { ok: false as const, reason: 'rejected' as const };
    if (this.authorizationCovered(state, body)) {
      delete state.installations[installation.device_id];
      this.save(state);
      return { ok: false as const, reason: 'reauthorization' as const };
    }
    const authorizedAt = typeof body.authorizedAt === 'number' ? body.authorizedAt : null;
    if (state.view.credential_issued_at > 0 && authorizedAt !== null && authorizedAt < state.view.credential_issued_at) {
      delete state.installations[installation.device_id];
      this.save(state);
      return { ok: false as const, reason: 'stale' as const };
    }
    if (state.view.installation_count >= Number(body.limit)) return { ok: false as const, reason: 'quota' as const };
    if (state.view.installation_count === 0) {
      if (!digest64(body.primary) || !digest64(body.spare) || body.primary === body.spare) return { ok: false as const, reason: 'rejected' as const };
      state.view.deletion_verifier = body.primary;
      state.view.spare_verifier = body.spare;
    }
    installation.committed = true;
    state.view.installation_count += 1;
    state.view.credential_issued_at = Number(body.issuedAt);
    this.save(state);
    if (!this.store.get('profile-owner') || !this.store.get('subject')) return { ok: false as const, reason: 'pointer' as const };
    return { ok: true as const };
  }

  private load(deviceId: string, realm: string): unknown {
    return this.transition(() => {
      const state = this.state();
      if (!state || state.view.realm !== realm) return { kind: 'none' as const };
      const installation = state.installations[deviceId];
      if (!installation || installation.realm !== realm || installation.committed === false) return { kind: 'none' as const };
      if (state.view.deleted || installation.revoked) return { kind: 'deleted' as const, account: this.viewOf(state), installation: clone(installation) };
      if (installation.provider_revoked) return { kind: 'provider' as const, account: this.viewOf(state), installation: clone(installation) };
      return { kind: 'live' as const, account: this.viewOf(state), installation: clone(installation) };
    });
  }

  private advance(body: Record<string, unknown>): unknown {
    return this.transition(() => {
      const state = this.state();
      const realm = String(body.realm);
      const deviceId = String(body.deviceId);
      if (!state || state.view.realm !== realm) return { kind: 'none' as const };
      const installation = state.installations[deviceId];
      if (!installation || installation.revoked || installation.committed === false || installation.realm !== realm) {
        return state?.view.deleted ? { kind: 'deleted' as const } : { kind: 'none' as const };
      }
      if (state.view.deleted) return { kind: 'deleted' as const, account: this.viewOf(state), installation: clone(installation) };
      const counter = Number(body.counter);
      if (!Number.isSafeInteger(counter) || counter <= installation.counter || counter > installation.counter + 10_000) {
        return { kind: 'reject' as const };
      }
      if (installation.provider_revoked) return { kind: 'provider' as const, account: this.viewOf(state), installation: clone(installation) };
      installation.counter = counter;
      if (typeof body.build === 'string') installation.build = body.build;
      this.save(state);
      return { kind: 'live' as const, account: this.viewOf(state), installation: clone(installation) };
    });
  }

  private revoke(deviceId: string): unknown {
    return this.transition(() => {
      const state = this.state();
      const installation = state?.installations[deviceId];
      if (!state || !installation) return { ok: false as const };
      if (installation.revoked) return { ok: true as const, already: true as const };
      installation.revoked = true;
      state.view.epoch += 1;
      this.save(state);
      return { ok: true as const, already: false as const };
    });
  }

  private withdraw(): unknown {
    return this.transition(() => {
      const state = this.state();
      if (!state) return { ok: false as const };
      if (state.view.deleted) return { ok: true as const, already: true as const };
      for (const installation of Object.values(state.installations)) installation.provider_revoked = true;
      state.view.epoch += 1;
      this.save(state);
      return { ok: true as const, already: false as const };
    });
  }

  private withdrawUntil(eventTime: number): unknown {
    return this.transition(() => {
      const state = this.state();
      if (!state) return { ok: false as const };
      if (state.view.deleted) return { ok: true as const, already: true as const };
      const previous = state.view.consent_cutoff ?? 0;
      const cutoff = Math.max(previous, eventTime);
      state.view.consent_cutoff = cutoff > 0 ? cutoff : null;
      let changed = cutoff !== previous;
      for (const installation of Object.values(state.installations)) {
        if (installation.issued_at <= cutoff && !installation.provider_revoked) {
          installation.provider_revoked = true;
          changed = true;
        }
      }
      if (changed) state.view.epoch += 1;
      this.save(state);
      return { ok: true as const, already: false as const };
    });
  }

  private authorizationCovered(state: AccountState, body: Record<string, unknown>): boolean {
    const cutoff = Math.max(state.view.consent_cutoff ?? 0, Number(body.consentCutoff ?? 0));
    const installation = body.installation as AccountInstallation | undefined;
    const started = Number(body.authorizedAt ?? installation?.issued_at ?? 0);
    return cutoff > 0 && started <= cutoff;
  }

  private acceptance(body: Record<string, unknown>): unknown {
    return this.transition(() => {
      const state = this.state();
      const stored = this.deletionBinding();
      if (!state?.view.deleted || !stored || !this.sameDeletion(stored, body)) return { accepted: false as const };
      return { accepted: true as const, accepted_at: stored.accepted_at };
    });
  }

  private deletionBinding(): DeletionBinding | undefined {
    return this.store.get<DeletionBinding>('deletion-binding');
  }

  private sameDeletion(current: DeletionBinding, body: Record<string, unknown>): boolean {
    return constantTimeEqual(current.receipt_hash, String(body.receiptHash))
      && constantTimeEqual(current.attempt_digest, String(body.attemptDigest))
      && current.generation === Number(body.generation);
  }

  private retire(body: Record<string, unknown>): unknown {
    return this.transition(() => {
      const state = this.state();
      if (!state) return { ok: false as const };
      const digest = body.digest;
      if (!digest64(digest) || !digest64(state.view.deletion_verifier)) return { ok: false as const };
      if (!constantTimeEqual(digest, state.view.deletion_verifier) || Number(body.generation) !== state.view.generation) return { ok: false as const };
      const stored = this.deletionBinding();
      const binding = typeof body.receiptHash === 'string' && typeof body.attemptDigest === 'string'
        ? {
          receipt_hash: body.receiptHash, attempt_digest: body.attemptDigest, generation: Number(body.generation),
          accepted_at: stored?.accepted_at ?? Date.now(),
        }
        : null;
      if (state.view.deleted) {
        if (binding && stored && !this.sameDeletion(stored, body)) return { ok: false as const, reason: 'conflict' as const };
        if (binding && !stored) this.store.put('deletion-binding', binding);
        return {
          ok: true as const, already: true as const, generation: state.view.generation, subjectHash: state.view.subject_hash,
          appleDeleted: state.view.apple_deleted, profile: state.view.profile.name, accountId: state.view.account_id,
          acceptedAt: (stored ?? binding)?.accepted_at,
        };
      }
      if (!this.deletionAllowed(state, body)) return { ok: false as const };
      state.view.deleted = true;
      state.view.apple_deleted = state.view.apple_deleted || Boolean(body.appleDeleted);
      state.view.epoch += 1;
      for (const installation of Object.values(state.installations)) installation.revoked = true;
      if (binding) this.store.put('deletion-binding', binding);
      this.save(state);
      return {
        ok: true as const, already: false as const, generation: state.view.generation, subjectHash: state.view.subject_hash,
        appleDeleted: state.view.apple_deleted, profile: state.view.profile.name, accountId: state.view.account_id,
        acceptedAt: binding?.accepted_at,
      };
    });
  }

  private deletionAllowed(state: AccountState, body: Record<string, unknown>): boolean {
    if (!digest64(body.digest) || !digest64(state.view.deletion_verifier) || !constantTimeEqual(body.digest, state.view.deletion_verifier)) return false;
    if (body.generation !== state.view.generation) return false;
    const installation = state.installations[String(body.deviceId)];
    return Boolean(installation && installation.committed !== false && !installation.revoked && !installation.provider_revoked);
  }

  private providerDelete(appleDeleted: boolean): unknown {
    return this.transition(() => {
      const state = this.state();
      if (!state) return { ok: false as const };
      if (state.view.deleted && state.view.apple_deleted) {
        return { ok: true as const, already: true as const, generation: state.view.generation, profile: state.view.profile.name, appleDeleted: true };
      }
      state.view.deleted = true;
      state.view.apple_deleted = state.view.apple_deleted || appleDeleted;
      state.view.epoch += 1;
      for (const installation of Object.values(state.installations)) installation.revoked = true;
      this.save(state);
      return { ok: true as const, already: false as const, generation: state.view.generation, profile: state.view.profile.name, appleDeleted: state.view.apple_deleted };
    });
  }

  private async targets(body: Record<string, unknown>): Promise<unknown> {
    const realm = String(body.realm);
    const deviceId = String(body.deviceId);
    const name = String(body.profile);
    if (this.hooks.pauseCommit) await this.hooks.pauseCommit();
    return this.transition(() => this.writeTargets(realm, deviceId, name, body.targets as AccountTarget[], body.ifMatch));
  }

  private readTargets(realm: string, deviceId: string, name: string): unknown {
    const state = this.state();
    if (!state || !this.allows(state, realm, deviceId, name)) return { ok: false as const };
    return { ok: true as const, targets: clone(state.view.targets_by_profile[name] ?? []), revision: state.view.target_revision };
  }

  private writeTargets(realm: string, deviceId: string, name: string, targets: AccountTarget[], ifMatch: unknown): { ok: true; targets: AccountTarget[]; revision: number } | { ok: false; status?: 428 | 412 } {
    const state = this.state();
    if (!state || !this.allows(state, realm, deviceId, name)) return { ok: false };
    if (ifMatch == null) return { ok: false, status: 428 };
    if (typeof ifMatch !== 'string' || !oneStrongQuoted(ifMatch, `"${state.view.target_revision}"`)) return { ok: false, status: 412 };
    const next = { ...state.view.targets_by_profile, [name]: targets };
    const total = Object.values(next).reduce((sum, rows) => sum + rows.length, 0);
    if (total > 200) return { ok: false };
    state.view.targets_by_profile = next;
    state.view.target_revision += 1;
    state.view.epoch += 1;
    this.save(state);
    return { ok: true, targets, revision: state.view.target_revision };
  }

  private allows(state: AccountState, realm: string, deviceId: string, name: string): boolean {
    if (!this.live(state, realm) || state.view.profile.name !== name) return false;
    const installation = state.installations[deviceId];
    return Boolean(installation && installation.committed !== false && !installation.revoked && !installation.provider_revoked);
  }

  private log(deviceId: string, count: number): unknown {
    return this.transition(() => {
      const state = this.state();
      const installation = state?.installations[deviceId];
      if (!state || !installation || installation.committed === false || installation.revoked || installation.provider_revoked || state.view.deleted) return { ok: false as const, reason: 'reject' as const };
      if (state.view.log_count + count > 500) return { ok: false as const, reason: 'quota' as const };
      state.view.log_count += count;
      this.save(state);
      return { ok: true as const };
    });
  }

  private async release(body: Record<string, unknown>): Promise<Response> {
    const realm = String(body.realm);
    const deviceId = String(body.deviceId);
    const profile = body.profile === null || body.profile === undefined ? null : String(body.profile);
    const admitted = this.transition(() => this.admitRelease(realm, deviceId, profile));
    if (!admitted) return this.denial(404);
    if (typeof body.key === 'string') {
      const chosen = await this.chooseArtifact(admitted, String(body.key), String(body.version ?? ''));
      if (chosen === 'unavailable') return this.denial(503);
      if (chosen !== 'ok') return this.denial(404);
    }
    return this.streamFrom(body, admitted);
  }

  private admitRelease(realm: string, deviceId: string, profile: string | null): Admission | null {
    const state = this.state();
    if (!state || state.view.realm !== realm || state.view.deleted) return null;
    const admitted = { epoch: state.view.epoch, revision: state.view.target_revision, name: state.view.profile.name };
    if (profile === null) {
      const installation = state.installations[deviceId];
      if (!installation || installation.committed === false || installation.revoked || installation.provider_revoked) return null;
      return admitted;
    }
    if (profile === state.view.profile.name) return this.allows(state, realm, deviceId, profile) ? admitted : null;
    return null;
  }

  private matches(admitted: Admission): boolean {
    const state = this.state();
    return Boolean(state && !state.view.deleted && state.view.epoch === admitted.epoch && state.view.target_revision === admitted.revision && state.view.profile.name === admitted.name);
  }

  private async chooseArtifact(admitted: Admission, key: string, version: string): Promise<'ok' | 'missing' | 'unavailable'> {
    const personal = key.includes('/private/');
    const raw = await this.planManifest(admitted, personal);
    if (raw === 'unavailable') return 'unavailable';
    if (raw === 'missing' || (personal && !admitted.publication)) return 'missing';
    const projected = projectManifest(raw, [admitted.name]);
    if (!projected || projected.version !== version || !allowedPaths(projected).has(key)) return 'missing';
    return this.matches(admitted) ? 'ok' : 'missing';
  }

  private async emitSession(body: Record<string, unknown>): Promise<Response> {
    const realm = String(body.realm);
    const deviceId = String(body.deviceId);
    const built = this.transition(() => this.sessionView(realm, deviceId));
    if (built === 'provider') return Response.json({ code: 'provider_revoked' }, { status: 401, headers: { 'cache-control': 'private, no-store' } });
    if (!built) return this.denial(401);
    if (!this.matches(built.admitted)) return this.denial(401);
    const headers = { 'cache-control': 'private, no-store', 'content-type': 'application/json' };
    if (body.head) return new Response(null, { status: 200, headers });
    return new Response(this.guarded(jsonStream({ ok: true, profile: built.profile, profiles: [built.profile] }), built.admitted), { status: 200, headers });
  }

  private sessionView(realm: string, deviceId: string): { admitted: Admission; profile: AccountProfile } | 'provider' | null {
    const state = this.state();
    const installation = state?.installations[deviceId];
    if (!state || state.view.realm !== realm || state.view.deleted || !installation || installation.committed === false || installation.revoked) return null;
    if (installation.provider_revoked) return 'provider';
    return { admitted: { epoch: state.view.epoch, revision: state.view.target_revision, name: state.view.profile.name }, profile: state.view.profile };
  }

  private async emitManifest(body: Record<string, unknown>): Promise<Response> {
    const admitted = this.transition(() => this.admitRelease(String(body.realm), String(body.deviceId), null));
    if (!admitted) return this.denial(404);
    const raw = await this.planManifest(admitted, true);
    if (raw === 'unavailable') return this.denial(503);
    if (raw === 'missing' || (admitted.publication && !await stillPublished(this.env.SITE, admitted.publication)) || !this.matches(admitted)) return this.denial(404);
    const projected = projectManifest(raw, [admitted.name]);
    if (projected && !admitted.publication && [...allowedPaths(projected)].some((path) => path.includes('/private/'))) {
      return this.denial(503);
    }
    if (!projected) return Response.json({ error: 'malformed' }, { status: 502, headers: { 'cache-control': 'private, no-store' } });
    const headers = { 'cache-control': 'private, no-store', 'content-type': 'application/json' };
    if (body.head) return new Response(null, { status: 200, headers });
    return new Response(this.guarded(jsonStream(projected), admitted), { status: 200, headers });
  }

  private async emitTargets(body: Record<string, unknown>): Promise<Response> {
    const admitted = this.transition(() => this.admitRelease(String(body.realm), String(body.deviceId), String(body.profile)));
    if (!admitted) return this.denial(404);
    const read = this.transition(() => this.readTargets(String(body.realm), String(body.deviceId), String(body.profile)));
    if (!read || typeof read !== 'object' || !('ok' in read) || !read.ok || !this.matches(admitted)) return this.denial(404);
    const payload = read as unknown as { targets: AccountTarget[]; revision: number };
    if (payload.revision !== admitted.revision) return this.denial(404);
    const headers = { 'cache-control': 'private, no-store', 'content-type': 'application/json', etag: `"${admitted.revision}"` };
    if (body.head) return new Response(null, { status: 200, headers });
    return new Response(this.guarded(jsonStream({ targets: payload.targets, revision: admitted.revision }), admitted), { status: 200, headers });
  }

  private denial(status: number): Response {
    return new Response(null, { status, headers: { 'cache-control': 'private, no-store' } });
  }

  private async streamFrom(body: Record<string, unknown>, admitted: Admission): Promise<Response> {
    const key = String(body.key).includes('/private/') ? `protected/${String(body.key)}` : String(body.key);
    const head = Boolean(body.head);
    const inbound = new Headers(body.headers as HeadersInit);
    if (head) {
      let described: R2Object | null = null;
      try {
        described = await this.env.SITE.head(key);
      } catch {
        return this.denial(503);
      }
      if (!described?.httpEtag || !this.matches(admitted)) return this.denial(404);
      return await this.describedResponse(inbound, described, null, admitted);
    }
    let object: R2ObjectBody | null;
    try {
      object = await this.env.SITE.get(key);
    } catch {
      return this.denial(503);
    }
    if (!object?.httpEtag || !this.matches(admitted)) {
      await cancelBody(object);
      return this.denial(404);
    }
    return await this.describedResponse(inbound, object, object, admitted);
  }

  private async planManifest(admitted: Admission, watchPublication: boolean): Promise<unknown | 'missing' | 'unavailable'> {
    try {
      const pointer = await this.env.SITE.get('manifest.json');
      if (!pointer) return 'missing';
      if (!this.matches(admitted)) {
        await cancelBody(pointer);
        return 'missing';
      }
      const publicPlan = await pointer.json();
      const version = manifestVersion(publicPlan);
      if (!version || !/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/.test(version)) return 'unavailable';
      if (!this.matches(admitted)) return 'missing';
      // A website-only publication can reuse a version with older private objects.
      if (publicPlan && typeof publicPlan === 'object' && 'protected_plan' in publicPlan) {
        return publicPlan.protected_plan === false ? publicPlan : 'unavailable';
      }
      // One committed pointer selects both projections. An interrupted upload
      // of a future version cannot replace the active private descriptor.
      const key = `protected/v/${version}/manifest.json`;
      const object = await this.env.SITE.get(key);
      if (!object) return publicPlan; // Pre-W-40 publications have only a website plan.
      if (!this.matches(admitted)) {
        await cancelBody(object);
        return 'missing';
      }
      const protectedPlan = await object.json();
      if (watchPublication) {
        if (!pointer.httpEtag || !object.httpEtag) return 'unavailable';
        admitted.publication = { pointer: pointer.httpEtag, projection: object.httpEtag, key };
      }
      if (!this.matches(admitted)) return 'missing';
      return manifestVersion(protectedPlan) === version ? protectedPlan : 'unavailable';
    } catch {
      return 'unavailable';
    }
  }

  private async describedResponse(inbound: Headers, described: { httpEtag: string; size: number; uploaded?: Date; httpMetadata?: { contentType?: string } }, object: R2ObjectBody | null, admitted: Admission): Promise<Response> {
    const headers = new Headers({ 'cache-control': 'private, no-store' });
    headers.set('content-type', described.httpMetadata?.contentType ?? 'application/octet-stream');
    headers.set('etag', described.httpEtag);
    if (described.uploaded) headers.set('last-modified', httpDate(described.uploaded));
    const offered = inbound.get('if-none-match');
    const unchanged = offered !== null
      ? offered.length > 0 && weakMatch(offered, described.httpEtag)
      : notModifiedSince(inbound.get('if-modified-since'), described.uploaded);
    if (unchanged || !object) {
      await cancelBody(object);
      if ((admitted.publication && !await stillPublished(this.env.SITE, admitted.publication)) || !this.matches(admitted)) return this.denial(404);
      return new Response(null, { status: unchanged ? 304 : 200, headers });
    }
    const reader = readerFrom(object).getReader();
    let staged: Awaited<ReturnType<typeof takeChunk>>;
    try {
      staged = await takeChunk(reader, null);
    } catch {
      await reader.cancel().catch(() => {});
      return this.denial(503);
    }
    if ((admitted.publication && !await stillPublished(this.env.SITE, admitted.publication)) || !this.matches(admitted)) {
      await reader.cancel().catch(() => {});
      return this.denial(404);
    }
    return new Response(this.guardedReader(reader, admitted, staged), { status: 200, headers });
  }

  private guarded(source: ReadableStream<Uint8Array>, admitted: Admission): ReadableStream<Uint8Array> {
    return this.guardedReader(source.getReader(), admitted);
  }

  private guardedReader(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    admitted: Admission,
    staged?: Awaited<ReturnType<typeof takeChunk>>,
  ): ReadableStream<Uint8Array> {
    let carry: Uint8Array | null = null;
    const closed = () => this.epoch !== admitted.epoch || this.revision !== admitted.revision;
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        if (closed()) {
          controller.error(new Error('authorization_closed'));
          await reader.cancel();
          return;
        }
        const next = staged ?? await takeChunk(reader, carry);
        staged = undefined;
        carry = next.rest;
        if ((next.chunk && admitted.publication && !await stillPublished(this.env.SITE, admitted.publication)) || closed()) {
          controller.error(new Error('authorization_closed'));
          await reader.cancel();
          return;
        }
        if (!next.chunk) {
          controller.close();
          await reader.cancel();
          return;
        }
        controller.enqueue(next.chunk);
      },
      cancel: async () => { await reader.cancel(); },
    }, { highWaterMark: 0 });
  }
}

function concat(parts: Uint8Array[]): Uint8Array {
  const size = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const merged = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.byteLength;
  }
  return merged;
}

async function takeChunk(reader: ReadableStreamDefaultReader<Uint8Array>, carry: Uint8Array | null): Promise<{ chunk: Uint8Array | null; rest: Uint8Array | null }> {
  const parts: Uint8Array[] = [];
  if (carry && carry.byteLength > 0) parts.push(carry);
  let total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  if (total >= RELEASE_CHUNK_BYTES) {
    const merged = concat(parts);
    return { chunk: merged.subarray(0, RELEASE_CHUNK_BYTES), rest: merged.subarray(RELEASE_CHUNK_BYTES) };
  }
  while (total < RELEASE_CHUNK_BYTES) {
    const next = await reader.read();
    if (next.done) break;
    parts.push(next.value);
    total += next.value.byteLength;
  }
  if (parts.length === 0 || total === 0) return { chunk: null, rest: null };
  const merged = concat(parts);
  const size = Math.min(RELEASE_CHUNK_BYTES, merged.byteLength);
  return { chunk: merged.subarray(0, size), rest: merged.byteLength > size ? merged.subarray(size) : null };
}

function jsonStream(value: unknown): ReadableStream<Uint8Array> {
  return readerFrom({ body: JSON.stringify(value) });
}

async function cancelBody(object: { body?: unknown } | null): Promise<void> {
  if (object?.body instanceof ReadableStream) await object.body.cancel();
}

function readerFrom(object: { body?: unknown }): ReadableStream<Uint8Array> {
  if (object.body instanceof ReadableStream) return object.body as ReadableStream<Uint8Array>;
  const raw = typeof object.body === 'string' ? object.body : '';
  const encoded = new TextEncoder().encode(raw);
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= encoded.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(offset + RELEASE_CHUNK_BYTES, encoded.byteLength);
      controller.enqueue(encoded.subarray(offset, end));
      offset = end;
    },
  }, { highWaterMark: 0 });
}

function artifactEntry(value: unknown): value is { path: string; sha256: string; bytes: number } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.path === 'string' && typeof record.sha256 === 'string' && typeof record.bytes === 'number'
    && Object.keys(record).every((key) => key === 'path' || key === 'sha256' || key === 'bytes');
}

function manifestVersion(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') return null;
  const version = (raw as { version?: unknown }).version;
  return typeof version === 'string' ? version : null;
}

function projectManifest(raw: unknown, names: string[]): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const manifest = raw as Record<string, unknown>;
  if (typeof manifest.version !== 'string' || !manifest.artifacts || typeof manifest.artifacts !== 'object' || Array.isArray(manifest.artifacts)) return null;
  const artifacts = manifest.artifacts as Record<string, unknown>;
  const projected: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(artifacts)) {
    if (key === 'profiles') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
      const kept: Record<string, unknown> = {};
      for (const name of names) {
        const block = (value as Record<string, unknown>)[name];
        if (block && typeof block === 'object' && !Array.isArray(block)) kept[name] = block;
      }
      projected.profiles = kept;
    } else if (artifactEntry(value)) {
      projected[key] = value;
    }
  }
  return { ...manifest, artifacts: projected };
}

function allowedPaths(projected: Record<string, unknown>): Set<string> {
  const paths = new Set<string>();
  const artifacts = projected.artifacts;
  if (!artifacts || typeof artifacts !== 'object' || Array.isArray(artifacts)) return paths;
  for (const [key, value] of Object.entries(artifacts as Record<string, unknown>)) {
    if (key === 'profiles' && value && typeof value === 'object') {
      for (const block of Object.values(value as Record<string, unknown>)) {
        if (!block || typeof block !== 'object') continue;
        for (const entry of Object.values(block as Record<string, unknown>)) {
          if (artifactEntry(entry)) paths.add(entry.path);
        }
      }
    } else if (artifactEntry(value)) {
      paths.add(value.path);
    }
  }
  return paths;
}

function etagc(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code === 0x21 || (code >= 0x23 && code <= 0x7e) || (code >= 0x80 && code <= 0xff)) continue;
    return false;
  }
  return true;
}

function etagValue(token: string): { weak: boolean; tag: string } | null {
  const trimmed = token.trim();
  const weak = trimmed.startsWith('W/');
  const body = weak ? trimmed.slice(2) : trimmed;
  if (body.length < 2 || body[0] !== '"' || body[body.length - 1] !== '"') return null;
  const tag = body.slice(1, -1);
  if (!etagc(tag)) return null;
  return { weak, tag };
}

function splitEtags(header: string): string[] | null {
  const source = header.trim();
  if (source === '*') return ['*'];
  const tags: string[] = [];
  let index = 0;
  let needSeparator = false;
  const skip = () => {
    while (source[index] === ' ' || source[index] === '\t') index += 1;
  };
  while (index < source.length) {
    skip();
    if (index >= source.length) break;
    if (source[index] === ',') {
      index += 1;
      needSeparator = false;
      continue;
    }
    if (needSeparator) return null;
    let weak = false;
    if (source.startsWith('W/', index)) {
      weak = true;
      index += 2;
    }
    if (source[index] !== '"') return null;
    index += 1;
    let tag = '';
    while (index < source.length && source[index] !== '"') {
      const char = source[index] ?? '';
      if (!etagc(char)) return null;
      tag += char;
      index += 1;
    }
    if (source[index] !== '"') return null;
    index += 1;
    tags.push(`${weak ? 'W/' : ''}"${tag}"`);
    needSeparator = true;
  }
  return tags.length > 0 ? tags : null;
}

function oneStrongQuoted(header: string, current: string): boolean {
  const offered = etagValue(header);
  const stored = etagValue(current);
  return Boolean(offered && stored && !offered.weak && offered.tag === stored.tag);
}

function weakMatch(header: string, current: string): boolean {
  const tags = splitEtags(header);
  if (!tags) return false;
  if (tags.length === 1 && tags[0] === '*') return true;
  const stored = etagValue(current);
  if (!stored) return false;
  return tags.some((part) => {
    const offered = etagValue(part);
    return Boolean(offered && offered.tag === stored.tag);
  });
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const WEEKDAYS_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS: Record<string, number> = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

function calendarMs(year: number, month: number, day: number, hour: number, minute: number, second: number, weekday: number): number | null {
  if (month < 0 || month > 11 || day < 1 || day > daysInMonth(year, month)) return null;
  if (hour > 23 || minute > 59 || second > 60) return null;
  const ms = Date.UTC(year, month, day, hour, minute, second === 60 ? 59 : second);
  if (new Date(ms).getUTCDay() !== weekday) return null;
  return ms;
}

function httpDateMs(header: string): number | null {
  const imf = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(header);
  if (imf?.[1] && imf[2] && imf[3] && imf[4] && imf[5] && imf[6] && imf[7]) {
    return calendarMs(Number(imf[4]), MONTHS[imf[3]] ?? -1, Number(imf[2]), Number(imf[5]), Number(imf[6]), Number(imf[7]), WEEKDAYS.indexOf(imf[1]));
  }
  const rfc = /^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(header);
  if (rfc?.[1] && rfc[2] && rfc[3] && rfc[4] && rfc[5] && rfc[6] && rfc[7]) {
    const month = MONTHS[rfc[3]] ?? -1;
    const year = rfc850Year(Number(rfc[4]), month, Number(rfc[2]), Number(rfc[5]), Number(rfc[6]), Number(rfc[7]));
    return calendarMs(year, month, Number(rfc[2]), Number(rfc[5]), Number(rfc[6]), Number(rfc[7]), WEEKDAYS_LONG.indexOf(rfc[1]));
  }
  const asc = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([\d ]\d) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/.exec(header);
  if (asc?.[1] && asc[2] && asc[3] && asc[4] && asc[5] && asc[6] && asc[7]) {
    return calendarMs(Number(asc[7]), MONTHS[asc[2]] ?? -1, Number(asc[3]), Number(asc[4]), Number(asc[5]), Number(asc[6]), WEEKDAYS.indexOf(asc[1]));
  }
  return null;
}

function rfc850Year(yy: number, month: number, day: number, hour: number, minute: number, second: number): number {
  const now = new Date();
  const horizon = Date.UTC(now.getUTCFullYear() + 50, now.getUTCMonth(), now.getUTCDate(), now.getUTCHours(), now.getUTCMinutes(), now.getUTCSeconds(), now.getUTCMilliseconds());
  const century = Math.floor(new Date(horizon).getUTCFullYear() / 100) * 100;
  const year = century + yy;
  const candidate = Date.UTC(year, month, day, hour, minute, second === 60 ? 59 : second);
  return candidate > horizon ? year - 100 : year;
}

function notModifiedSince(header: string | null, uploaded: Date | undefined): boolean {
  if (!header || !uploaded) return false;
  const since = httpDateMs(header);
  if (since === null) return false;
  return second(uploaded.getTime()) <= second(since);
}

function second(ms: number): number {
  return Math.floor(ms / 1000);
}

function httpDate(uploaded: Date): string {
  return new Date(second(uploaded.getTime()) * 1000).toUTCString();
}

function digest64(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

class MemoryStore implements SyncStore {
  private map = new Map<string, unknown>();

  get<T>(key: string): T | undefined {
    const value = this.map.get(key);
    return value === undefined ? undefined : clone(value as T);
  }

  put<T>(key: string, value: T): void {
    this.map.set(key, clone(value));
  }

  transactionSync<T>(run: () => T): T {
    const snapshot = new Map(this.map);
    try {
      return run();
    } catch (error) {
      this.map = snapshot;
      throw error;
    }
  }

  dump(): Map<string, unknown> {
    return new Map(this.map);
  }
}

class DoStore implements SyncStore {
  constructor(private readonly storage: DurableObjectStorage) {}

  private rows(key: string): { value: string }[] {
    return this.storage.sql.exec<{ value: string }>('SELECT value FROM opd_state WHERE key = ?', key).toArray();
  }

  get<T>(key: string): T | undefined {
    const found = this.rows(key);
    return found.length === 0 ? undefined : JSON.parse(found[0]!.value) as T;
  }

  put<T>(key: string, value: T): void {
    this.storage.sql.exec(
      'INSERT INTO opd_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      key, JSON.stringify(value),
    );
  }

  transactionSync<T>(run: () => T): T {
    return this.storage.transactionSync(() => {
      this.storage.sql.exec('CREATE TABLE IF NOT EXISTS opd_state (key TEXT PRIMARY KEY, value TEXT)');
      return run();
    });
  }
}

export class AccountDirectory {
  ops = 0;
  pauseCommit: (() => Promise<void>) | null = null;
  failCommit = false;
  private readonly objects = new Map<string, { gate: AccountGate; store: MemoryStore }>();

  constructor(private readonly env: DeviceEnv) {}

  namespace(): DurableObjectNamespace {
    return {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: (id: DurableObjectId) => {
        const name = String(id);
        return { fetch: (input: RequestInfo | URL, init?: RequestInit) => this.fetch(name, input, init) };
      },
    } as unknown as DurableObjectNamespace;
  }

  dumps(): Map<string, unknown>[] {
    return [...this.objects.values()].map((entry) => entry.store.dump());
  }

  private object(name: string): AccountGate {
    const found = this.objects.get(name);
    if (found) return found.gate;
    const store = new MemoryStore();
    const gate = new AccountGate(store, this.env, {
      pauseCommit: () => this.pauseCommit?.() ?? null,
      failCommit: () => {
        const fail = this.failCommit;
        this.failCommit = false;
        return fail;
      },
      noteOp: () => { this.ops += 1; },
    });
    this.objects.set(name, { gate, store });
    return gate;
  }

  private fetch(name: string, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    return this.object(name).fetch(new Request(input, init));
  }
}

export class DeviceAccount implements DurableObject {
  private readonly gate: AccountGate;

  constructor(state: DurableObjectState, env: DeviceEnv) {
    this.gate = new AccountGate(new DoStore(state.storage), env);
  }

  fetch(request: Request): Promise<Response> {
    return this.gate.fetch(request);
  }
}
