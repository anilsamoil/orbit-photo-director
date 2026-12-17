import { classifyRequest } from './routes';

export interface BundledFile {
  path: string;
  bytes: number;
  sha256: string;
}

export interface AssetIndex {
  schema: 1;
  files: readonly BundledFile[];
}

export function assetPath(file: string): string | null {
  const parts = file.split('/');
  if (parts.some((part) => !/^[A-Za-z0-9][A-Za-z0-9_. -]*$/.test(part) || /[. ]$/.test(part))) return null;
  return '/' + parts.map(encodeURIComponent).join('/');
}

export function bundledLookup(index: AssetIndex) {
  if (index.schema !== 1 || !Array.isArray(index.files) || !index.files.length) throw new Error('invalid bundled asset index');
  const inventory = new Set<string>();
  const byPath = new Map<string, Readonly<BundledFile>>();
  for (const record of index.files) {
    const path = assetPath(record.path);
    if (!path || inventory.has(path.toLowerCase()) ||
      !Number.isSafeInteger(record.bytes) || record.bytes <= 0 || !/^[a-f0-9]{64}$/.test(record.sha256)) {
      throw new Error('invalid bundled asset index');
    }
    inventory.add(path.toLowerCase());
    byPath.set(path, Object.freeze({ ...record }));
  }
  return (request: string, method = 'GET'): Readonly<BundledFile> | null => {
    if (method !== 'GET' || request.includes('#') || !request.startsWith('/')) return null;
    const path = request.split('?', 1)[0]!;
    const record = byPath.get(path);
    if (!record || classifyRequest(request, method, '/')?.class !== 'bundled') return null;
    return record;
  };
}
