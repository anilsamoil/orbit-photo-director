import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as esbuild from 'esbuild';
import { Miniflare } from 'miniflare';
import { legacyLogR2, monthlyR2, type MonthlyS3 } from '../src/monthly-r2';

const Key = 'log/22222222-2222-4222-8222-222222222222';
const operation = '33333333-3333-4333-8333-333333333333';
const UploadId = 'opaque/+abc==', ETag = '"quoted-etag"';
const upload = { Key, UploadId };
const ok = { ok: true, status: 200 };
const gone = { ok: true, status: 204 };
const terminal = { ...upload, ok: false, status: 404, code: 'NoSuchUpload' };
const absent = { Key, ok: false, status: 404, code: 'NoSuchKey' };
const body = '{"target_name":"Île 🛰","action":"shoot"}\n';
const bytes = new TextEncoder().encode(body);

function fixture(...replies: unknown[]) {
  const commands: unknown[] = [];
  function step<K extends keyof MonthlyS3>(name: K) {
    return (command: Parameters<MonthlyS3[K]>[0]) => {
      commands.push([name, command]);
      const reply = replies.shift();
      const result = reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
      return result as ReturnType<MonthlyS3[K]>;
    };
  }
  const client: MonthlyS3 = {
    createMultipartUpload: step('createMultipartUpload'), uploadPart: step('uploadPart'),
    completeMultipartUpload: step('completeMultipartUpload'), abortMultipartUpload: step('abortMultipartUpload'),
    listParts: step('listParts'), getObject: step('getObject'), deleteObject: step('deleteObject'),
  };
  return { uploads: monthlyR2(client), legacy: () => legacyLogR2(client), commands };
}

