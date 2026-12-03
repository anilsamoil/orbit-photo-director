import { constantTimeEqual } from './shared';
import type { DeviceEnv } from './device-auth';

export const RELEASE_CHUNK_BYTES = 64 * 1024;

export interface AccountProfile { name: string; displayName: string }
export interface AccountTarget { id: string; name: string; lat: number; lon: number }
export interface AccountGrant extends AccountProfile { ownerAccountId: string | null }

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
  pending?: boolean;
}

export interface AccountView {
  account_id: string;
  generation: number;
  provider: 'google' | 'apple';
  issuer: string;
  subject_hash: string;
  profile: AccountProfile;
  grants: AccountProfile[];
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
}

interface ReaderRow { accountId: string; revoked: boolean; providerRevoked: boolean }

interface AccountState {
  view: AccountView;
  installations: Record<string, AccountInstallation>;
  readers: Record<string, ReaderRow>;
  grantsHeld: AccountGrant[];
  grantsGiven: string[];
  fenceOwners: { ownerId: string; profile: string }[];
  cleared: string[];
  retirementPending: boolean;
  providerPending: boolean;
}

interface SyncStore {
  get<T>(key: string): T | undefined;
  put<T>(key: string, value: T): void;
  transactionSync<T>(run: () => T): T;
}

interface GateHooks {
  pauseCommit: (() => Promise<void> | null) | null;
  noteOp: () => void;
  failOn: () => string | null;
}

