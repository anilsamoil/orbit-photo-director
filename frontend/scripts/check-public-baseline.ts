// Offline proof over the real host facade, manifest, snapshot and ISS readers.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { installHost, installedHost } from '../src/host/facade';
import { classifyRequest } from '../src/host/routes';
import { liveIssNow } from '../src/iss';
import { tleEpochMs } from '../src/iss-sgp4';
import {
  fetchArtifact, fetchCuratedTargets, fetchManifest, fetchTop24h, fetchTop5, fetchTrack,
} from '../src/manifest';
import type { ArtifactEntry } from '../src/types';

const targetsSHA = '323c19f3eb9c5064333fc4f4c1eb1e397813104e72aabad2d119ed749efcc384';
const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const [root, expected] = process.argv.slice(2);
assert(root && expected);
const bytes = (path: string) => readFileSync(join(root, path));

function fields(value: object, ...names: string[]) {
  assert.deepEqual(Object.keys(value).sort(), names.sort());
}

// JSON.parse normally discards repeated keys. Check each object's raw keys too,
// including escaped spellings, without treating braces inside strings as objects.
function decode(data: Uint8Array) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(data);
  const result = JSON.parse(text);
  const stack: Set<string>[] = [];
  for (const token of text.matchAll(/"(?:\\.|[^"\\])*"|[{}]/g)) {
    if (token[0] === '{') stack.push(new Set());
    else if (token[0] === '}') stack.pop();
    else if (/^\s*:/.test(text.slice(token.index! + token[0].length))) {
      const key = JSON.parse(token[0]);
      const keys = stack.at(-1)!;
      assert(!keys.has(key));
      keys.add(key);
    }
  }
  return result;
}

function validLine(line: string, number: number) {
  assert(line.startsWith(`${number} 25544`) && /^[ -~]{68}[0-9]$/.test(line));
  const sum = [...line.slice(0, 68)].reduce((n, c) => n + (c === '-' ? 1 : Number(c) || 0), 0);
  assert.equal(Number(line[68]), sum % 10);
}

function elementEpoch(first: string): { epoch: string; micros: number } {
  assert(/^\d{5}\.\d{8}$/.test(first.slice(18, 32)));
  const yy = Number(first.slice(18, 20));
  const year = yy < 57 ? 2000 + yy : 1900 + yy;
  const day = Number(first.slice(20, 23));
  const micros = Date.UTC(year, 0, day) * 1000 + Number(first.slice(24, 32)) * 864;
  const date = new Date(Math.floor(micros / 1e6) * 1000);
  assert.equal(date.getUTCFullYear(), year);
  const rest = micros % 1e6;
  const suffix = rest ? '.' + String(rest).padStart(6, '0') + 'Z' : 'Z';
  return { epoch: date.toISOString().slice(0, 19) + suffix, micros };
}

const raw = bytes('index.json');
assert.equal(sha(raw), expected);
const index = decode(raw);
fields(index, 'schema', 'elements_sha256', 'routes', 'startup', 'snapshot');
assert.equal(index.schema, 1);
assert.match(index.elements_sha256, /^[a-f0-9]{64}$/);
fields(index.startup, 'kind', 'snapshotVersion');
assert.equal(index.startup.kind, 'public');
const version = index.startup.snapshotVersion;
assert.match(version, /^baseline-[a-f0-9]{64}$/);
const keys = ['passes', 'targets', 'top5', 'top_24h', 'track'];
const paths = ['/manifest.json', ...keys.map(key => `/v/${version}/${key}.json`)];
assert.deepEqual(Object.keys(index.routes).sort(), paths);
function checked(ref: ArtifactEntry, path: string) {
  fields(ref, 'path', 'bytes', 'sha256');
  assert.equal(ref.path, path);
  const data = bytes(path);
  assert.equal(data.length, ref.bytes);
  assert.equal(sha(data), ref.sha256);
  return data;
}
const unsupported = (): never => { throw Error('unexpected host operation'); };
const seen: string[] = [];
Object.defineProperty(globalThis, 'Capacitor', { value: { getPlatform: () => 'ios' } });
installHost({
  kind: 'ios', capabilities: new Set(['startup.v1']), online: () => false, probe: unsupported,
  request: async (path, init) => {
    assert(paths.includes(path));
    assert.equal(classifyRequest(path, 'GET', '/')?.class, 'plan');
    if (/\/(passes|top5|top_24h)\.json$/.test(path)) assert.equal(init?.cache, 'no-store');
    seen.push(path);
    const body = checked(index.routes[path], path.slice(1));
    decode(body);
    return new Response(body, { headers: { 'content-type': 'application/json' } });
  },
  snapshot: {
    read: () => decode(checked(index.snapshot, 'snapshot.json')),
    clear: unsupported, write: unsupported, readIosPool: unsupported, writeIosPool: unsupported,
  },
  outbox: { enqueue: unsupported, submit: unsupported, drain: unsupported, list: unsupported, count: unsupported },
  tileUrl: unsupported, on: unsupported,
});
const snapshot = installedHost().snapshot.read();
assert(snapshot);
assert.equal(seen.length, 0);
fields(snapshot, 'manifest', 'savedAt', 'status', 'top5', 'top_24h', 'track');
assert.equal(snapshot.status, null);
assert.deepEqual(snapshot.top5, []);
assert.deepEqual(snapshot.top_24h, []);
assert.equal(snapshot.manifest.version, version);
const manifest = await fetchManifest();
assert.deepEqual(manifest, snapshot.manifest);
fields(manifest, 'version', 'generated_at', 'tle_epoch', 'cloud_composite_hour', 'build_version',
  'target_data_version', 'freshness', 'artifacts');
