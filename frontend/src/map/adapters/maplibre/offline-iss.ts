import { LngLat, Map as MapLibre, addProtocol, removeProtocol, type RasterTileSource } from 'maplibre-gl';
import type { HostPort } from '../../../host/facade';
import { baselineMap, mapProtocol } from '../../../host/ios-map';
import type { Track } from '../../../types';
import { bucketFor, createComposer, ISS_TILE_PX, type FetchBytes } from '../../../iss-view/compose';
import { TOWN_LABEL_FOV_DEG } from '../../../iss-view/fov';
import { placeScreenLabels } from '../../../iss-view/label-layout';
import { EARTH_VIEW_ROLL_DEG, sceneFrame, sensorField } from '../../../iss-view/model';
import { placesOnDisk, type CatalogPoint } from '../../../iss-view/place-labels';
import { attachPlan } from './offline-plan';
import type { ScenePose } from '../../../iss-g1/model';

const protocol = 'snap-earth';
const size = ISS_TILE_PX;

function surface() {
  const ctx = new OffscreenCanvas(size, size).getContext('2d');
  if (!ctx) throw new Error('Earth imagery unavailable');
  return ctx;
}

async function bitmap(bytes: ArrayBuffer) {
  const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  if (image.width === size && image.height === size) return image;
  image.close();
  throw new Error('Incorrect Earth tile dimensions');
}

/** Both selected rasters cover exactly z0–5. Crop their matching parent footprints
 * before computing twilight. Scale the whole parent and clip at the canvas
 * edge so WebKit can interpolate across adjacent child tiles. */
function baselineReader(host: HostPort): FetchBytes {
  return async (url, signal) => {
    const match = /^snap-map:\/\/(blue-marble-baseline|black-marble-2016-baseline)\/([0-8])\/(\d+)\/(\d+)\.png$/.exec(url);
    if (!match) throw new Error('Unexpected Earth tile');
    const [z, x, y] = match.slice(2).map(Number) as [number, number, number];
    const level = Math.min(5, z);
    const scale = 2 ** (z - level);
    const path = [match[1], level, Math.floor(x / scale), Math.floor(y / scale)].join('/') + '.png';
    const raw = await host.request(mapProtocol + '://' + path);
    const bytes = await raw.arrayBuffer();
    signal.throwIfAborted();
    if (scale === 1) return { ok: true, bytes };
    const image = await bitmap(bytes);
    try {
      const ctx = surface();
      ctx.drawImage(image, -(x % scale) * size, -(y % scale) * size, size * scale, size * scale);
      return { ok: true, bytes: await (await ctx.canvas.convertToBlob()).arrayBuffer() };
    } finally {
      image.close();
    }
  };
}

function registerEarth(host: HostPort) {
  const composer = createComposer({
    fetchBytes: baselineReader(host),
    async decode(bytes) {
      const image = await bitmap(bytes);
      try {
        const ctx = surface();
        ctx.drawImage(image, 0, 0);
        return { rgba: ctx.getImageData(0, 0, size, size).data, width: size, height: size, close() {} };
      } finally {
        image.close();
      }
    },
    async encode(rgba) {
      const ctx = surface();
      ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), size, size), 0, 0);
      return (await ctx.canvas.convertToBlob()).arrayBuffer();
    },
  });
  addProtocol(protocol, async ({ url }, { signal }) => {
    const match = /^snap-earth:\/\/lit\/(-?\d+)\/([0-8])\/(\d+)\/(\d+)$/.exec(url);
    if (!match) throw new Error('Invalid Earth request');
    const result = await composer.compose(Number(match[2]), Number(match[3]), Number(match[4]), Number(match[1]), signal);
    signal.throwIfAborted();
    if (!result.ok) throw new Error('Earth imagery unavailable');
    return { data: result.derived };
  });
}

function showNames(map: MapLibre, layer: HTMLElement, pose: ScenePose, fov: number, catalog: readonly CatalogPoint[]) {
  const width = layer.clientWidth;
  const height = layer.clientHeight;
  const points = placesOnDisk(pose.camera.latDeg, pose.camera.lonDeg, pose.altitudeM,
    pose.bearingDeg, pose.analyticPitchDeg, fov, catalog);
  const names = new Set<string>();
  const candidates = points.flatMap(point => {
    const { x, y } = map.project([point.lon, point.lat]);
    if (!(x > 0 && y > 0 && x < width && y < height) || names.has(point.name)) return [];
    names.add(point.name);
    return [{ ...point, x, y, width: point.name.length * 8 + 10, height: 16 }];
  });
  layer.replaceChildren(...placeScreenLabels(candidates, { width, height }).map(point => {
    const node = document.createElement('span');
    node.className = 'iss-place iss-place-' + point.kind;
    node.textContent = point.name;
    node.style.left = (point.x + point.offsetX) + 'px';
    node.style.top = (point.y + point.offsetY) + 'px';
    return node;
  }));
}

