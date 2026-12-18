import { formatCountdown, formatUtcLabel } from '../countdown';
import { QUEUE_WINDOW_MS } from '../host/catalogue';
import { DEFAULT_DISTANCE_THRESHOLD_KM } from '../pass-filter';
import type { CuratedTarget, Track } from '../types';
import type { DevicePass, DevicePlan } from './index';
import { rankQueue, rankUpcoming, type GroundPick } from './ranking';

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

export type LocatePass = (pass: DevicePass, target: CuratedTarget, button: HTMLButtonElement) => void;

function card(pass: DevicePass, target: CuratedTarget, locate?: LocatePass) {
  const row = element('article', 'card');
  row.dataset.provenance = pass.provenance;
  row.dataset.closestApproach = pass.closest_approach;
  const time = element('time', 'card-countdown', formatUtcLabel(pass.closest_approach));
  time.dateTime = pass.closest_approach;
  const meta = element('div', 'card-meta');
  meta.append(
    element('span', 'tag', 'geometry only'),
    element('span', 'tag regime-' + pass.pass_regime, pass.pass_regime),
    element('span', 'look', Math.round(pass.nadir_distance_km) + ' km · ' +
      Math.round(pass.angle_off_nadir_deg) + '° off nadir'),
  );
  if (pass.approximate) meta.prepend(element('span', 'tag approximate', 'approximate'));
  if (locate) {
    const button = element('button', 'show-target', 'Show on map');
    button.type = 'button';
    button.dataset.targetId = target.id;
    button.onclick = () => locate(pass, target, button);
    meta.append(button);
  }
  row.append(element('div', 'card-name', target.name), time, meta);
  return row;
}

function prediction(pick: GroundPick): DevicePass {
  if (pick.canShoot || pick.pass.provenance !== 'device') throw new Error();
  return pick.pass;
}

function showDays(container: HTMLElement, passes: DevicePass[], render: (pass: DevicePass) => HTMLElement,
  previous: ReadonlyMap<string, boolean>) {
  const days = new Map<string, DevicePass[]>();
  for (const pass of passes) {
    const day = new Date(pass.closest_approach).toISOString().slice(0, 10);
    const group = days.get(day) ?? [];
    group.push(pass);
    days.set(day, group);
  }
  const rendered = new Map<string, HTMLDetailsElement>();
  const initial = ![...days.keys()].some(day => previous.has(day));
  container.dataset.passCount = String(passes.length);
  container.replaceChildren(...[...days].map(([day, rows], i) => {
    const section = element('details', 'prediction-day');
    section.id = 'day-' + day;
    const list = element('div', 'cards');
    section.append(element('summary', '', day + ' UTC · ' + rows.length + ' passes'), list);
    section.ontoggle = () => {
      if (section.open && !list.childElementCount) list.append(...rows.map(render));
    };
    section.open = initial ? i === 0 : previous.get(day) === true;
    rendered.set(day, section);
    if (section.open) list.append(...rows.map(render));
    return section;
  }));
  return rendered;
}

/** Use the shell's wall clock. A result belongs only to the worker that started it. */
export function publicPlan(view: HTMLElement, track: Track, targets: CuratedTarget[],
  restored: ReadonlyMap<string, boolean> = new Map(), locate?: LocatePass) {
  const queue = document.getElementById('cards')!;
  const upcoming = document.getElementById('upcoming-cards')!;
  const empty = document.getElementById('empty')!;
  const laterEmpty = document.getElementById('upcoming-empty')!;
  const byId = new Map(targets.map(target => [target.id, target]));
  const render = (pass: DevicePass) => card(pass, byId.get(pass.target_id)!, locate);
  let worker: Worker | undefined;
  let device: DevicePass[] | undefined;
  let firstLater: DevicePass | undefined;
  let started: number | undefined;
  let last = -Infinity;
  let next = Infinity;

  let saved = new Map(restored);
  let rendered = new Map<string, HTMLDetailsElement>();
  let detached = false;

  function rememberDays() {
    if (!rendered.size) return;
    saved = new Map([...rendered].map(([day, section]) => [day, section.open]));
    rendered.clear();
  }

  function reset(state: 'loading' | 'unavailable') {
    rememberDays();
    worker?.terminate();
    worker = undefined;
    device = undefined;
    firstLater = undefined;
    queue.replaceChildren();
    upcoming.replaceChildren();
    delete upcoming.dataset.passCount;
    view.dataset.predictionState = state;
    empty.hidden = laterEmpty.hidden = false;
    empty.textContent = laterEmpty.textContent = state === 'loading'
      ? 'The signed-out snapshot has no published passes.'
      : 'Pass predictions unavailable. Reopen SNAP to try again.';
  }

  function start(now: number) {
    reset('loading');
    started = now;
    const current = new Worker(new URL('./public-worker.ts', import.meta.url), { type: 'module' });
    worker = current;
    const failed = (event: Event) => {
      event.preventDefault();
      if (worker === current) reset('unavailable');
    };
    current.onerror = failed;
    current.onmessageerror = failed;
    current.onmessage = ({ data }: MessageEvent<DevicePass[] | null>) => {
      if (worker !== current) return;
      current.terminate();
      worker = undefined;
      if (!Array.isArray(data) || data.some(row => !row || row.provenance !== 'device'
        || !byId.has(row.target_id) || row.approximate !== true
        || !Number.isFinite(Date.parse(row.closest_approach)) || !Number.isFinite(row.nadir_distance_km)
        || !Number.isFinite(row.angle_off_nadir_deg) || !['day', 'night', 'terminator'].includes(row.pass_regime))) {
        reset('unavailable');
        return;
      }
      device = data;
      next = -Infinity;
      tick(Date.now());
    };
    current.postMessage({ startMs: now, track, targets } satisfies DevicePlan);
  }

  function refresh(now: number, rows: DevicePass[]) {
    const input = {
      nowMs: now, device: rows, filter: 'all', canShoot: () => false,
      removedCuratedIds: [], distanceThresholdKm: DEFAULT_DISTANCE_THRESHOLD_KM,
    } as const;
    const soon = rankQueue({ ...input, top5: [],
      launches: { artifact: null, pointer: null, availability: 'unavailable' },
    }).ground.map(prediction);
    const later = rankUpcoming({ ...input, published: [] }).map(prediction);
    queue.replaceChildren(...soon.map(render));
    if (!firstLater || firstLater !== later[0]) {
      rememberDays();
      rendered = showDays(upcoming, later, render, saved);
      firstLater = later[0];
    }
    empty.textContent = 'No passes in the next 90 minutes.';
    laterEmpty.textContent = 'No later passes in the next seven days.';
    empty.hidden = !!soon.length;
    laterEmpty.hidden = !!later.length;
    next = Math.min(
      soon.length ? Date.parse(soon[0]!.closest_approach) : Infinity,
      later.length ? Date.parse(later[0]!.closest_approach) - QUEUE_WINDOW_MS : Infinity,
    );
    view.dataset.predictionState = 'ready';
  }

  function tick(now: number) {
    if (detached) return;
    try {
      if (started === undefined || now < last || now - started >= 3_600_000) start(now);
      last = now;
      if (!device) return;
      if (now >= next) refresh(now, device);
      for (const time of queue.querySelectorAll('time')) {
        const text = formatUtcLabel(time.dateTime) + ' · ' + formatCountdown(time.dateTime, now);
        if (time.textContent !== text) time.textContent = text;
      }
    } catch {
      reset('unavailable');
    }
  }

  function detach() {
    if (!detached) {
      detached = true;
      reset('loading');
    }
    return new Map(saved);
  }

  return { tick, detach };
}
