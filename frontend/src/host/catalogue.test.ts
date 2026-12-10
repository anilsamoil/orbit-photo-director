import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  baselineMembers,
  catalogueTileTemplate,
  fillCatalogueTile,
  gibsAcknowledgement,
  iosMayRequest,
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
