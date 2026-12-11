import { jsonResponse } from './shared';

export function authorizeProfilePlan(caller: string | null, requested: string): boolean {
  return caller !== null && caller === requested;
}

export async function privatePlanResponse(
  caller: string | null,
  requested: string,
  readBody: (name: string) => Promise<string | null>,
): Promise<Response> {
  if (!authorizeProfilePlan(caller, requested)) {
    return jsonResponse({ error: 'profile_forbidden' }, 403);
  }
  const body = await readBody(requested);
  if (body === null) return jsonResponse({ error: 'not_found' }, 404);
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'application/json', 'cache-control': 'private, no-store' },
  });
}
