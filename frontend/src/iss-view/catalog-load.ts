import { browserRequest } from '../host/request';

export async function fetchCatalog(url: string): Promise<unknown> {
  const response = await browserRequest(url, { cache: 'no-store' });
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}
