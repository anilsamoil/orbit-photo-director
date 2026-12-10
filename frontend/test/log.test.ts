import { installAdapterTransport } from '../src/host/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fetchLog, mergeLogEntries, openRateModal, renderLog } from '../src/log';
import type { LogEntry, MergedRow } from '../src/log';
import { setToken } from '../src/calib';

beforeEach(() => {
  localStorage.clear();
  document.body.innerHTML = '';
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('mergeLogEntries', () => {
  it('returns empty for no entries', () => {
    expect(mergeLogEntries([])).toEqual([]);
  });

  it('groups shoot + rate on same target+pass_time into one row', () => {
    const entries: LogEntry[] = [
      { target_id: 'tokyo-night', pass_time: '2024-10-17T12:00:00Z', action: 'shoot', score_at_time: 87, received_at: '2024-10-17T12:00:30Z' },
      { target_id: 'tokyo-night', pass_time: '2024-10-17T12:00:00Z', action: 'rate', rating: 4, observed_obstruction: 'clear', received_at: '2024-10-17T13:00:00Z' },
    ];
    const merged = mergeLogEntries(entries);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.action).toBe('shoot');
    expect(merged[0]?.rating).toBe(4);
    expect(merged[0]?.observed_obstruction).toBe('clear');
  });

  it('keeps shoot + skip events even without ratings', () => {
    const entries: LogEntry[] = [
      { target_id: 't1', pass_time: '2024-10-17T12:00:00Z', action: 'shoot', received_at: '2024-10-17T12:00:30Z' },
      { target_id: 't2', pass_time: '2024-10-17T12:30:00Z', action: 'skip', received_at: '2024-10-17T12:30:30Z' },
    ];
    const merged = mergeLogEntries(entries);
    expect(merged).toHaveLength(2);
  });

  it('orders by received_at descending', () => {
    const entries: LogEntry[] = [
      { target_id: 'old', pass_time: '2024-10-17T11:00:00Z', action: 'shoot', received_at: '2024-10-17T11:00:00Z' },
      { target_id: 'newer', pass_time: '2024-10-17T13:00:00Z', action: 'shoot', received_at: '2024-10-17T13:00:00Z' },
      { target_id: 'mid', pass_time: '2024-10-17T12:00:00Z', action: 'shoot', received_at: '2024-10-17T12:00:00Z' },
    ];
    const merged = mergeLogEntries(entries);
    expect(merged.map((m) => m.target_id)).toEqual(['newer', 'mid', 'old']);
  });

  it('latest rate wins when two ratings exist', () => {
    const entries: LogEntry[] = [
      { target_id: 't', pass_time: '2024-10-17T12:00:00Z', action: 'shoot', received_at: '2024-10-17T12:00:30Z' },
      { target_id: 't', pass_time: '2024-10-17T12:00:00Z', action: 'rate', rating: 2, received_at: '2024-10-17T13:00:00Z' },
      { target_id: 't', pass_time: '2024-10-17T12:00:00Z', action: 'rate', rating: 5, received_at: '2024-10-17T14:00:00Z' },
    ];
    const merged = mergeLogEntries(entries);
    expect(merged[0]?.rating).toBe(5);
  });

  it('shows the stored name, else a loaded target name, else the id', () => {
    const list = document.createElement('div');
    const empty = document.createElement('div');
    const stats = document.createElement('div');
    const names = new Map<string, string>([['tokyo-night', 'Tokyo at night']]);
    const rows = mergeLogEntries([
      { target_id: 'tokyo-night', target_name: 'Stored Tokyo', pass_time: '2024-10-17T12:00:00Z', action: 'shoot', received_at: '2024-10-17T12:00:30Z' },
      { target_id: 'tokyo-night', pass_time: '2024-10-17T13:00:00Z', action: 'shoot', received_at: '2024-10-17T13:00:30Z' },
      { target_id: 'gone-target', pass_time: '2024-10-17T14:00:00Z', action: 'shoot', received_at: '2024-10-17T14:00:30Z' },
    ], names);
    renderLog(list, empty, stats, rows, () => {});
    const labels = [...list.querySelectorAll('.row-target')].map((node) => node.textContent);
    expect(labels).toEqual(['gone-target', 'Tokyo at night', 'Stored Tokyo']);
  });

  it('orphan rate (no matching shoot) is dropped', () => {
    const entries: LogEntry[] = [
      { target_id: 't', pass_time: '2024-10-17T12:00:00Z', action: 'rate', rating: 4, received_at: '2024-10-17T12:00:00Z' },
    ];
    expect(mergeLogEntries(entries)).toEqual([]);
  });
});

describe('fetchLog', () => {
  it('reads through the signed-in session without a token', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ entries: [] })));
    installAdapterTransport(fetchMock);
    const entries = await fetchLog();
    expect(entries).toEqual([]);
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/api/log'), expect.objectContaining({
      credentials: 'same-origin', redirect: 'manual', headers: {},
    }));
  });

  it('hits /api/log with the token header', async () => {
    setToken('abc');
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ entries: [{ target_id: 't', pass_time: '2024-10-17T12:00:00Z', action: 'shoot' }] }), { status: 200 }),
    );
    installAdapterTransport(fetchMock);
    const entries = await fetchLog();
    expect(entries).toHaveLength(1);
    const calls = fetchMock.mock.calls as unknown[][];
    const headers = (calls[0]?.[1] as RequestInit | undefined)?.headers as Record<string, string> | undefined;
    expect(headers?.['x-calib-token']).toBe('abc');
  });

  it('returns [] on non-2xx', async () => {
    setToken('abc');
    installAdapterTransport(vi.fn(async () => new Response('err', { status: 500 })));
    const entries = await fetchLog();
    expect(entries).toEqual([]);
  });

  it('returns [] on network error', async () => {
    setToken('abc');
    installAdapterTransport(vi.fn(async () => { throw new Error('offline'); }));
    const entries = await fetchLog();
    expect(entries).toEqual([]);
  });

  it('appends &profile=<name> when profileName is supplied (slot 8)', async () => {
    setToken('abc');
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ entries: [] }), { status: 200 }));
    installAdapterTransport(fetchMock);
    await fetchLog('', 100, 'jack');
    const calls = fetchMock.mock.calls as unknown[][];
    expect(calls[0]?.[0]).toBe('/api/log?limit=100&profile=jack');
  });

  it('omits &profile= when profileName is undefined (back-compat)', async () => {
    setToken('abc');
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ entries: [] }), { status: 200 }));
    installAdapterTransport(fetchMock);
    await fetchLog('', 100);
    const calls = fetchMock.mock.calls as unknown[][];
    expect(calls[0]?.[0]).toBe('/api/log?limit=100');
  });

  it('URL-encodes the profile name defensively (worker re-validates shape)', async () => {
    setToken('abc');
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ entries: [] }), { status: 200 }));
    installAdapterTransport(fetchMock);
    // Pass a string that would break the query if not encoded. The worker
    // 400s on invalid shapes; this test just verifies the helper escapes
    // the value rather than splicing it raw into the URL.
    await fetchLog('', 50, 'has space&u=evil');
    const calls = fetchMock.mock.calls as unknown[][];
    expect(calls[0]?.[0]).toBe(
      `/api/log?limit=50&profile=${encodeURIComponent('has space&u=evil')}`,
    );
  });

  it('honors baseUrl + custom limit alongside profileName', async () => {
    setToken('abc');
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ entries: [] }), { status: 200 }));
    installAdapterTransport(fetchMock);
    expect(await fetchLog('https://api.example.com', 25, 'jack')).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    await fetchLog(location.origin, 25, 'jack');
    const calls = fetchMock.mock.calls as unknown[][];
    expect(calls[0]?.[0]).toBe(`${location.origin}/api/log?limit=25&profile=jack`);
  });
});

