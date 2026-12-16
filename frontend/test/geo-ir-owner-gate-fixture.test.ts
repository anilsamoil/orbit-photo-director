import { describe, expect, it } from 'vitest';

import { geoIrFixtureFails } from './geo-ir-owner-gate-fixture';

const iodc = 'Met8-SEVIRI-FD-BAND09-enh_20261210_190000';
const frame = '2026-12-10T18:40:00Z';

function realEarth(x: string, y: string, z: string): string {
  return `https://realearth.ssec.wisc.edu/api/image?products=${iodc}&x=${x}&y=${y}&z=${z}`;
}

function goesEast(z: string, y: string, x: string): string {
  return `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/GOES-East_ABI_Band13_Clean_Infrared/default/${frame}/GoogleMapsCompatible_Level6/${z}/${y}/${x}.png`;
}

describe('GEO IR fixture failures', () => {
  it('404s the IODC seam child and the owned child', () => {
    expect(geoIrFixtureFails(realEarth('9', '8', '4'), iodc, frame)).toBe(true);
    expect(geoIrFixtureFails(realEarth('10', '8', '4'), iodc, frame)).toBe(true);
    expect(geoIrFixtureFails(realEarth('10', '7', '4'), iodc, frame)).toBe(false);
  });

  it('404s the GOES-East seam child and the owned child', () => {
    expect(geoIrFixtureFails(goesEast('4', '8', '3'), iodc, frame)).toBe(true);
    expect(geoIrFixtureFails(goesEast('4', '8', '4'), iodc, frame)).toBe(true);
    expect(geoIrFixtureFails(goesEast('4', '7', '4'), iodc, frame)).toBe(false);
  });
});