assert.equal(manifest.build_version, 'baseline-1');
assert.equal(manifest.cloud_composite_hour, '');
assert.equal(manifest.target_data_version, targetsSHA);
assert.equal(new Date(snapshot.savedAt).toISOString().replace('.000Z', 'Z'), manifest.generated_at);
assert.deepEqual(Object.keys(manifest.artifacts).sort(), keys);
const hashes: Record<string, string> = {};
for (const key of keys) {
  const entry = index.routes[`/v/${version}/${key}.json`];
  assert.deepEqual(manifest.artifacts[key], entry);
  hashes[key] = entry.sha256;
}
assert.equal(hashes.targets, targetsSHA);
assert.equal(version, 'baseline-' + sha(Buffer.from(JSON.stringify(hashes) + '\n')));

const track = await fetchTrack(manifest);
assert.deepEqual(track, snapshot.track);
fields(track, 'iss_polynomial', 'track_points', 'tle', 'tle_epoch', 'tle_age_hours', 'tle_freshness_factor');
assert(track.tle);
fields(track.tle, 'line1', 'line2');
validLine(track.tle.line1, 1);
validLine(track.tle.line2, 2);
const { epoch, micros } = elementEpoch(track.tle.line1);
assert.equal(track.tle_epoch, epoch);
assert.equal(manifest.tle_epoch, epoch);
const parsed = tleEpochMs(track.tle);
assert(parsed && Math.abs(parsed - micros / 1000) < 1);
const age = track.tle_age_hours;
assert(Number.isFinite(age) && age >= 0 && Math.abs(age * 3_600_000_000 - (snapshot.savedAt * 1000 - micros)) < 0.5);
assert.deepEqual(manifest.freshness, { tle_hours: age, cloud_hours: 0, ok: false });
assert.equal(track.tle_freshness_factor, Math.max(0.5, 1 - Math.max(0, age - 24) / 12 * 0.1));
const poly = track.iss_polynomial;
fields(poly, 'start', 'lat_coeffs', 'lon_coeffs', 'duration_seconds', 'polynomial_order');
assert.equal(poly.start, manifest.generated_at);
assert.equal(poly.duration_seconds, 7200);
assert.equal(poly.polynomial_order, 11);
for (const coeffs of [poly.lat_coeffs, poly.lon_coeffs]) {
  assert(Array.isArray(coeffs) && coeffs.length === 12 && coeffs.every(Number.isFinite));
}
assert(Array.isArray(track.track_points) && track.track_points.length === 745);
for (const [i, point] of track.track_points.entries()) {
  assert(Array.isArray(point) && point.length === 3 && point.every(Number.isFinite));
  assert(point[0] === i * 30 && Math.abs(point[1]) <= 90 && Math.abs(point[2]) <= 180);
}
assert(liveIssNow(track, snapshot.savedAt + 7 * 3600_000));
assert.deepEqual(await fetchTop5(manifest), []);
assert.deepEqual(await fetchTop24h(manifest), []);
assert.deepEqual(await fetchArtifact(manifest, 'passes'), []);
const targets = await fetchCuratedTargets(manifest);
assert(targets.length && targets.every(t => t.geom.type === 'point'));
assert.deepEqual(seen.sort(), paths);
console.log('public snapshot, local routes and ISS propagation passed');