describe('renderLog', () => {
  it('shows empty state when zero rows', () => {
    document.body.innerHTML = '<div id="list"></div><div id="empty" hidden></div><div id="stats"></div>';
    const list = document.getElementById('list')!;
    const empty = document.getElementById('empty')!;
    const stats = document.getElementById('stats')!;
    const count = renderLog(list, empty, stats, [], () => undefined);
    expect(count).toBe(0);
    expect(empty.hidden).toBe(false);
    expect(stats.children.length).toBe(0);
  });

  it('renders a row per merged entry', () => {
    document.body.innerHTML = '<div id="list"></div><div id="empty" hidden></div><div id="stats"></div>';
    const list = document.getElementById('list')!;
    const empty = document.getElementById('empty')!;
    const stats = document.getElementById('stats')!;
    const rows: MergedRow[] = [
      { target_id: 'a', target_name: 'A', pass_time: '2024-10-17T12:00:00Z', action: 'shoot', received_at: '2024-10-17T12:00:30Z' },
      { target_id: 'b', target_name: 'B', pass_time: '2024-10-17T12:30:00Z', action: 'skip', received_at: '2024-10-17T12:30:30Z' },
    ];
    const count = renderLog(list, empty, stats, rows, () => undefined);
    expect(count).toBe(2);
    expect(empty.hidden).toBe(true);
    expect(list.querySelectorAll('.log-row')).toHaveLength(2);
  });

  it('shows Rate button for unrated shoots only', () => {
    document.body.innerHTML = '<div id="list"></div><div id="empty" hidden></div><div id="stats"></div>';
    const list = document.getElementById('list')!;
    const empty = document.getElementById('empty')!;
    const stats = document.getElementById('stats')!;
    const rows: MergedRow[] = [
      { target_id: 'a', target_name: 'A', pass_time: '2024-10-17T12:00:00Z', action: 'shoot', received_at: '2024-10-17T12:00:30Z' },
      { target_id: 'b', target_name: 'B', pass_time: '2024-10-17T12:30:00Z', action: 'shoot', received_at: '2024-10-17T12:30:30Z', rating: 4 },
      { target_id: 'c', target_name: 'C', pass_time: '2024-10-17T13:00:00Z', action: 'skip', received_at: '2024-10-17T13:00:30Z' },
    ];
    renderLog(list, empty, stats, rows, () => undefined);
    expect(list.querySelectorAll('.row-rate-btn')).toHaveLength(1);
    expect(list.querySelectorAll('.row-rating-stars')).toHaveLength(1);
  });

  it('emits onRate callback when Rate clicked', () => {
    document.body.innerHTML = '<div id="list"></div><div id="empty" hidden></div><div id="stats"></div>';
    const list = document.getElementById('list')!;
    const empty = document.getElementById('empty')!;
    const stats = document.getElementById('stats')!;
    const rows: MergedRow[] = [
      { target_id: 'a', target_name: 'A', pass_time: '2024-10-17T12:00:00Z', action: 'shoot', received_at: '2024-10-17T12:00:30Z' },
    ];
    const onRate = vi.fn();
    renderLog(list, empty, stats, rows, onRate);
    list.querySelector<HTMLButtonElement>('.row-rate-btn')!.click();
    expect(onRate).toHaveBeenCalledOnce();
    expect(onRate.mock.calls[0]![0].target_id).toBe('a');
  });

  it('shows aggregate stats', () => {
    document.body.innerHTML = '<div id="list"></div><div id="empty" hidden></div><div id="stats"></div>';
    const list = document.getElementById('list')!;
    const empty = document.getElementById('empty')!;
    const stats = document.getElementById('stats')!;
    const rows: MergedRow[] = [
      { target_id: 'a', target_name: 'A', pass_time: '2024-10-17T12:00:00Z', action: 'shoot', received_at: '2024-10-17T12:00:30Z', rating: 5 },
      { target_id: 'b', target_name: 'B', pass_time: '2024-10-17T12:30:00Z', action: 'shoot', received_at: '2024-10-17T12:30:30Z' },
      { target_id: 'c', target_name: 'C', pass_time: '2024-10-17T13:00:00Z', action: 'skip', received_at: '2024-10-17T13:00:30Z' },
    ];
    renderLog(list, empty, stats, rows, () => undefined);
    expect(stats.textContent).toContain('total: 3');
    expect(stats.textContent).toContain('shoots: 2');
    expect(stats.textContent).toContain('rated: 1/2');
  });
});

