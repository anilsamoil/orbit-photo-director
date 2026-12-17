import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { publicPlan } from '../src/plan-extend/public-plan';
import { TRACK_FIXTURE } from './maplibre-double';

const now = Date.parse('2026-11-14T12:00:00Z');
const hour = 3_600_000;
const target = {
  id: 'sample', name: 'Sample', priority: 1, regime: 'any',
  geom: { type: 'point', lat: 0, lon: 0 },
} as const;
const sections = () => [...document.querySelectorAll('details')];
const expanded = () => sections().map(node => node.open);
const jobs: TestWorker[] = [];

class TestWorker {
  onmessage!: (message: { data: unknown }) => void;
  terminate = vi.fn();
  postMessage() { jobs.push(this); }
  complete(hours = [1, 2, 25, 49]) {
    this.onmessage({ data: hours.map(h => ({
      target_id: target.id, provenance: 'device', approximate: true, pass_regime: 'day',
      nadir_distance_km: 300, angle_off_nadir_deg: 35,
      closest_approach: new Date(now + h * hour).toISOString(),
    })) });
  }
}

function mount(saved?: ReadonlyMap<string, boolean>) {
  const view = document.querySelector('main')!;
  const plan = publicPlan(view, TRACK_FIXTURE, [target], saved);
  plan.tick(now);
  return plan;
}

beforeEach(() => {
  document.body.innerHTML = '<main><div id="cards"></div><div id="upcoming-cards"></div>' +
    '<div id="empty"></div><div id="upcoming-empty"></div></main>';
  vi.spyOn(Date, 'now').mockReturnValue(now);
  vi.stubGlobal('Worker', TestWorker);
});

afterEach(() => {
  jobs.length = 0;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

it('isolates two display mirrors and a signed-out baseline with the same public data', () => {
  function show(saved?: ReadonlyMap<string, boolean>) {
    const plan = mount(saved);
    jobs.at(-1)!.complete();
    return plan;
  }
  const first = show();
  sections()[0]!.open = false;
  sections()[2]!.open = true;
  const left = first.detach();
  expect([...left]).toEqual([['2026-11-14', false], ['2026-11-15', false], ['2026-11-16', true]]);
  expect(document.querySelectorAll('.card, details')).toHaveLength(0);
  const publicView = show();
  expect(expanded()).toEqual([true, false, false]);
  sections()[0]!.open = false;
  const baseline = publicView.detach();
  const second = show();
  expect(expanded()).toEqual([true, false, false]);
  sections()[1]!.open = true;
  const right = second.detach();
  const again = show(left);
  expect(expanded()).toEqual([false, false, true]);
  again.detach();
  const signedOut = show(baseline);
  expect(expanded()).toEqual([false, false, false]);
  signedOut.detach();
  show(right);
  expect(expanded()).toEqual([true, true, false]);
});

it('preserves the chosen UTC day when the first row moves to Queue', () => {
  const plan = mount();
  jobs[0]!.complete();
  sections()[2]!.open = true;
  plan.tick(now + hour / 2);
  expect(expanded()).toEqual([false, true]);
  expect([...plan.detach()]).toEqual([['2026-11-15', false], ['2026-11-16', true]]);
});

it('opens the first day again when the restored dates all aged out', () => {
  mount(new Map([['2026-11-13', false]]));
  jobs[0]!.complete();
  expect(expanded()).toEqual([true, false, false]);
});

it('detaches a pending calculation and ignores late replies, ticks and repeated detach calls', () => {
  const old = mount();
  const worker = jobs[0]!;
  old.detach();
  expect(worker.terminate).toHaveBeenCalledTimes(1);
  mount();
  jobs[1]!.complete();
  worker.complete([25]);
  worker.onmessage({ data: null });
  expect(expanded()).toEqual([true, false, false]);
  old.tick(now + hour);
  expect(jobs).toHaveLength(2);
  old.detach();
  expect(expanded()).toEqual([true, false, false]);
});

it('copies both sides of the display handoff even when a refresh is pending', () => {
  const source = new Map([['2026-11-14', false], ['2026-11-15', true]]);
  const plan = mount(source);
  source.clear();
  jobs[0]!.complete();
  expect(expanded()).toEqual([false, true, false]);
  sections()[2]!.open = true;
  plan.tick(now + hour);
  const saved = plan.detach();
  expect([...saved.values()]).toEqual([false, true, true]);
  saved.clear();
  expect(plan.detach().size).toBe(3);
});
