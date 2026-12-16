import { jsonResponse } from './shared';

interface ProtectedManifest {
  version: unknown;
  artifacts?: { profiles?: Record<string, { ios_passes?: { path?: unknown; bytes?: unknown; sha256?: unknown } }> };
}

export interface Publication {
  pointer: string;
  projection: string;
  key: string;
}

export async function stillPublished(site: R2Bucket, publication: Publication): Promise<boolean> {
  try {
    const projection = await site.head(publication.key);
    if (projection?.httpEtag !== publication.projection) return false;
    return (await site.head('manifest.json'))?.httpEtag === publication.pointer;
  } catch {
    return false;
  }
}

export async function readPublishedProfilePlan(
  site: R2Bucket, name: string, requestedVersion: string | null,
): Promise<string | null> {
  const pointer = await site.get('manifest.json');
  const website = await pointer?.json<{ version?: unknown; protected_plan?: unknown }>();
  if (!pointer?.httpEtag || !website || typeof website !== 'object' || 'protected_plan' in website) return null;
  const version = website.version;
  if (typeof version !== 'string' || !/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/.test(version)) return null;
  if (requestedVersion !== null && requestedVersion !== version) return null;
  const key = `protected/v/${version}/manifest.json`;
  const manifest = await site.get(key);
  const plan = await manifest?.json<ProtectedManifest>();
  if (!manifest?.httpEtag || plan?.version !== version) return null;
  const entry = plan.artifacts?.profiles?.[name]?.ios_passes;
  const path = `v/${version}/private/${name}/ios_passes.json`;
  if (entry?.path !== path) return null;
  const object = await site.get(`protected/${path}`);
  if (!object) return null;
  const text = await object.text();
  const bytes = new TextEncoder().encode(text);
  if (entry.bytes !== bytes.length) return null;
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const sha256 = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  if (entry.sha256 !== sha256) return null;
  const publication = { key, pointer: pointer.httpEtag, projection: manifest.httpEtag };
  return await stillPublished(site, publication) ? text : null;
}

export function authorizeProfilePlan(caller: string | null, requested: string): boolean {
  return caller !== null && caller === requested;
}

export async function privatePlanResponse(
  caller: string | null,
  requested: string,
  readBody: (name: string) => Promise<string | null>,
): Promise<Response> {
  if (!authorizeProfilePlan(caller, requested)) {
    return jsonResponse({ error: 'profile_forbidden' }, 403, { 'cache-control': 'private, no-store' });
  }
  let body: string | null;
  try {
    body = await readBody(requested);
  } catch {
    return jsonResponse({ error: 'storage_unavailable' }, 503, { 'cache-control': 'private, no-store' });
  }
  if (body === null) return jsonResponse({ error: 'not_found' }, 404, { 'cache-control': 'private, no-store' });
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'application/json', 'cache-control': 'private, no-store' },
  });
}
