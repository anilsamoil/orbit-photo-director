import { Map as MapLibre, type GeoJSONSource } from 'maplibre-gl';
import { wrapLon } from '../../../geo';
import type { HostPort } from '../../../host/facade';
import { baselineMap } from '../../../host/ios-map';
import { liveIssNow } from '../../../iss';
import { terminatorNightPolygonFeatures } from '../../../terminator';
import type { Track } from '../../../types';

function night(time: number): GeoJSON.FeatureCollection {
  return { type: 'FeatureCollection', features: terminatorNightPolygonFeatures(new Date(time)) };
}

/** Keep both halves of the ground track in the station's world copy
 * even when one crosses the date line. */
function groundTrack(map: MapLibre, track: Track, time: number, direction: number) {
  const center = map.getCenter().lng;
  const points = [];
  for (let seconds = 0; seconds <= 300; seconds += 15) {
    const point = liveIssNow(track, time + direction * seconds * 1000);
    if (!point) break;
    const { x, y } = map.project([center + wrapLon(point.lon - center), point.lat]);
    points.push(x.toFixed(2) + ',' + y.toFixed(2));
  }
  return points.join(' ');
}

function createPlan(pane: HTMLElement, host: HostPort, track: Track, now: number) {
  const panel = document.createElement('section');
  panel.className = 'earth-plan';
  panel.setAttribute('aria-label', 'ISS Plan');
  panel.innerHTML = '<div class="atlas-tools"><h2>Plan</h2><time></time><div>' +
    '<button type="button" aria-label="Zoom out Plan">−</button>' +
    '<button type="button" aria-label="Zoom in Plan">+</button></div></div>' +
    '<div class="plan-surface"><div class="plan-map"></div>' +
    '<div class="plan-overlay" hidden><svg aria-hidden="true"><polyline/><polyline/></svg>' +
    '<span class="atlas-iss">ISS</span><span class="atlas-level"></span></div>' +
    '<div class="atlas-message" role="status"></div></div><p class="atlas-credit"></p>';
  const frame = panel.querySelector<HTMLElement>('.plan-map')!;
  const overlay = panel.querySelector<HTMLElement>('.plan-overlay')!;
  const level = panel.querySelector<HTMLElement>('.atlas-level')!;
  const clock = panel.querySelector('time')!;
  const message = panel.querySelector<HTMLElement>('.atlas-message')!;
  const minus = panel.querySelector<HTMLButtonElement>('button:first-child')!;
  const plus = panel.querySelector<HTMLButtonElement>('button:last-child')!;
  const behind = panel.querySelector('polyline:first-child')!;
  const ahead = panel.querySelector('polyline:last-child')!;
  const { templates, blueCredit } = baselineMap();
  panel.querySelector('.atlas-credit')!.textContent = blueCredit;
  pane.prepend(panel);

  let time = now;
  let map: MapLibre | undefined;
  let loaded = false;
  let drawn = NaN;
  let shaded = NaN;
  let zoom = 4;
  let moving = false;

  /** At the ISS latitude limit the nearest Mercator edge is just over
   * 0.33 worlds away. Keep the station centered even in tall views. */
  const minZoom = () => Math.max(3, Math.ceil(Math.log2(frame.clientHeight / (256 * 0.66))));

  function stop() {
    loaded = false;
    const previous = map;
    map = undefined;
    previous?.remove();
  }

  function fail() {
    if (panel.dataset.state === 'error') return;
    panel.dataset.state = 'error';
    panel.setAttribute('aria-busy', 'false');
    plus.disabled = minus.disabled = true;
    overlay.hidden = true;
    message.hidden = false;
    message.innerHTML = '<span>Plan unavailable</span>';
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.textContent = 'Retry Plan';
    retry.onclick = start;
    message.append(retry);
  }

  function tick(at: number) {
    time = at;
    if (!moving && drawn !== at) draw();
  }

  function draw() {
    if (!map || !loaded || panel.dataset.state === 'error') return;
    try {
      const at = time;
      const point = liveIssNow(track, at);
      if (!point) return fail();
      moving = true;
      const stamp = new Date(at).toISOString();
      clock.dateTime = stamp;
      clock.textContent = stamp.slice(11, 19) + ' UTC';
      map.jumpTo({ center: [point.lon, point.lat], zoom: zoom - 1 });
      if (Math.floor(shaded / 60000) !== Math.floor(at / 60000)) {
        map.getSource<GeoJSONSource>('shade')!.setData(night(at));
        shaded = at;
      }
      behind.setAttribute('points', groundTrack(map, track, at, -1));
      ahead.setAttribute('points', groundTrack(map, track, at, 1));
      drawn = at;
    } catch {
      fail();
    }
  }

  function start() {
    stop();
    panel.dataset.state = 'loading';
    panel.setAttribute('aria-busy', 'true');
    message.textContent = 'Loading Plan…';
    plus.disabled = minus.disabled = true;
    drawn = NaN;
    try {
      const point = liveIssNow(track, time);
      if (!point) return fail();
      const tile = host.tileUrl('gibs-blue-marble', templates['gibs-blue-marble']);
      shaded = time;
      zoom = Math.max(minZoom(), zoom);
      const current = map = new MapLibre({
        container: frame, interactive: false, attributionControl: false, fadeDuration: 0,
        center: [point.lon, point.lat], zoom: zoom - 1, pixelRatio: Math.min(devicePixelRatio, 1.5),
        style: {
          version: 8,
          sources: {
            marble: { type: 'raster', tiles: [tile], tileSize: 256, maxzoom: 5 },
            shade: { type: 'geojson', data: night(time) },
          },
          layers: [
            { id: 'day', type: 'raster', source: 'marble', paint: { 'raster-fade-duration': 0 } },
            { id: 'night', type: 'fill', source: 'shade', paint: { 'fill-color': '#061225', 'fill-opacity': 0.4 } },
          ],
        },
      });
      const unavailable = () => { if (map === current) fail(); };
      current.on('error', unavailable);
      current.on('webglcontextlost', unavailable);
      current.once('load', () => {
        if (map !== current) return;
        loaded = true;
        draw();
      });
      current.on('idle', () => {
        if (map !== current || !loaded || panel.dataset.state === 'error') return;
        moving = false;
        panel.dataset.state = 'ready';
        panel.setAttribute('aria-busy', 'false');
        minus.disabled = zoom === minZoom();
        plus.disabled = zoom === 7;
        level.textContent = 'Zoom ' + zoom + (zoom > 5 ? ' · enlarged' : '');
        overlay.hidden = false;
        message.hidden = true;
        if (drawn !== time) draw();
      });
    } catch {
      fail();
    }
  }

  for (const button of [minus, plus]) button.onclick = () => {
    zoom += button === minus ? -1 : 1;
    panel.setAttribute('aria-busy', 'true');
    plus.disabled = minus.disabled = true;
    draw();
  };
  const resize = new ResizeObserver(() => {
    if (!map || panel.dataset.state === 'error') return;
    zoom = Math.max(minZoom(), zoom);
    map.resize();
    draw();
  });
  resize.observe(frame);
  start();
  return {
    tick,
    remove() {
      resize.disconnect();
      stop();
      panel.remove();
    },
  };
}

export function attachPlan(pane: HTMLElement, host: HostPort, track: Track, now: number) {
  const wide = matchMedia('(min-width: 720px) and (min-height: 540px)');
  let plan: ReturnType<typeof createPlan> | undefined;
  function layout() {
    if (wide.matches) plan ??= createPlan(pane, host, track, now);
    else {
      plan?.remove();
      plan = undefined;
    }
  }
  wide.addEventListener('change', layout);
  layout();
  return {
    tick(at: number) { now = at; plan?.tick(at); },
    remove() {
      wide.removeEventListener('change', layout);
      plan?.remove();
    },
  };
}