describe('openRateModal', () => {
  function sampleRow(overrides: Partial<MergedRow> = {}): MergedRow {
    return {
      target_id: 'tokyo',
      target_name: 'Tokyo / Osaka',
      pass_time: '2024-10-17T12:00:00Z',
      action: 'shoot',
      received_at: '2024-10-17T12:00:30Z',
      score_at_time: 87,
      ...overrides,
    };
  }

  it('renders the modal with target name and pass meta', () => {
    void openRateModal(sampleRow());
    const modal = document.querySelector('.modal');
    expect(modal).toBeTruthy();
    expect(modal?.querySelector('h3')?.textContent).toContain('Tokyo / Osaka');
    expect(modal?.querySelector('.modal-meta')?.textContent).toContain('87');
    expect(modal?.querySelectorAll('.star-btn')).toHaveLength(5);
    document.querySelector('.modal-backdrop')?.remove();
  });

  it('resolves false and removes the modal when the user clicks Cancel', async () => {
    const p = openRateModal(sampleRow());
    const cancel = document.querySelector<HTMLButtonElement>('.modal-actions .btn-skip');
    cancel?.click();
    const result = await p;
    expect(result).toBe(false);
    expect(document.querySelector('.modal-backdrop')).toBeNull();
  });

  it('resolves false when the backdrop is clicked', async () => {
    const p = openRateModal(sampleRow());
    const backdrop = document.querySelector<HTMLDivElement>('.modal-backdrop');
    // Dispatch a click whose target is the backdrop itself, not a child element.
    backdrop?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const result = await p;
    expect(result).toBe(false);
  });

  it('refuses to submit until a star is picked', () => {
    void openRateModal(sampleRow());
    const submit = document.querySelector<HTMLButtonElement>('.modal-actions .btn-shoot');
    submit?.click();
    expect(submit?.textContent).toContain('rating');
    expect(submit?.disabled).toBe(false);
    document.querySelector('.modal-backdrop')?.remove();
  });

  it('marks star buttons active up to the chosen rating', () => {
    void openRateModal(sampleRow());
    const stars = document.querySelectorAll<HTMLButtonElement>('.star-btn');
    stars[2]?.click();
    expect(stars[0]?.classList.contains('active')).toBe(true);
    expect(stars[1]?.classList.contains('active')).toBe(true);
    expect(stars[2]?.classList.contains('active')).toBe(true);
    expect(stars[3]?.classList.contains('active')).toBe(false);
    expect(stars[4]?.classList.contains('active')).toBe(false);
    document.querySelector('.modal-backdrop')?.remove();
  });

  it('posts a rate event with the chosen rating + obstruction and resolves true on success', async () => {
    setToken('abc');
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    installAdapterTransport(fetchMock);
    const p = openRateModal(sampleRow());

    const stars = document.querySelectorAll<HTMLButtonElement>('.star-btn');
    stars[3]?.click(); // rating = 4
    const select = document.querySelector<HTMLSelectElement>('.modal select');
    if (select) select.value = 'cloudy';
    const submit = document.querySelector<HTMLButtonElement>('.modal-actions .btn-shoot');
    submit?.click();

    const result = await p;
    expect(result).toBe(true);
    expect(fetchMock).toHaveBeenCalledOnce();
    const calls = fetchMock.mock.calls as unknown[][];
    const body = JSON.parse((calls[0]?.[1] as RequestInit).body as string);
    expect(body.action).toBe('rate');
    expect(body.rating).toBe(4);
    expect(body.observed_obstruction).toBe('cloudy');
    expect(body.dedupe_key).toContain('|rate|4');
  });

  it('omits observed_obstruction when the user leaves the select blank', async () => {
    setToken('abc');
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    installAdapterTransport(fetchMock);
    const p = openRateModal(sampleRow());

    document.querySelectorAll<HTMLButtonElement>('.star-btn')[0]?.click();
    document.querySelector<HTMLButtonElement>('.modal-actions .btn-shoot')?.click();
    await p;

    const calls = fetchMock.mock.calls as unknown[][];
    const body = JSON.parse((calls[0]?.[1] as RequestInit).body as string);
    expect(body.observed_obstruction).toBeUndefined();
  });

  it('resolves false when postCalib reports failure', async () => {
    setToken('abc');
    installAdapterTransport(vi.fn(async () => new Response('fail', { status: 500 })));
    const p = openRateModal(sampleRow());
    document.querySelectorAll<HTMLButtonElement>('.star-btn')[0]?.click();
    document.querySelector<HTMLButtonElement>('.modal-actions .btn-shoot')?.click();
    const result = await p;
    expect(result).toBe(false);
  });
});