const EMPTY_HOOKS: GateHooks = { pauseCommit: null, noteOp: () => {}, failOn: () => null };

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export class AccountGate {
  epoch = 0;
  private readonly hooks: GateHooks;

  constructor(private readonly store: SyncStore, private readonly env: DeviceEnv, hooks: GateHooks = EMPTY_HOOKS) {
    this.hooks = hooks;
  }

  private transition<T>(run: () => T): T {
    this.hooks.noteOp();
    return this.store.transactionSync(() => {
      const result = run();
      const state = this.store.get<AccountState>('account');
      if (state) this.epoch = state.view.epoch;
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
    this.epoch = state.view.epoch;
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
      case 'begin-revoke': return this.beginRevoke(String(body.deviceId));
      case 'commit-revoke': return this.commitRevoke(String(body.deviceId));
      case 'begin-provider': return this.beginProvider();
      case 'commit-provider': return this.commitProvider();
      case 'begin-retire': return this.beginRetire(body);
      case 'commit-retire': return this.commitRetire(body);
      case 'provider-delete': return this.providerDelete(Boolean(body.appleDeleted));
      case 'note-owner': return this.noteOwner(String(body.ownerId), String(body.profile));
      case 'route-profile': return this.routeProfile(String(body.profile));
      case 'forget-owner': return this.forgetOwner(String(body.ownerId));
      case 'add-grant': return this.addGrant(body.grant as AccountGrant);
      case 'drop-grant': return this.dropGrant(String(body.profile));
      case 'grant-reader': return this.grantReader(body);
      case 'fence': return this.fence(String(body.deviceId), String(body.accountId));
      case 'may-read': return this.mayRead(String(body.deviceId), String(body.realm));
      case 'forget-reader': return this.forgetReader(String(body.deviceId));
      case 'mark-reader': return this.markReader(String(body.deviceId), body);
      case 'targets': return await this.targets(body);
      case 'log': return this.log(String(body.deviceId), Number(body.count));
      case 'epoch': return { epoch: this.epochOf(String(body.realm)) };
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
        const state: AccountState = {
          view, installations: {}, readers: {}, grantsHeld: [], grantsGiven: [], fenceOwners: [], cleared: [],
          retirementPending: false, providerPending: false,
        };
        this.save(state);
        return { ok: true as const, account: this.viewOf(state) };
      });
    } catch {
      return { ok: false as const, reason: 'failed' as const };
    }
  }

  private viewOf(state: AccountState): AccountView {
    const view = clone(state.view);
    view.grants = state.grantsHeld.map((grant) => ({ name: grant.name, displayName: grant.displayName }));
    view.targets_by_profile = { [view.profile.name]: clone(state.view.targets_by_profile[view.profile.name] ?? []) };
    return view;
  }

  private read(realm: string): unknown {
    const state = this.state();
    if (!state || state.view.realm !== realm) return { ok: false as const };
    return {
      ok: true as const, account: this.viewOf(state), grantsHeld: clone(state.grantsHeld),
      grantsGiven: [...state.grantsGiven], fenceOwners: [...state.fenceOwners], installations: clone(state.installations),
      profileOwner: this.store.get<string>('profile-owner') ?? null,
    };
  }

  private issue(body: Record<string, unknown>): unknown {
    return this.transition(() => {
      const state = this.state();
      const realm = String(body.realm);
      if (!state || !this.live(state, realm)) return { ok: false as const, reason: 'deleted' as const };
      if (state.view.installation_count >= Number(body.limit)) return { ok: false as const, reason: 'quota' as const };
      const installation = body.installation as AccountInstallation;
      if (installation.realm !== realm || state.installations[installation.device_id]) return { ok: false as const, reason: 'rejected' as const };
      state.installations[installation.device_id] = installation;
      state.readers[installation.device_id] = { accountId: state.view.account_id, revoked: false, providerRevoked: false };
      state.view.installation_count += 1;
      state.view.credential_issued_at = installation.issued_at;
      this.save(state);
      if (!this.store.get('profile-owner') || !this.store.get('subject')) return { ok: false as const, reason: 'pointer' as const };
      return { ok: true as const, fenceOwners: state.fenceOwners.map((item) => item.ownerId) };
    });
  }

  private load(deviceId: string, realm: string): unknown {
    return this.transition(() => {
      const state = this.state();
      if (!state || state.view.realm !== realm) return { kind: 'none' as const };
      const installation = state.installations[deviceId];
      if (!installation || installation.realm !== realm) return { kind: 'none' as const };
      if (state.view.deleted || installation.revoked) return { kind: 'deleted' as const, account: this.viewOf(state), installation: clone(installation) };
      if (installation.provider_revoked) return { kind: 'provider' as const, account: this.viewOf(state), installation: clone(installation) };
      if (installation.pending || state.retirementPending) return { kind: 'none' as const };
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
      if (!installation || installation.revoked || installation.realm !== realm) {
        return state?.view.deleted ? { kind: 'deleted' as const } : { kind: 'none' as const };
      }
      if (state.view.deleted) return { kind: 'deleted' as const, account: this.viewOf(state), installation: clone(installation) };
      const counter = Number(body.counter);
      if (!Number.isSafeInteger(counter) || counter <= installation.counter || counter > installation.counter + 10_000) {
        return { kind: 'reject' as const };
      }
      if (installation.provider_revoked) return { kind: 'provider' as const, account: this.viewOf(state), installation: clone(installation) };
      if (installation.pending || state.retirementPending || state.providerPending) return { kind: 'none' as const };
      installation.counter = counter;
      if (typeof body.build === 'string') installation.build = body.build;
      this.save(state);
      return { kind: 'live' as const, account: this.viewOf(state), installation: clone(installation) };
    });
  }

  private beginRevoke(deviceId: string): unknown {
    return this.transition(() => {
      const state = this.state();
      const installation = state?.installations[deviceId];
      if (!state || !installation || installation.revoked) return { ok: false as const };
      installation.pending = true;
      state.view.epoch += 1;
      this.save(state);
      return { ok: true as const, fenceOwners: state.fenceOwners.map((item) => item.ownerId), deviceIds: [deviceId] };
    });
  }

  private commitRevoke(deviceId: string): unknown {
    return this.transition(() => {
      const state = this.state();
      const installation = state?.installations[deviceId];
      if (!state || !installation || !installation.pending) return { ok: false as const };
      installation.revoked = true;
      installation.pending = false;
      const reader = state.readers[deviceId];
      if (reader && reader.accountId === state.view.account_id) reader.revoked = true;
      state.view.epoch += 1;
      this.save(state);
      return { ok: true as const };
    });
  }

  private beginProvider(): unknown {
    return this.transition(() => {
      const state = this.state();
      if (!state) return { ok: false as const };
      state.providerPending = true;
      const deviceIds = Object.keys(state.installations);
      for (const installation of Object.values(state.installations)) installation.pending = true;
      state.view.epoch += 1;
      this.save(state);
      return { ok: true as const, fenceOwners: state.fenceOwners.map((item) => item.ownerId), deviceIds };
    });
  }

  private commitProvider(): unknown {
    return this.transition(() => {
      const state = this.state();
      if (!state || !state.providerPending) return { ok: false as const };
      for (const installation of Object.values(state.installations)) {
        installation.provider_revoked = true;
        installation.pending = false;
      }
      for (const reader of Object.values(state.readers)) {
        if (reader.accountId === state.view.account_id) reader.providerRevoked = true;
      }
      state.providerPending = false;
      state.view.epoch += 1;
      this.save(state);
      return { ok: true as const };
    });
  }

  private beginRetire(body: Record<string, unknown>): unknown {
    return this.transition(() => {
      const state = this.state();
      if (!state || state.view.deleted || !this.deletionAllowed(state, body)) return { ok: false as const };
      state.retirementPending = true;
      state.view.epoch += 1;
      this.save(state);
      return { ok: true as const, fenceOwners: state.fenceOwners.map((item) => item.ownerId), deviceIds: Object.keys(state.installations) };
    });
  }

  private commitRetire(body: Record<string, unknown>): unknown {
    return this.transition(() => {
      const state = this.state();
      if (!state || !state.retirementPending || !this.deletionAllowed(state, body)) {
        if (state?.retirementPending) {
          state.retirementPending = false;
          this.save(state);
        }
        return { ok: false as const };
      }
      state.view.deleted = true;
      state.view.apple_deleted = state.view.apple_deleted || Boolean(body.appleDeleted);
      state.retirementPending = false;
      state.view.epoch += 1;
      for (const installation of Object.values(state.installations)) installation.revoked = true;
      this.save(state);
      return { ok: true as const, generation: state.view.generation, subjectHash: state.view.subject_hash, appleDeleted: state.view.apple_deleted, profile: state.view.profile.name };
    });
  }

  private deletionAllowed(state: AccountState, body: Record<string, unknown>): boolean {
    if (typeof body.digest !== 'string' || !constantTimeEqual(body.digest, state.view.deletion_verifier)) return false;
    if (body.generation !== state.view.generation) return false;
    const installation = state.installations[String(body.deviceId)];
    return Boolean(installation && !installation.revoked && !installation.provider_revoked);
  }

  private providerDelete(appleDeleted: boolean): unknown {
    return this.transition(() => {
      const state = this.state();
      if (!state) return { ok: false as const };
      state.view.deleted = true;
      state.view.apple_deleted = state.view.apple_deleted || appleDeleted;
      state.view.epoch += 1;
      for (const installation of Object.values(state.installations)) installation.revoked = true;
      this.save(state);
      return { ok: true as const, fenceOwners: state.fenceOwners.map((item) => item.ownerId), deviceIds: Object.keys(state.installations), generation: state.view.generation, profile: state.view.profile.name, appleDeleted: state.view.apple_deleted };
    });
  }

  private noteOwner(ownerId: string, profile: string): unknown {
    return this.transition(() => {
      const state = this.state();
      if (!state || state.view.deleted || state.retirementPending) return { ok: false as const };
      if (!state.fenceOwners.some((item) => item.ownerId === ownerId && item.profile === profile)) state.fenceOwners.push({ ownerId, profile });
      this.save(state);
      return { ok: true as const, installations: clone(state.installations) };
    });
  }

  private forgetOwner(ownerId: string): unknown {
    return this.transition(() => {
      const state = this.state();
      if (!state) return { ok: false as const };
      state.fenceOwners = state.fenceOwners.filter((item) => item.ownerId !== ownerId);
      this.save(state);
      return { ok: true as const };
    });
  }

  private routeProfile(profile: string): unknown {
    const state = this.state();
    if (!state) return { ownerId: null };
    if (profile === state.view.profile.name) return { ownerId: state.view.account_id };
    const fence = state.fenceOwners.find((item) => item.profile === profile);
    if (fence) return { ownerId: fence.ownerId };
    if (state.grantsHeld.some((grant) => grant.name === profile)) return { ownerId: state.view.account_id };
    return { ownerId: null };
  }

  private dropGrant(profile: string): unknown {
    return this.transition(() => {
      const state = this.state();
      if (!state) return { ok: false as const };
      state.grantsHeld = state.grantsHeld.filter((grant) => grant.name !== profile);
      state.view.epoch += 1;
      this.save(state);
      return { ok: true as const };
    });
  }

  private addGrant(grant: AccountGrant): unknown {
    return this.transition(() => {
      const state = this.state();
      if (!state || state.view.deleted) return { ok: false as const };
      if (grant.ownerAccountId) return { ok: false as const };
      state.grantsHeld = state.grantsHeld.filter((item) => item.name !== grant.name);
      state.grantsHeld.push(grant);
      state.view.epoch += 1;
      this.save(state);
      return { ok: true as const, installations: clone(state.installations) };
    });
  }

  private grantReader(body: Record<string, unknown>): unknown {
    return this.transition(() => {
      const state = this.state();
      if (!state || state.view.deleted) return { ok: false as const };
      const accountId = String(body.accountId);
      const deviceIds = Array.isArray(body.deviceIds) ? body.deviceIds as string[] : [];
      const fresh = deviceIds.filter((deviceId) => !state.cleared.includes(deviceId));
      if (fresh.length === 0) return { ok: false as const };
      if (!state.grantsGiven.includes(accountId)) state.grantsGiven.push(accountId);
      for (const deviceId of fresh) {
        state.readers[deviceId] = { accountId, revoked: false, providerRevoked: false };
      }
      state.view.epoch += 1;
      this.save(state);
      return { ok: true as const };
    });
  }

  private fence(deviceId: string, accountId: string): unknown {
    return this.transition(() => {
      const state = this.state();
      if (!state || !deviceId) return { ok: false as const };
      state.readers[deviceId] = { accountId, revoked: true, providerRevoked: true };
      if (!state.cleared.includes(deviceId)) state.cleared.push(deviceId);
      state.view.epoch += 1;
      this.save(state);
      return { ok: true as const };
    });
  }

  private forgetReader(deviceId: string): unknown {
    return this.transition(() => {
      const state = this.state();
      if (!state || !state.readers[deviceId]) return { ok: false as const };
      const accountId = state.readers[deviceId].accountId;
      delete state.readers[deviceId];
      if (!Object.values(state.readers).some((reader) => reader.accountId === accountId)) {
        state.grantsGiven = state.grantsGiven.filter((id) => id !== accountId);
      }
      state.view.epoch += 1;
      this.save(state);
      return { ok: true as const };
    });
  }

  private markReader(deviceId: string, body: Record<string, unknown>): unknown {
    return this.transition(() => {
      const state = this.state();
      const reader = state?.readers[deviceId];
      if (!state || !reader) return { ok: false as const };
      if (body.revoked === true) reader.revoked = true;
      if (body.providerRevoked === true) reader.providerRevoked = true;
      state.view.epoch += 1;
      this.save(state);
      return { ok: true as const };
    });
  }

  private async targets(body: Record<string, unknown>): Promise<unknown> {
    const realm = String(body.realm);
    const deviceId = String(body.deviceId);
    const name = String(body.profile);
    if (body.method === 'GET') {
      return this.transition(() => this.readTargets(realm, deviceId, name));
    }
    const previous = this.transition(() => {
      const state = this.state();
      if (!state || state.view.realm !== realm) return null;
      return clone(state.view.targets_by_profile[state.view.profile.name] ?? []);
    });
    if (this.hooks.pauseCommit) await this.hooks.pauseCommit();
    const saved = this.transition(() => this.writeTargets(realm, deviceId, name, body.targets as AccountTarget[], body.revision));
    if (!saved.ok) return { ...saved, previous };
    return saved;
  }

  private readTargets(realm: string, deviceId: string, name: string): unknown {
    const state = this.state();
    if (!state || !this.allows(state, realm, deviceId, name)) return { ok: false as const };
    return { ok: true as const, targets: clone(state.view.targets_by_profile[name] ?? []), revision: state.view.target_revision };
  }

  private writeTargets(realm: string, deviceId: string, name: string, targets: AccountTarget[], revision: unknown): { ok: true; targets: AccountTarget[]; revision: number } | { ok: false; conflict?: boolean; previous?: AccountTarget[] } {
    const state = this.state();
    if (!state || !this.allows(state, realm, deviceId, name)) return { ok: false };
    if (typeof revision !== 'number' || revision !== state.view.target_revision) return { ok: false, conflict: typeof revision === 'number' };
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
    if (!this.live(state, realm) || state.retirementPending || state.view.profile.name !== name) return false;
    const reader = state.readers[deviceId];
    if (!reader || reader.revoked || reader.providerRevoked) return false;
    if (reader.accountId === state.view.account_id) {
      const installation = state.installations[deviceId];
      return Boolean(installation && !installation.revoked && !installation.pending && !installation.provider_revoked);
    }
    return state.grantsGiven.includes(reader.accountId) && !state.cleared.includes(deviceId);
  }

  private log(deviceId: string, count: number): unknown {
    return this.transition(() => {
      const state = this.state();
      const installation = state?.installations[deviceId];
      if (!state || !installation || installation.revoked || installation.pending || installation.provider_revoked || state.view.deleted) return { ok: false as const, reason: 'reject' as const };
      if (state.view.log_count + count > 500) return { ok: false as const, reason: 'quota' as const };
      state.view.log_count += count;
      this.save(state);
      return { ok: true as const };
    });
  }

  private epochOf(realm: string): number {
    const state = this.state();
    if (!state || state.view.realm !== realm) return -1;
    return state.view.epoch;
  }

  private async release(body: Record<string, unknown>): Promise<Response> {
    const realm = String(body.realm);
    const deviceId = String(body.deviceId);
    const profile = body.profile === null ? null : String(body.profile);
    const admitted = this.transition(() => this.admitRelease(realm, deviceId, profile));
    if (admitted === null) return new Response(null, { status: 404, headers: { 'cache-control': 'private, no-store' } });
    return this.streamFrom(body, admitted);
  }

  private admitRelease(realm: string, deviceId: string, profile: string | null): number | null {
    const state = this.state();
    if (!state || state.view.realm !== realm || state.view.deleted || state.retirementPending) return null;
    if (profile === null) {
      const installation = state.installations[deviceId];
      if (!installation || installation.revoked || installation.pending || installation.provider_revoked) return null;
      return state.view.epoch;
    }
    if (profile === state.view.profile.name) return this.allows(state, realm, deviceId, profile) ? state.view.epoch : null;
    const held = state.grantsHeld.some((grant) => grant.name === profile);
    const installation = state.installations[deviceId];
    if (!held || !installation || installation.revoked || installation.pending || installation.provider_revoked) return null;
    return state.view.epoch;
  }

  private mayRead(deviceId: string, realm: string): unknown {
    return this.transition(() => {
      const state = this.state();
      if (!state || !this.allows(state, realm, deviceId, state.view.profile.name)) return { ok: false as const };
      return { ok: true as const, profile: state.view.profile };
    });
  }

  private async emitSession(body: Record<string, unknown>): Promise<Response> {
    const realm = String(body.realm);
    const deviceId = String(body.deviceId);
    const names = await this.profileNames(realm, deviceId);
    const built = this.transition(() => {
      const state = this.state();
      const installation = state?.installations[deviceId];
      if (!state || state.view.realm !== realm || state.view.deleted || !installation || installation.revoked) return null;
      if (installation.provider_revoked) return 'provider' as const;
      if (installation.pending || state.retirementPending) return null;
      return { epoch: state.view.epoch, profile: state.view.profile };
    });
    if (built === 'provider') return Response.json({ code: 'provider_revoked' }, { status: 401, headers: { 'cache-control': 'private, no-store' } });
    if (!built || this.epoch !== built.epoch) return this.denial(401);
    const headers = { 'cache-control': 'private, no-store' };
    if (body.head) return new Response(null, { status: 200, headers });
    return Response.json({ ok: true, profile: built.profile, profiles: [built.profile, ...names.filter((name) => name.name !== built.profile.name)] }, { headers });
  }

  private async profileNames(realm: string, deviceId: string): Promise<AccountProfile[]> {
    const state = this.state();
    if (!state) return [];
    const names = state.grantsHeld.map((grant) => ({ name: grant.name, displayName: grant.displayName }));
    const prefix = realm === 'fixture' ? '_fx' : '_device';
    for (const owner of state.fenceOwners) {
      const ownerId = owner.ownerId;
      if (!this.env.DEVICE_ACCOUNTS) continue;
      const id = this.env.DEVICE_ACCOUNTS.idFromName(`${prefix}:${ownerId}`);
      const response = await this.env.DEVICE_ACCOUNTS.get(id).fetch('https://account.internal/', {
        method: 'POST', body: JSON.stringify({ op: 'may-read', deviceId, realm }),
      });
      const allowed = await response.json() as { ok?: boolean; profile?: AccountProfile };
      if (allowed.ok && allowed.profile) names.push(allowed.profile);
    }
    return names;
  }

  private async emitManifest(body: Record<string, unknown>): Promise<Response> {
    const realm = String(body.realm);
    const deviceId = String(body.deviceId);
    let raw: unknown = null;
    try {
      const obj = await this.env.SITE.get('manifest.json');
      raw = obj ? await obj.json() : null;
    } catch {
      return this.denial(503);
    }
    if (!raw) return this.denial(404);
    const names = await this.profileNames(realm, deviceId);
    const built = this.transition(() => {
      const state = this.state();
      const installation = state?.installations[deviceId];
      if (!state || state.view.realm !== realm || state.view.deleted || !installation || installation.revoked || installation.pending || installation.provider_revoked) return null;
      return { epoch: state.view.epoch, names: [state.view.profile.name, ...names.map((name) => name.name)] };
    });
    if (!built || this.epoch !== built.epoch) return this.denial(404);
    const projected = projectManifest(raw, built.names);
    if (!projected) return Response.json({ error: 'malformed' }, { status: 502, headers: { 'cache-control': 'private, no-store' } });
    const headers = { 'cache-control': 'private, no-store' };
    if (body.head) return new Response(null, { status: 200, headers });
    return Response.json(projected, { headers });
  }

  private async emitTargets(body: Record<string, unknown>): Promise<Response> {
    const read = this.transition(() => this.readTargets(String(body.realm), String(body.deviceId), String(body.profile)));
    if (!read || typeof read !== 'object' || !('ok' in read) || !read.ok) return this.denial(404);
    const payload = read as unknown as { targets: AccountTarget[]; revision: number };
    if (this.epoch !== this.epochOf(String(body.realm))) return this.denial(404);
    const headers = { 'cache-control': 'private, no-store' };
    if (body.head) return new Response(null, { status: 200, headers });
    return Response.json({ targets: payload.targets, revision: payload.revision }, { headers });
  }

  private denial(status: number): Response {
    return new Response(null, { status, headers: { 'cache-control': 'private, no-store' } });
  }

  private async streamFrom(body: Record<string, unknown>, snapshot: number): Promise<Response> {
    const key = String(body.key);
    const head = Boolean(body.head);
    let described: { etag: string; size: number; uploaded?: Date; httpMetadata?: { contentType?: string } } | null = null;
    try {
      described = await this.env.SITE.head(key);
    } catch {
      return this.denial(503);
    }
    if (!described) return this.denial(404);
    const inbound = new Headers(body.headers as HeadersInit);
    if (this.epoch !== snapshot) return this.denial(404);
    const headers = new Headers({ 'cache-control': 'private, no-store' });
    headers.set('content-type', described.httpMetadata?.contentType ?? 'application/octet-stream');
    headers.set('etag', described.etag);
    const offered = inbound.get('if-none-match');
    if (offered && weakMatch(offered, described.etag)) return new Response(null, { status: 304, headers });
    if (!offered && notModifiedSince(inbound.get('if-modified-since'), described.uploaded)) return new Response(null, { status: 304, headers });
    if (head) return new Response(null, { status: 200, headers });
    const range = byteRange(inbound.get('range'), described.size);
    if (inbound.get('range') && !range) return new Response(null, { status: 416, headers: { 'cache-control': 'private, no-store' } });
    let object: R2ObjectBody | null;
    try {
      object = await this.env.SITE.get(key, range ? { range: { offset: range.offset, length: range.length } } : undefined);
    } catch {
      return this.denial(503);
    }
    if (!object) return this.denial(404);
    const reader = readerFrom(object).getReader();
    let carry: Uint8Array | null = null;
    const first = await takeChunk(reader, carry);
    carry = first.rest;
    if (this.epoch !== snapshot) {
      await reader.cancel();
      return this.denial(404);
    }
    let pending = first.chunk;
    const stream = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        if (pending) {
          const handing = pending;
          pending = null;
          if (this.epoch !== snapshot) {
            controller.error(new Error('authorization_closed'));
            return;
          }
          controller.enqueue(handing);
          return;
        }
        const next = await takeChunk(reader, carry);
        carry = next.rest;
        if (this.epoch !== snapshot) {
          controller.error(new Error('authorization_closed'));
          return;
        }
        if (!next.chunk) {
          controller.close();
          return;
        }
        controller.enqueue(next.chunk);
      },
    }, { highWaterMark: 0 });
    if (range) {
      headers.set('content-range', `bytes ${range.offset}-${range.offset + range.length - 1}/${described.size}`);
      return new Response(stream, { status: 206, headers });
    }
    return new Response(stream, { status: 200, headers });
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

