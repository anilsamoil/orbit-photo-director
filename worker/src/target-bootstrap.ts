import { sha256 } from './target-documents';
import type { TargetSettlement } from './target-settlement';

type Scope = Parameters<TargetSettlement['read']>[0];
type Result = Awaited<ReturnType<TargetSettlement['read']>>;

// The server's reviewed source registry owns the provenance, canonical
// destination, contributor list, and byte digests. Never accept that registry
// from the caller. Resolve only live, attributable versions of eligible sources.
export type BootstrapApproval = Readonly<{
  sourceApproval: string;
  sourceSHA256: string;
  payloadSHA256: string;
  profile: string;
  origin: string;
  profileGeneration: string;
  dataRevision: string;
  revision: number;
  provenance: string;
  sourceVersion: string;
  contributors: readonly string[];
}>;

function view(scope: Scope, result: Result) {
  if (result.status !== 200) return result;
  return {
    status: 200 as const, etag: '"' + result.revision + '"',
    body: {
      profile: scope.profile, profileGeneration: scope.profileGeneration,
      dataRevision: scope.currentRevision, revision: result.revision, targets: result.targets,
      removedCuratedIds: result.removed.ids, removedCuratedUpdatedAt: result.removed.updatedAt,
    },
  };
}

function record(raw: unknown): raw is Record<string, unknown> {
  return !!raw && typeof raw === 'object' && !Array.isArray(raw);
}

type Mode = 'machine' | 'browser';

function decode(body: Uint8Array, mode: Mode) {
  try {
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
    const value: unknown = JSON.parse(raw);
    if (!record(value) || Object.keys(value).length !== 5
      || !record(value.replacement)
      || !Array.isArray(value.replacement.targets)
      || typeof value.profileGeneration !== 'string' || typeof value.dataRevision !== 'string'
      || typeof value.sourceApproval !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.sourceApproval)
      || typeof value.sourceSHA256 !== 'string' || !/^[0-9a-f]{64}$/.test(value.sourceSHA256)) return;
    const { targets, removedCuratedIds, removedCuratedUpdatedAt } = value.replacement;
    const count = Object.keys(value.replacement).length;
    if (mode === 'browser') {
      if (count !== 3 || !Array.isArray(removedCuratedIds) || typeof removedCuratedUpdatedAt !== 'string') return;
    } else if (count !== 1) return;
    const replacement = mode === 'browser'
      ? { targets, removed: { ids: removedCuratedIds, updatedAt: removedCuratedUpdatedAt } }
      : { targets };
    return { raw, replacement, profileGeneration: value.profileGeneration,
      dataRevision: value.dataRevision, sourceApproval: value.sourceApproval, sourceSHA256: value.sourceSHA256 };
  } catch {
    return;
  }
}

function canonical(origin: string) {
  try {
    const url = new URL(origin);
    return url.protocol === 'https:' && url.origin === origin;
  } catch {
    return false;
  }
}

const denied = { status: 403 } as const;

// Internal reviewed imports only. Authentication, canonical scope, origin,
// body limits and final response admission belong to the route authority.
export class TargetBootstrap {
  constructor(
    private readonly writer: TargetSettlement,
    private readonly resolve: (id: string) => BootstrapApproval | undefined,
  ) {}

  async read(input: Scope) {
    const scope = { ...input };
    return view(scope, await this.writer.read(scope));
  }

  replace(input: Scope, origin: string, ifMatch: string | null, body: Uint8Array) {
    return this.submit('machine', input, origin, ifMatch, body);
  }

  replacePair(input: Scope, origin: string, ifMatch: string | null, body: Uint8Array) {
    return this.submit('browser', input, origin, ifMatch, body);
  }

  private async submit(mode: Mode, input: Scope, origin: string, ifMatch: string | null, body: Uint8Array) {
    const scope = { ...input };
    if (ifMatch == null) return { status: 428 } as const;
    if (!/^"[1-9][0-9]*"$/.test(ifMatch)) return { status: 412 } as const;
    const value = decode(body, mode);
    if (!value) return { status: 400 } as const;
    if (!canonical(origin) || value.profileGeneration !== scope.profileGeneration
      || value.dataRevision !== scope.currentRevision) return denied;
    const payloadSHA256 = await sha256(value.raw);
    const approval = this.resolve(value.sourceApproval);
    if (!approval || typeof approval.sourceVersion !== 'string' || !approval.sourceVersion.trim()
      || !Array.isArray(approval.contributors) || !approval.contributors.length
      || approval.contributors.some(id => typeof id !== 'string' || !id.trim())) return denied;
    const { provenance, sourceVersion, revision } = approval;
    const contributors = JSON.stringify(approval.contributors);
    if (!Number.isSafeInteger(revision) || ifMatch !== '"' + revision + '"') return { status: 412 } as const;
    const approved = () => {
      const live = this.resolve(value.sourceApproval);
      return !!live && live.sourceApproval === value.sourceApproval
        && live.sourceSHA256 === value.sourceSHA256 && live.payloadSHA256 === payloadSHA256
        && live.origin === origin && live.profile === scope.profile
        && live.profileGeneration === scope.profileGeneration && live.dataRevision === scope.currentRevision
        && live.revision === revision && live.provenance === provenance && live.sourceVersion === sourceVersion
        && JSON.stringify(live.contributors) === contributors;
    };
    if (!approved()) return denied;
    const result = await this.writer.replace(scope, ifMatch, value.replacement, provenance,
      (_, binding) => binding.baseRevision === revision && approved());
    return view(scope, result);
  }
}
