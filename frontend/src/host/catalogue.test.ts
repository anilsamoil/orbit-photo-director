import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  baselineMembers,
  catalogueTileTemplate,
  fillCatalogueTile,
  gibsAcknowledgement,
  iosMayRequest,
  iosMapRequest,
  iosTileRequest,
  admittedTileUrl,
  loadIosTile,
  layerById,
  layerForUrl,
  tileMayPersist,
  mayBundle,
  mayPersist,
  mayPrefetch,
  productEnabled,
  retainPrecacheUrl,
  sessionOnly,
  surfaceCredit,
} from './catalogue';
import { tileTemplate } from './tiles';

const sources = readFileSync(resolve(__dirname, '../../../app/tiles/SOURCES.md'), 'utf8');

describe('tile catalogue flags', () => {
  it('keeps Esri live only and credits Vantor', () => {
    for (const id of ['esri-dark-gray', 'esri-world-imagery', 'esri-reference-labels']) {
      const layer = layerById(id)!;
      expect(mayBundle(layer)).toBe(false);
      expect(mayPrefetch(layer)).toBe(false);
      expect(mayPersist(layer)).toBe(false);
    }
    const credit = layerById('esri-world-imagery')!.attribution;
    expect(credit).toContain('Esri, Vantor, Earthstar Geographics, and the GIS User Community');
    expect(credit).not.toContain('Maxar');
    expect(credit).not.toContain('GeoEye');
    expect(retainPrecacheUrl(layerById('esri-world-imagery')!.url!, 'ios')).toBe(false);
  });

  it('turns Himawari, RealEarth, and HLS off on iOS and blocks the banned hosts', () => {
    expect(layerById('gibs-himawari-ir')!.enabled_on_ios).toBe(false);
    expect(layerById('realearth-meteosat-ir')!.enabled_on_ios).toBe(false);
    expect(layerById('nasa-hls-detail-candidate')!.enabled_on_ios).toBe(false);
    expect(mayBundle(layerById('nasa-hls-detail-candidate')!)).toBe(false);
    expect(productEnabled('Himawari_AHI_Band13_Clean_Infrared', 'ios')).toBe(false);
    expect(productEnabled('Met11-SEVIRI-FD-BAND09-enh', 'ios')).toBe(false);
    expect(productEnabled('GOES-East_ABI_Band13_Clean_Infrared', 'ios')).toBe(true);
    for (const phrase of ['no CelesTrak request', 'Omitted on iOS', 'ARISS', 'Where The ISS At']) {
      expect(sources).toContain(phrase);
    }
    for (const url of [
      'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/Himawari_AHI_Band13_Clean_Infrared/default/t/0/0/0.png',
      'https://realearth.ssec.wisc.edu/api/image?products=Met11-SEVIRI-FD-BAND09-enh&x=1&y=2&z=3',
      'https://himawari8-dl.nict.go.jp/himawari8/img/D531106',
      'https://view.eumetsat.int/geoserver/wms?layers=msg_fes:ir108',
      'https://nominatim.openstreetmap.org/search?q=Paris',
      'https://celestrak.org/NORAD/elements/gp.php',
      'https://live.ariss.org/iss.txt',
      'https://api.wheretheiss.at/v1/satellites/25544/tles',
    ]) {
      expect(iosMayRequest(url, 'ios')).toBe(false);
    }
  });

  it('bundles the three baseline assets and keeps GOES in the session', () => {
    expect(baselineMembers().map((layer) => layer.id)).toEqual([
      'blue-marble-baseline',
      'black-marble-2016-baseline',
      'natural-earth-lines-labels',
    ]);
    expect(layerById('blue-marble-baseline')!.attribution).toContain('Blue Marble Next Generation courtesy of NASA');
    expect(layerById('black-marble-2016-baseline')!.attribution).toContain('VIIRS Black Marble');
    expect(layerById('natural-earth-lines-labels')!.attribution).toContain('Natural Earth');
    for (const id of ['gibs-goes-east-ir', 'gibs-goes-west-ir']) {
      const layer = layerById(id)!;
      expect(mayBundle(layer)).toBe(false);
      expect(mayPersist(layer)).toBe(false);
      expect(sessionOnly(layer)).toBe(true);
      expect(retainPrecacheUrl(layer.url!, 'ios')).toBe(false);
    }
    const marble = catalogueTileTemplate('blue-marble-baseline');
    const z8 = marble.replace('{z}', '8').replace('{y}', '1').replace('{x}', '2');
    const z3 = marble.replace('{z}', '3').replace('{y}', '1').replace('{x}', '2');
    const otherMatrix = z8.replace('GoogleMapsCompatible_Level8', 'GoogleMapsCompatible_Level9');
    expect(layerForUrl(z8)?.id).toBe('blue-marble-earth-pack');
    expect(layerForUrl(z3)?.id).toBe('blue-marble-baseline');
    expect(layerForUrl(otherMatrix)).toBeUndefined();
    expect(layerForUrl(z8.replace('/2.jpeg', '/2/extra.jpeg'))).toBeUndefined();
    expect(layerForUrl(z8.replace('/2.jpeg', '/999.jpeg'))).toBeUndefined();
    expect(tileMayPersist(layerById('esri-world-imagery')!.url!.replace('{z}', '3').replace('{y}', '1').replace('{x}', '2'), 'ios')).toBe(false);
    expect(tileMayPersist(layerById('gibs-goes-east-ir')!.url!.replace('{time}', '2026-01-01T00:00:00Z').replace('{z}', '1').replace('{y}', '0').replace('{x}', '0'), 'ios')).toBe(false);
    expect(layerById('snap-forecast-cloud')!.url).toContain('{z}');
    expect(layerById('snap-forecast-cloud')!.maxzoom).toBe(3);
    expect(layerById('firms-fires')!.url).toContain('.csv');
    expect(layerById('noaa-glm')!.url).toContain('noaa-goes19');
    expect(layerById('noaa-glm')!.notes).toContain('noaa-goes18');
    expect(layerById('nhc-hurricanes')!.url).toBe('https://www.nhc.noaa.gov/CurrentStorms.json');
    expect(layerById('awc-aviation-weather')!.url).toContain('/api/data/metar');
    expect(layerById('awc-aviation-weather')!.notes).toContain('/api/data/taf');
    expect(retainPrecacheUrl('https://example.test/not-a-catalogue-tile', 'ios')).toBe(false);
    expect(retainPrecacheUrl('https://example.test/not-a-catalogue-tile', 'browser')).toBe(true);
    expect(fillCatalogueTile('esri-world-imagery', 11, 2, 3)).toBe(
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/11/3/2',
    );
    const acknowledgement = gibsAcknowledgement();
    expect(acknowledgement).toContain("NASA's Global Imagery Browse Services (GIBS)");
    expect(surfaceCredit(['black-marble-2016-baseline'], 'ios')).toContain(acknowledgement);
    expect(surfaceCredit(['gibs-goes-east-ir'], 'ios')).toContain(acknowledgement);
    expect(surfaceCredit(['gibs-viirs-true-color'], 'ios')).toContain(acknowledgement);
    expect(surfaceCredit(['esri-reference-labels'], 'browser')).toBe('');
    expect(surfaceCredit(['nasa-sdo'], 'ios')).toContain('Courtesy of NASA/SDO');
    expect(surfaceCredit(['noaa-swpc'], 'ios')).toContain('Space Weather Prediction Center');
    expect(surfaceCredit(['open-meteo-gfs'], 'ios')).toContain('Open-Meteo.com');
    expect(surfaceCredit(['open-meteo-observed'], 'ios')).toContain('Open-Meteo.com');
    expect(surfaceCredit(['firms-fires'], 'ios')).toContain('FIRMS');
    expect(surfaceCredit(['nhc-hurricanes'], 'ios')).toContain('National Hurricane Center');
    expect(surfaceCredit(['awc-aviation-weather'], 'ios')).toContain('Aviation Weather Center');
    expect(layerById('snap-forecast-cloud')!.storage_policy).toBe('durable');
    expect(mayBundle(layerById('snap-forecast-cloud')!)).toBe(false);
  });
});