describe('monthly R2 transport', () => {
  it('limits legacy access to readback and retirement of historical monthly objects', async () => {
    const { legacy: transport, commands } = fixture();
    const legacy = transport();
    expect(Object.keys(legacy).sort()).toEqual(['read', 'remove']);
    for (const key of [Key, 'log/202413/no.json', 'log/202412/../x.json', 'log/202401/~v2~x.json',
      'log/202401/name%2Fother.json', 'profiles/alias/targets.json']) {
      await expect(legacy.read(key)).rejects.toThrow();
      await expect(legacy.remove(key)).rejects.toThrow();
    }
    expect(commands).toEqual([]);
  });

  it('uses one final part, conditionally completes and sends the payload only to UploadPart', async () => {
    const { uploads, commands } = fixture(
      { ...ok, ...upload }, { ...ok, ETag }, { ...ok, ...upload }, { ...ok, Key, ETag },
      gone, terminal, { ...ok, Key, Body: bytes, ContentLength: bytes.length }, gone, absent,
    );
    expect(await uploads.create(Key, operation)).toBe(UploadId);
    expect(await uploads.putPart(Key, UploadId, body)).toBe(ETag);
    expect(await uploads.listParts(Key, UploadId)).toBe('open');
    await uploads.complete(Key, UploadId, ETag, '*');
    await uploads.abort(Key, UploadId);
    expect(await uploads.listParts(Key, UploadId)).toBe('NoSuchUpload');
    expect(await uploads.read(Key)).toBe(body);
    await uploads.remove(Key);
    expect(await uploads.read(Key)).toBeNull();
    expect(commands).toStrictEqual([
      ['createMultipartUpload', { Key, Metadata: { operation } }],
      ['uploadPart', { ...upload, PartNumber: 1, Body: bytes }],
      ['listParts', upload],
      ['completeMultipartUpload', { ...upload, IfNoneMatch: '*', MultipartUpload: { Parts: [{ PartNumber: 1, ETag }] } }],
      ['abortMultipartUpload', upload], ['listParts', upload],
      ['getObject', { Key }], ['deleteObject', { Key }], ['getObject', { Key }],
    ]);
  });

  it('rejects a logical path, nonopaque initiation, invalid part or missing condition before dispatch', async () => {
    const { uploads, commands } = fixture();
    for (const key of ['log/202605/profile.json', 'log/' + operation + '/x', operation, 'profiles/' + operation]) {
      await expect(uploads.create(key, operation)).rejects.toThrow();
      await expect(uploads.putPart(key, UploadId, body)).rejects.toThrow();
      await expect(uploads.complete(key, UploadId, ETag, '*')).rejects.toThrow();
      await expect(uploads.abort(key, UploadId)).rejects.toThrow();
      await expect(uploads.listParts(key, UploadId)).rejects.toThrow();
      await expect(uploads.read(key)).rejects.toThrow();
      await expect(uploads.remove(key)).rejects.toThrow();
    }
    await expect(uploads.create(Key, 'client-key')).rejects.toThrow();
    await expect(uploads.putPart(Key, '', body)).rejects.toThrow();
    await expect(uploads.putPart(Key, UploadId, '\ud800')).rejects.toThrow();
    await expect(uploads.complete(Key, UploadId, ETag, '' as '*')).rejects.toThrow();
    await expect(uploads.complete(Key, UploadId, 'tag\r\n', '*')).rejects.toThrow();
    expect(commands).toStrictEqual([]);
  });

  it('accepts only a matched terminal ListParts error, never a missing object or failed abort', async () => {
    for (const reply of [
      { ok: false, status: 404, code: 'NoSuchUpload' },
      { ...terminal, status: 403 }, { ...terminal, status: 500 }, { ...terminal, code: 'NoSuchKey' },
      { ...terminal, Key: 'other' }, { ...terminal, UploadId: 'different' }, { ...terminal, ok: undefined },
      { ...ok, ...upload, UploadId: 'different' }, { ...ok, ...upload, Key: 'different' }, { ...ok },
      Object.assign(new Error('NoSuchUpload'), terminal),
    ]) await expect(fixture(reply).uploads.listParts(Key, UploadId)).rejects.toThrow();
    await expect(fixture(terminal).uploads.abort(Key, UploadId)).rejects.toThrow();
  });

  it('distinguishes a confirmed missing key from malformed, partial, absent and non-UTF-8 replies', async () => {
    for (const reply of [
      { ok: false, status: 404, code: 'NoSuchKey' },
      terminal, { ...absent, status: 403 }, { ...absent, Key: 'other' }, { ...absent, code: 'NoSuchBucket' },
      new Error('NoSuchKey'), { ...ok, Key }, { ...ok, Key, Body: bytes, ContentLength: bytes.length + 1 },
      { ...ok, Key, status: 206, Body: bytes, ContentLength: bytes.length },
      { ...ok, Key, Body: new Uint8Array([0xff]), ContentLength: 1 },
    ]) await expect(fixture(reply).uploads.read(Key)).rejects.toThrow();
    for (const target of ['', '\ufeff' + body, 'e\u0301\n', body]) {
      const Body = new TextEncoder().encode('x' + target + 'y').subarray(1, -1);
      expect(await fixture({ ...ok, Key, Body, ContentLength: Body.byteLength }).uploads.read(Key)).toBe(target);
    }
  });

  it('rejects bad identifiers, unexpected status, embedded completion errors and precondition failures', async () => {
    for (const reply of [{ ...ok, ...upload, Key: 'other' }, { ...ok, Key, UploadId: '' }, { ...upload, ok: true }]) {
      await expect(fixture(reply).uploads.create(Key, operation)).rejects.toThrow();
    }
    await expect(fixture({ ...ok, ETag: '' }).uploads.putPart(Key, UploadId, body)).rejects.toThrow();
    await expect(fixture(ok).uploads.abort(Key, UploadId)).rejects.toThrow();
    await expect(fixture(ok).uploads.remove(Key)).rejects.toThrow();
    for (const reply of [
      { ok: false, status: 200, code: 'InvalidPart' }, { ok: false, status: 412, code: 'PreconditionFailed' },
      { ...ok, Key }, { ...ok, ETag, Key: 'other' }, new Error('ambiguous reply'),
    ]) {
      const { uploads, commands } = fixture(reply);
      await expect(uploads.complete(Key, UploadId, ETag, '*')).rejects.toThrow();
      expect(commands).toHaveLength(1);
    }
  });
});

