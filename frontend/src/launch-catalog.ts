import { hostKind } from './host/catalogue';
import { sameOriginFetch, type StringFetch } from './host/facade';
import { parseLaunchCatalogPointer, type LaunchCatalog, type LaunchCatalogPointer } from './launch-schema';
import { launchStore, validateLaunchBytes } from './launch-store';
import { shotForecastLabel, tiersAt, type TierCatalog } from './launch-tiers';

const POINTER_PATH = '/launch/catalog/latest.json';
const CATALOG_TIMEOUT_MS = 12_000;

type Held = { readonly pointer: LaunchCatalogPointer; readonly catalog: LaunchCatalog };

function samePointer(a: LaunchCatalogPointer, b: LaunchCatalogPointer): boolean {
  return a.revision === b.revision && a.sha256 === b.sha256 && a.generated_at === b.generated_at
    && a.valid_until === b.valid_until && a.path === b.path;
}

function signature(tiers: TierCatalog | null, now: number): string {
  if (!tiers) return '';
  const ids = (rows: readonly { eventId: string }[]) => rows.map((row) => row.eventId).join(',');
  const forecast = tiers.pins.map((pin) => (
    pin.tier === 'shot' ? shotForecastLabel(pin.schedule.netMs, pin.schedule.windowEndMs, now) ?? '' : ''
  )).join(',');
  return [
    tiers.revision,
    tiers.closedLabel,
    forecast,
    ids(tiers.pins),
    ids(tiers.mapPins),
    ids(tiers.highlights),
    ids(tiers.upcoming),
    ids(tiers.groups.shot),
    ids(tiers.groups.likely),
    ids(tiers.groups.watch),
    ids(tiers.all),
  ].join('|');
}

/** Schema 3 catalog slot. Memory only, with its own fetch, abort, and pointer. */
export class LaunchCatalogStore {
  private held: Held | null = null;
  private seen: LaunchCatalogPointer | null = null;
  private listeners = new Set<() => void>();
  private refreshListeners = new Set<() => void>();
  private inFlight: Promise<void> | null = null;
  private controller: AbortController | null = null;
  private readKey = '';

  constructor(private fetcher: StringFetch = sameOriginFetch) {}

  acceptedPath(): string | null {
    const path = this.held?.pointer.path;
    return typeof path === 'string' && path.length > 0 ? path : null;
  }

  async settledPath(): Promise<string | null> {
    let guard = 0;
    while (this.inFlight && guard < 4) {
      const flight = this.inFlight;
      guard += 1;
      await flight;
    }
    return this.acceptedPath();
  }

  read(now: number): TierCatalog | null {
    if (hostKind() === 'ios') return null;
    if (!this.held) return null;
    if (this.seen && !samePointer(this.seen, this.held.pointer)) return null;
    return tiersAt(this.held.catalog, now);
  }

  /** Window of one current map pin. A dropped, cancelled, or out-of-range launch has none. */
  attempt(eventId: string, now: number): { startMs: number; endMs: number } | null {
    const pin = this.read(now)?.mapPins.find((launch) => launch.eventId === eventId);
    if (!pin) return null;
    const start = pin.schedule.windowStartMs ?? pin.schedule.netMs;
    const end = pin.schedule.windowEndMs ?? pin.schedule.netMs;
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
    const net = pin.schedule.netMs;
    if (pin.schedule.windowStartMs !== null && pin.schedule.windowEndMs !== null && (net < start || net > end)) return null;
    return { startMs: start, endMs: end };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Fires after every online refresh, including one that keeps the same pins. */
  subscribeRefresh(listener: () => void): () => void {
    this.refreshListeners.add(listener);
    return () => { this.refreshListeners.delete(listener); };
  }

  refresh(online = true): Promise<void> {
    if (hostKind() === 'ios') return Promise.resolve();
    if (!online) {
      this.controller?.abort();
      return Promise.resolve();
    }
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.load().then(() => undefined, () => undefined).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  tick(now: number): void {
    this.publish(this.read(now), now);
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  /** Record the projection listeners can see, and notify only when it changes. */
  private publish(tiers: TierCatalog | null, now: number): void {
    const key = signature(tiers, now);
    if (key === this.readKey) return;
    this.readKey = key;
    this.emit();
  }

  private async load(): Promise<void> {
    const beforeHeld = this.held;
    const beforeSeen = this.seen;
    const controller = new AbortController();
    this.controller = controller;
    const timer = setTimeout(() => controller.abort(), CATALOG_TIMEOUT_MS);
    try {
      const pointer = parseLaunchCatalogPointer(await this.document(POINTER_PATH, 'no-store', controller.signal));
      if (this.held && Date.parse(pointer.generated_at) < Date.parse(this.held.catalog.generated_at)) return;
      this.seen = pointer;
      if (this.held && samePointer(pointer, this.held.pointer)) return;
      if (this.held) {
        const now = Date.now();
        this.publish(this.read(now), now);
      }
      const bytes = await this.bytes(`/${pointer.path}`, 'force-cache', controller.signal);
      if (controller.signal.aborted) throw new Error('catalog aborted');
      const artifact = await validateLaunchBytes(pointer, bytes);
      if (artifact.schema_version !== 3) throw new Error('catalog schema');
      const settled = parseLaunchCatalogPointer(await this.document(POINTER_PATH, 'no-store', controller.signal));
      if (!samePointer(pointer, settled)) {
        this.seen = settled;
        throw new Error('catalog superseded');
      }
      this.held = { pointer, catalog: artifact };
    } catch {
      /* A miss keeps the previous hold. A newer pointer already in seen supersedes it. */
    } finally {
      clearTimeout(timer);
      if (this.controller === controller) this.controller = null;
      const seenChanged = this.seen === null
        ? beforeSeen !== null
        : beforeSeen === null || !samePointer(this.seen, beforeSeen);
      if (this.held !== beforeHeld || seenChanged) {
        const now = Date.now();
        this.publish(this.read(now), now);
      }
      for (const listener of [...this.refreshListeners]) listener();
    }
  }

  private async document(path: string, cache: RequestCache, signal: AbortSignal): Promise<unknown> {
    const response = await this.fetcher(path, { cache, redirect: 'error', credentials: 'same-origin', signal });
    if (!response.ok) throw new Error(`catalog ${response.status}`);
    const type = response.headers.get('content-type') ?? '';
    const text = await response.text();
    if (type.includes('text/html') || text.trimStart().startsWith('<')) throw new Error('catalog html');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('catalog json');
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('catalog json');
    return parsed;
  }

  private async bytes(path: string, cache: RequestCache, signal: AbortSignal): Promise<ArrayBuffer> {
    const response = await this.fetcher(path, { cache, redirect: 'error', credentials: 'same-origin', signal });
    if (!response.ok) throw new Error(`catalog ${response.status}`);
    const type = response.headers.get('content-type') ?? '';
    if (type.includes('text/html')) throw new Error('catalog html');
    const payload = await response.arrayBuffer();
    const head = new TextDecoder().decode(payload.slice(0, 64)).trimStart();
    if (head.startsWith('<')) throw new Error('catalog html');
    return payload;
  }
}

export const launchCatalog = new LaunchCatalogStore();

/** Both launch slots. Surfaces that branch on the catalog subscribe here. */
export function subscribeLaunchSlots(listener: () => void): () => void {
  const offStore = launchStore.subscribe(listener);
  const offCatalog = launchCatalog.subscribe(listener);
  return () => {
    offStore();
    offCatalog();
  };
}
