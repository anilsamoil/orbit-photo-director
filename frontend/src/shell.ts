export function selectShellTab(view: HTMLElement, allTabs: HTMLElement[], className: string, activeTab: HTMLElement): void {
  view.className = className;
  allTabs.forEach((t) => t.classList.toggle('active', t === activeTab));
  const scroller = activeTab.parentElement;
  if (scroller instanceof HTMLElement && scroller.classList.contains('tabs')) {
    const edge = activeTab.offsetLeft + activeTab.offsetWidth - scroller.clientWidth;
    if (activeTab.offsetLeft < scroller.scrollLeft) scroller.scrollLeft = activeTab.offsetLeft;
    else if (edge > scroller.scrollLeft) scroller.scrollLeft = edge;
  }
}

export function issReadout(pos: { lat: number; lon: number }): string {
  const ns = pos.lat >= 0 ? 'N' : 'S';
  const ew = pos.lon >= 0 ? 'E' : 'W';
  const region = roughRegion(pos.lat, pos.lon);
  return `<span class="iss-label">ISS</span>` +
    `${Math.abs(pos.lat).toFixed(1)}°${ns}, ${Math.abs(pos.lon).toFixed(1)}°${ew}` +
    `<span class="iss-region">over ${region}</span>`;
}

/** Approximate region for the top bar. Coastlines can cross the boundary boxes. */
function roughRegion(lat: number, lon: number): string {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return 'unknown region';
  if (lat > 66) return 'Arctic';
  if (lat < -60) return 'Antarctica';
  if (lat > 12 && lat < 72 && lon > -170 && lon < -50) return 'North America';
  if (lat > -55 && lat < 12 && lon > -82 && lon < -34) return 'South America';
  if (lat > 35 && lat < 72 && lon > -10 && lon < 60) return 'Europe';
  if (lat > -35 && lat < 37 && lon > -18 && lon < 52) return 'Africa';
  if (lat > -10 && lat < 60 && lon > 25 && lon < 145) return 'Asia';
  if (lat > -45 && lat < -10 && lon > 110 && lon < 155) return 'Australia';
  if (lon > -30 && lon < 25) return 'Atlantic Ocean';
  if (lon >= 25 && lon < 110) return 'Indian Ocean';
  return 'Pacific Ocean';
}