async function r2Fixture(durableObjectsPersist?: string) {
  const bundle = await esbuild.build({
    entryPoints: ['test/monthly-r2-entry.ts'], bundle: true, format: 'esm', platform: 'neutral', write: false,
  });
  return new Miniflare({
    modules: true, script: bundle.outputFiles[0]!.text, durableObjectsPersist,
    durableObjects: { LOGS: { className: 'R2Fixture', useSQLite: true } },
  });
}

it('recovers lost replies on SQLite and requires a terminal upload before deleting the object', async () => {
  const local = await r2Fixture();
  try {
    const result = await local.dispatchFetch('https://example.invalid/', { method: 'POST' });
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({
      first: 'pending', replay: 'committed', heldState: { held: false, reads: 2, deletes: 0, present: true },
      purged: true, receipt: true, late: 'closed', starts: 1, parts: 1, completions: 1, reads: 4, deletes: 1,
      empty: true, rows: 0, indexes: 0,
    });
  } finally {
    await local.dispose();
  }
});

it('replays a lost completion across Worker restarts and erases a contributor only after terminal proof', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'monthly-recovery-'));
  async function run(stage: string) {
    const local = await r2Fixture(dir);
    try {
      const result = await local.dispatchFetch('https://example.invalid/' + stage, { method: 'POST' });
      expect(result.status).toBe(200);
      return await result.json();
    } finally {
      await local.dispose();
    }
  }
  try {
    expect(await run('submit')).toEqual({
      issued: true, result: 'pending', starts: 1, parts: 1, completions: 1, objects: 1, reads: 1, deletes: 0, receipts: 0,
    });
    expect(await run('replay')).toEqual({
      restored: true, result: 'committed', target: 'private-Île', accepted: true, advanced: true,
      starts: 0, parts: 0, completions: 0, objects: 1, reads: 2, deletes: 0, receipts: 0,
    });
    expect(await run('ambiguous')).toEqual({
      pending: ['a'], visible: false, stale: 'closed', sources: 0,
      starts: 0, parts: 0, completions: 0, objects: 1, reads: 0, deletes: 0, receipts: 0,
    });
    expect(await run('recover')).toEqual({
      pending: [], stale: 'closed', sources: 0, records: 0, indexes: 0, receipts: 0, retained: false,
      survivors: [{ id: expect.any(String), action: 'shoot', receivedAt: '2026-01-31T23:59:59Z' }],
      starts: 0, parts: 0, completions: 0, objects: 0, reads: 2, deletes: 1,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('adopts a legacy reservation on SQLite and reads the original across a workerd restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'monthly-legacy-'));
  async function run(stage: string) {
    const local = await r2Fixture(dir);
    try {
      const result = await local.dispatchFetch('https://example.invalid/legacy-' + stage, { method: 'POST' });
      expect(result.status).toBe(200);
      return await result.json();
    } finally {
      await local.dispose();
    }
  }
  try {
    for (const stage of ['import', 'repeat']) {
      expect(await run(stage)).toEqual({
        adopted: true, result: 'committed', records: 1, rateable: [], reference: false,
        starts: 0, objects: 1, reads: 2, deletes: 0,
      });
    }
    expect(await run('delete')).toEqual({
      accepted: true, erased: true, records: 0, starts: 0, objects: 0, reads: 2, deletes: 1,
    });
    expect(await run('retired')).toEqual({
      adopted: false, result: 'closed', records: 0, reference: false,
      starts: 0, objects: 0, reads: 0, deletes: 0,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
