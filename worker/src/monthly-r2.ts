import { legacyLogPath } from './monthly-log';
import type { MonthlyUploads } from './monthly-settlement';

type ObjectKey = { Key: string };
type Upload = ObjectKey & { UploadId: string };
type Part = { PartNumber: 1; ETag: string };
type Reply<T = object> = ({ ok: true; status: number } & T)
  | { ok: false; status: number; code: string };

// Pre-bound to one private bucket, with no automatic retries. Parse each reply,
// including errors inside HTTP 200 completions. Correlate ListParts and
// GetObject replies (even errors) to the request, and return raw object bytes.
// A timeout, malformed reply or transport failure must reject, never infer absence.
export interface MonthlyS3 {
  createMultipartUpload(input: ObjectKey & { Metadata: { operation: string } }): Promise<Reply<Upload>>;
  uploadPart(input: Upload & { PartNumber: 1; Body: Uint8Array }): Promise<Reply<{ ETag: string }>>;
  completeMultipartUpload(input: Upload & {
    IfNoneMatch: '*'; MultipartUpload: { Parts: [Part] };
  }): Promise<Reply<ObjectKey & { ETag: string }>>;
  listParts(input: Upload): Promise<Upload & Reply>;
  abortMultipartUpload(input: Upload): Promise<Reply>;
  getObject(input: ObjectKey): Promise<ObjectKey & Reply<{ Body: Uint8Array; ContentLength: number }>>;
  deleteObject(input: ObjectKey): Promise<Reply>;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const identifier = (value: string) => typeof value === 'string' && /^[!-~]+$/.test(value);

function check(condition: boolean): asserts condition {
  if (!condition) throw new Error('Invalid monthly storage operation or response');
}

function logKey(Key: string) {
  check(typeof Key === 'string' && Key.startsWith('log/') && uuid.test(Key.slice(4)));
  return { Key };
}

function pairKey(Key: string, operation?: string) {
  check(typeof Key === 'string');
  const parts = Key.split('/');
  check(parts.length === 4 && parts[0] === 'profiles' && uuid.test(parts[1]!) && uuid.test(parts[2]!)
    && (operation === undefined || operation === parts[2])
    && (parts[3] === 'targets.json' || parts[3] === 'removed-curated.json'));
  return { Key };
}

async function request<T>(dispatch: () => Promise<T>): Promise<T> {
  try {
    return await dispatch();
  } catch {
    throw new Error('Monthly storage operation unconfirmed');
  }
}

function decode(bytes: Uint8Array) {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

// MonthlySettlement owns admission, readback, retries and the durable upload ID.
export function monthlyR2(client: MonthlyS3): MonthlyUploads {
  return multipart(client, logKey);
}

export function legacyLogR2(client: MonthlyS3) {
  const { read, remove } = multipart(client, Key => {
    check(legacyLogPath(Key));
    return { Key };
  });
  return { read, remove };
}

export function targetR2(client: MonthlyS3): MonthlyUploads {
  return multipart(client, pairKey);
}

function multipart(client: MonthlyS3, destination: typeof pairKey): MonthlyUploads {
  function upload(Key: string, UploadId: string) {
    check(identifier(UploadId));
    return { ...destination(Key), UploadId };
  }

  return {
    async create(key, operation) {
      check(typeof operation === 'string' && uuid.test(operation));
      const input = { ...destination(key, operation), Metadata: { operation } };
      const result = await request(() => client.createMultipartUpload(input));
      check(result.ok === true && result.status === 200 && result.Key === key && identifier(result.UploadId));
      return result.UploadId;
    },
    async putPart(key, id, body) {
      const input = upload(key, id);
      const Body = new TextEncoder().encode(body);
      check(decode(Body) === body);
      const result = await request(() => client.uploadPart({ ...input, PartNumber: 1, Body }));
      check(result.ok === true && result.status === 200 && identifier(result.ETag));
      return result.ETag;
    },
    async complete(key, id, ETag, condition) {
      const input = upload(key, id);
      check(condition === '*' && identifier(ETag));
      const result = await request(() => client.completeMultipartUpload({
        ...input, IfNoneMatch: '*', MultipartUpload: { Parts: [{ PartNumber: 1, ETag }] },
      }));
      check(result.ok === true && result.status === 200 && result.Key === key && identifier(result.ETag));
    },
    async listParts(key, id) {
      const input = upload(key, id);
      const result = await request(() => client.listParts(input));
      check(result.Key === key && result.UploadId === id);
      if (result.ok === false && result.status === 404 && result.code === 'NoSuchUpload') return 'NoSuchUpload';
      check(result.ok === true && result.status === 200);
      return 'open';
    },
    async abort(key, id) {
      const input = upload(key, id);
      const result = await request(() => client.abortMultipartUpload(input));
      check(result.ok === true && result.status === 204);
    },
    async read(key) {
      const input = destination(key);
      const result = await request(() => client.getObject(input));
      check(result.Key === key);
      if (result.ok === false && result.status === 404 && result.code === 'NoSuchKey') return null;
      check(result.ok === true && result.status === 200 && result.Body instanceof Uint8Array
        && result.ContentLength === result.Body.byteLength);
      return decode(result.Body);
    },
    async remove(key) {
      const input = destination(key);
      const result = await request(() => client.deleteObject(input));
      check(result.ok === true && result.status === 204);
    },
  };
}