function readerFrom(object: { body?: unknown; text?: () => Promise<string> }): ReadableStream<Uint8Array> {
  if (object.body instanceof ReadableStream) return object.body as ReadableStream<Uint8Array>;
  const encoded = typeof object.body === 'string' ? new TextEncoder().encode(object.body) : new Uint8Array();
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
  return typeof record.path === 'string' && typeof record.sha256 === 'string' && typeof record.bytes === 'number';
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

function etagValue(token: string): { weak: boolean; tag: string } | null {
  const trimmed = token.trim();
  const match = /^(W\/)?"([^"]*)"$/.exec(trimmed) ?? /^(W\/)?([^"].*)$/.exec(trimmed);
  if (!match) return null;
  return { weak: Boolean(match[1]), tag: match[2] ?? '' };
}

function weakMatch(header: string, current: string): boolean {
  if (header.trim() === '*') return true;
  const stored = etagValue(current.includes('"') ? current : `"${current}"`);
  if (!stored) return false;
  return header.split(',').some((part) => {
    const offered = etagValue(part);
    return Boolean(offered && offered.tag === stored.tag);
  });
}

function notModifiedSince(header: string | null, uploaded: Date | undefined): boolean {
  if (!header || !uploaded) return false;
  const since = Date.parse(header);
  if (Number.isNaN(since)) return false;
  return uploaded.getTime() <= since;
}

function byteRange(header: string | null, size: number): { offset: number; length: number } | null {
  if (!header) return null;
  const match = /^bytes=(\d+)-(\d+)$/.exec(header);
  if (!match?.[1] || !match[2]) return null;
  const offset = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(end) || offset > end || offset >= size) return null;
  return { offset, length: Math.min(end, size - 1) - offset + 1 };
}

class MemoryStore implements SyncStore {
  private map = new Map<string, unknown>();
  constructor(private readonly directory: AccountDirectory) {}

  get<T>(key: string): T | undefined {
    const value = this.map.get(key);
    return value === undefined ? undefined : clone(value as T);
  }

  put<T>(key: string, value: T): void {
    if (this.directory.failOn === key) throw new Error('commit failed');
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
  failOn: string | null = null;
  pauseCommit: (() => Promise<void>) | null = null;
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
    const store = new MemoryStore(this);
    const gate = new AccountGate(store, this.env, {
      pauseCommit: () => this.pauseCommit?.() ?? null,
      noteOp: () => { this.ops += 1; },
      failOn: () => this.failOn,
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
