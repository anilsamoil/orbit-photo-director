function realEarthTile(url: string): { z: string | null; x: string | null; y: string | null; product: string | null } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.hostname !== 'realearth.ssec.wisc.edu' || !parsed.pathname.startsWith('/api/image')) return null;
  return {
    z: parsed.searchParams.get('z'),
    x: parsed.searchParams.get('x'),
    y: parsed.searchParams.get('y'),
    product: parsed.searchParams.get('products'),
  };
}

function gibsTile(url: string): { z: string; y: string; x: string } | null {
  const match = /\/(\d+)\/(\d+)\/(\d+)\.png/.exec(url);
  if (!match?.[1] || !match[2] || !match[3]) return null;
  return { z: match[1], y: match[2], x: match[3] };
}

export function geoIrFixtureFails(url: string, iodcProduct: string, westFrame: string): boolean {
  const met8 = realEarthTile(url);
  const east = gibsTile(url);
  const goesEast = url.includes('gibs.earthdata.nasa.gov')
    && url.includes('GOES-East_ABI')
    && url.includes(westFrame)
    && !url.includes('opdProbe=1');
  const seamEast = goesEast && east?.z === '4' && east.y === '8' && (east.x === '3' || east.x === '4');
  const seamIodc = met8?.product === iodcProduct && met8.z === '4' && met8.y === '8' && (met8.x === '9' || met8.x === '10');
  return seamEast || seamIodc;
}