export function createOfflineIss(pane: HTMLElement, host: HostPort, track: Track,
  labels: { near: readonly CatalogPoint[]; towns: readonly CatalogPoint[] }, now: number) {
  pane.innerHTML = '<div class="earth-view"><div class="atlas-tools" role="group" aria-label="ISS camera">' +
    '<button type="button" aria-label="Widen ISS view" disabled>−</button><output></output>' +
    '<button type="button" aria-label="Narrow ISS view">+</button>' +
    '<button type="button" aria-label="ISS labels" aria-pressed="true">Labels</button></div>' +
    '<div class="earth-stage"><div class="earth-camera"></div><div class="earth-names"></div></div>' +
    '<p class="atlas-credit"></p></div>';
  const stage = pane.querySelector<HTMLElement>('.earth-stage')!;
  const frame = pane.querySelector<HTMLElement>('.earth-camera')!;
  const names = pane.querySelector<HTMLElement>('.earth-names')!;
  const wide = pane.querySelector<HTMLButtonElement>('button:first-child')!;
  const zoom = pane.querySelector<HTMLButtonElement>('output + button')!;
  const field = pane.querySelector('output')!;
  const angles = [sensorField().vertical, 40, TOWN_LABEL_FOV_DEG];
  let level = 0;
  const visible = pane.querySelector<HTMLButtonElement>('button:last-child')!;
  pane.querySelector('.atlas-credit')!.textContent = baselineMap().credit;
  const map = new MapLibre({
    container: frame, interactive: false, centerClampedToGround: false, attributionControl: false,
    pixelRatio: Math.min(devicePixelRatio, 1.5), fadeDuration: 0,
    style: { version: 8, projection: { type: 'vertical-perspective' }, sources: {}, layers: [] },
  });
  registerEarth(host);
  const warning = document.createElement('span');
  warning.className = 'atlas-message';
  warning.textContent = 'Loading Earth…';
  stage.append(warning);
  pane.dataset.state = 'loading';
  let ready = false;
  let removed = false;
  let bucket: number | undefined;
  let time = now;
  const plan = attachPlan(pane, host, track, now);
  const closeUp = labels.near.concat(labels.towns);
  function fail() {
    if (removed) return;
    pane.setAttribute('aria-busy', 'false');
    pane.dataset.state = 'error';
    wide.disabled = zoom.disabled = visible.disabled = true;
    warning.textContent = 'Earth unavailable. Select ISS to retry.';
    warning.hidden = false;
  }
  function tick(at: number) {
    time = at;
    plan.tick(at);
    if (!ready || pane.dataset.state === 'error') return;
    try {
      aim();
    } catch {
      fail();
    }
  }
  function aim() {
    const scene = sceneFrame(track, time, 'nadir');
    if (!scene.ok) return fail();
    const { pose } = scene;
    const fov = angles[level]!;
    const tight = fov <= TOWN_LABEL_FOV_DEG;
    field.textContent = Math.round(fov) + '° FOV';
    map.setVerticalFieldOfView(fov);
    const camera = map.calculateCameraOptionsFromTo(
      new LngLat(pose.camera.lonDeg, pose.camera.latDeg), pose.altitudeM,
      new LngLat(pose.targetLonDeg, pose.targetLatDeg), 0,
    );
    map.jumpTo({ ...camera, bearing: pose.bearingDeg, roll: EARTH_VIEW_ROLL_DEG });
    const next = bucketFor(time);
    if (next !== bucket) {
      pane.setAttribute('aria-busy', 'true');
      const tiles = [protocol + '://lit/' + next + '/{z}/{x}/{y}'];
      if (bucket === undefined) {
        map.addSource('earth', { type: 'raster', tileSize: size, maxzoom: 8, tiles });
        map.addLayer({ id: 'earth', type: 'raster', source: 'earth', paint: { 'raster-fade-duration': 0 } });
      } else {
        map.getSource<RasterTileSource>('earth')!.setTiles(tiles);
      }
      bucket = next;
    }
    if (visible.getAttribute('aria-pressed') === 'true') showNames(map, names, pose, fov, tight ? closeUp : labels.near);
    else names.replaceChildren();
  }
  for (const button of [wide, zoom]) button.onclick = () => {
    level += button === wide ? -1 : 1;
    wide.disabled = level === 0;
    zoom.disabled = level === angles.length - 1;
    pane.setAttribute('aria-busy', 'true');
    tick(time);
  };
  visible.onclick = () => {
    visible.setAttribute('aria-pressed', String(visible.getAttribute('aria-pressed') !== 'true'));
    tick(time);
  };
  map.on('error', fail);
  map.on('webglcontextlost', fail);
  map.once('load', () => {
    if (removed) return;
    ready = true;
    tick(time);
  });
  map.on('idle', () => {
    if (removed || bucket === undefined || pane.dataset.state === 'error') return;
    pane.dataset.state = 'ready';
    pane.setAttribute('aria-busy', 'false');
    warning.hidden = true;
  });
  const resize = new ResizeObserver(() => {
    map.resize();
    tick(time);
  });
  resize.observe(frame);
  return {
    tick,
    remove() {
      removed = true;
      ready = false;
      resize.disconnect();
      plan.remove();
      map.remove();
      removeProtocol(protocol);
      pane.replaceChildren();
    },
  };
}
