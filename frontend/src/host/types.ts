import type { Profile } from '../profile';
import type { CalibPayload } from '../types';
import type { IosPoolRecord, Snapshot } from './snapshot-store';

export type HostKind = 'browser' | 'ios';

export type HostRequestInit = RequestInit;

export type HostStartup =
  | { kind: 'public'; snapshotVersion: string }
  | { kind: 'account'; snapshotVersion: string };

export type RouteClass =
  | 'plan'
  | 'published'
  | 'live'
  | 'identity'
  | 'outbox'
  | 'api'
  | 'absent'
  | 'probe'
  | 'bundled'
  | 'navigation';

export type RouteBody = 'none' | 'json';

export type TilePolicy = 'baseline' | 'earth-pack' | 'detail' | 'durable' | 'session' | 'online';

export type TileLayerId =
  | 'esri-dark'
  | 'esri-imagery'
  | 'esri-labels'
  | 'gibs-true-color'
  | 'gibs-blue-marble'
  | 'gibs-black-marble'
  | 'gibs-geo-ir'
  | 'realearth-geo-ir'
  | 'fcst-clouds'
  | 'natural-earth-coastline';

export type HostEvent = 'plan-installed' | 'connectivity' | 'foreground' | 'memory-warning';

export interface FileExport {
  readonly kind: 'profile-json' | 'photo-lookup-kml';
  readonly suggestedBasename: string;
  readonly contents: string;
}

/** The adapter replaces this binding on document, activation, profile generation or revision change.
 * Only save's FileExport argument crosses the bridge. Native admission must recheck the binding. */
export interface FileExportPort {
  readonly scope: { readonly kind: 'public' }
    | { readonly kind: 'account'; readonly revision: string; readonly profile: Readonly<Profile> };
  save(file: FileExport): Promise<'saved' | 'cancelled'>;
}

export interface Host {
  readonly fileExport?: FileExportPort;
  readonly kind: HostKind;
  startup?(): Promise<HostStartup>;
  readonly capabilities: ReadonlySet<string>;
  request(path: string, init?: HostRequestInit): Promise<Response>;
  online(): boolean;
  probe(): Promise<boolean>;
  on(event: HostEvent, cb: () => void): () => void;
  snapshot: {
    read(): Snapshot | null;
    write(s: Snapshot): boolean;
    clear(): void;
    readIosPool(): IosPoolRecord | null;
    writeIosPool(record: IosPoolRecord): boolean;
  };
  outbox: {
    enqueue(p: CalibPayload): Promise<void>;
    submit(payload: CalibPayload, baseUrl?: string): Promise<{ ok: true } | { ok: false; reason: string }>;
    count(): number;
    drain(baseUrl?: string): Promise<number>;
    list(): CalibPayload[];
  };
  tileUrl(layer: TileLayerId, upstream: string): string;
}