describe('resolved iOS tile products', () => {
  const at = (id: string, z: number) =>
    fillCatalogueTile(id, z, 0, 0).replace('{time}', '2026-12-01T12:00:00Z').replace('{date}', '2026-12-01');

  const stamped = tileTemplate('realearth-geo-ir')
    .replace('{product}', 'Met11-SEVIRI-FD-BAND09-enh').replace('{stamp}', '20240229_235959')
    .replace('{x}', '63').replace('{y}', '63').replace('{z}', '6');

  it('describes stamped Met11 only on the reviewed row and grid', () => {
    const row = layerById('realearth-meteosat-ir')!;
    expect(layerForUrl(stamped)).toBe(row);
    expect(layerForUrl(stamped.replace('x=63&y=63&z=6', 'x=0&y=0&z=0'))).toBe(row);
    expect(layerForUrl(stamped, [row, { ...row }])).toBeUndefined();
    expect(layerForUrl(stamped, [{ ...row, id: 'unrelated' }])).toBeUndefined();
    expect(layerForUrl(stamped, [{ ...row, url: row.url!.replace('Met11', 'Met8') }])).toBeUndefined();
    expect(layerForUrl(stamped.replace('z=6', 'z=7'))).toBeUndefined();
  });

  it('rejects invalid Met11 timestamps and noncanonical image coordinates', () => {
    for (const stamp of ['20260229_235959', '20240229_240000', '20240229_235960', '20240229.235959', '00000000_000000']) {
      expect(layerForUrl(stamped.replace('20240229_235959', stamp)), stamp).toBeUndefined();
    }
    for (const invalid of [
      stamped.replace('Met11', 'Met8'), stamped.replace('Met11', 'Met12'), stamped + '&_v=1',
      stamped.replace('https:', 'http:'), stamped.replace('ssec.', 'test.'),
      stamped.replace('x=63', 'x=64'), stamped.replace('y=63', 'y=64'), stamped.replace('z=6', 'z=06'),
      stamped.replace('x=63', 'x=-1'), stamped.replace('x=63&y=63', 'y=63&x=63'), stamped + '#frame',
    ]) {
      expect(layerForUrl(invalid), invalid).toBeUndefined();
    }
  });

  it('keeps both Met11 formats blocked on iOS and passes browser URLs through unchanged', async () => {
    const fetcher = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>();
    for (const url of [stamped, at('realearth-meteosat-ir', 4)]) {
      expect(iosTileRequest(url, 'ios')).toBeNull();
      expect(iosMayRequest(url, 'ios')).toBe(false);
      expect(tileMayPersist(url, 'ios')).toBe(false);
      expect(retainPrecacheUrl(url, 'ios')).toBe(false);
      await expect(iosMapRequest(url, 'Tile', 'ios')).rejects.toThrow('tile not admitted');
      expect(await loadIosTile(url, 'ios', fetcher)).toBeNull();
      expect(iosTileRequest(url, 'browser')).toEqual({ url });
      expect(await iosMapRequest(url, 'Tile', 'browser')).toEqual({ url });
      expect(iosMayRequest(url, 'browser')).toBe(true);
      expect(tileMayPersist(url, 'browser')).toBe(true);
      expect(retainPrecacheUrl(url, 'browser')).toBe(true);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('does not inherit legacy rights for stamped Met11 after a flag change', () => {
    const row = layerById('realearth-meteosat-ir')!;
    const original = { ...row };
    try {
      row.enabled_on_ios = true;
      row.storage_policy = 'durable';
      expect(iosTileRequest(at(row.id, 4), 'ios')).toBeTruthy();
      expect(layerForUrl(stamped)).toBeUndefined();
      expect(iosTileRequest(stamped, 'ios')).toBeNull();
      expect(tileMayPersist(stamped, 'ios')).toBe(false);
      expect(retainPrecacheUrl(stamped, 'ios')).toBe(false);
      expect(iosMayRequest(stamped, 'ios')).toBe(false);
    } finally {
      Object.assign(row, original);
    }
  });

  it('chooses the complete infrared product from the grouped browser layer', () => {
    expect(productEnabled('GOES-West_ABI_Band13_Clean_Infrared', 'ios')).toBe(true);
    for (const id of ['GOES-East', 'World_Imagery', 'default', 'GOES-East_ABI_Band13_Clean_Infrared_bad']) {
      expect(productEnabled(id, 'ios')).toBe(false);
      expect(productEnabled(id, 'browser')).toBe(true);
    }
  });

  it('denies disabled session products before protocol selection or fetch', async () => {
    const fetcher = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>();
    for (const id of ['gibs-himawari-ir', 'realearth-meteosat-ir']) {
      const url = at(id, 4);
      expect(layerForUrl(url)?.id).toBe(id);
      await expect(iosMapRequest(url, 'Tile', 'ios')).rejects.toThrow('tile not admitted');
      expect(await iosMapRequest(url, 'Tile', 'browser')).toEqual({ url });
      expect(await loadIosTile(url, 'ios', fetcher)).toBeNull();
      expect(tileMayPersist(url, 'ios')).toBe(false);
    }
    expect(fetcher).not.toHaveBeenCalled();
    const west = at('gibs-goes-west-ir', 6);
    expect(await iosMapRequest(west, 'Tile', 'ios')).toEqual({ url: `opdtile://${encodeURIComponent(west)}` });
    expect(iosTileRequest(west, 'ios')?.cache).toBe('no-store');
  });

  it('requires a concrete raster for request, persistence and precache', () => {
    const template = catalogueTileTemplate('gibs-viirs-true-color');
    const tile = at('gibs-viirs-true-color', 9);
    const urls = [
      template,
      tile.replace('2026-12-01', '{date}'),
      tile.replace('2026-12-01', '..'),
      tile.replace('2026-12-01', 'a%2Fb'),
      tile.replace('2026-12-01', 'a\\b'),
      tile.replace('/9/0/0', '/10/0/0'),
      tile.replace('/9/0/0', '/9/512/0'),
      catalogueTileTemplate('natural-earth-lines-labels'),
    ];
    for (const url of urls) {
      expect(tileMayPersist(url, 'ios')).toBe(false);
      expect(retainPrecacheUrl(url, 'ios')).toBe(false);
      expect(iosTileRequest(url, 'ios')).toBeNull();
      expect(() => admittedTileUrl(url, 'ios')).toThrow('tile not admitted');
      expect(iosTileRequest(url, 'browser')).toEqual({ url });
    }
    expect(iosTileRequest(tile, 'ios')).toEqual({ url: tile });
    expect(tileMayPersist(tile, 'ios')).toBe(true);
    expect(retainPrecacheUrl(tile, 'ios')).toBe(true);
  });

  it('denies conflicting catalogue matches for the same URL and zoom', () => {
    const east = layerById('gibs-goes-east-ir')!;
    const blocked = { ...east, id: 'blocked', enabled_on_ios: false };
    const url = at(east.id, 6);
    expect(layerForUrl(url, [east, blocked])).toBeUndefined();
    expect(layerForUrl(url, [blocked, east])).toBeUndefined();
  });

  it('separates shared Marble products by zoom at the persistence boundary', () => {
    for (const name of ['blue-marble', 'black-marble-2016']) {
      const baseline = at(name + '-baseline', 5);
      const pack = at(name + '-baseline', 6);
      expect(layerForUrl(baseline)?.id).toBe(name + '-baseline');
      expect(layerForUrl(pack)?.id).toBe(name + '-earth-pack');
      expect(tileMayPersist(baseline, 'ios')).toBe(false);
      expect(tileMayPersist(pack, 'ios')).toBe(true);
      expect(iosTileRequest(at(name + '-baseline', 9), 'ios')).toBeNull();
    }
  });
});
