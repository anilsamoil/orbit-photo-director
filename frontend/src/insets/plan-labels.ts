export type PlanPlace = {
  name: string;
  lon: number;
  lat: number;
  minZoom: number;
};

/** Vector country names stop here. The reference raster draws place names from this zoom, and those tiles cannot join symbol collision. */
export const PLAN_RASTER_NAME_ZOOM = 3;

/** At view zoom 1.5 the reference raster switches from world tiles to tile zoom 3. */
export const PLAN_WORLD_LABEL_ZOOM = 1.5;

export const PLAN_WORLD_PLACES = [
  { name: 'NORTH AMERICA', lon: -99, lat: 49, priority: 0 },
  { name: 'SOUTH AMERICA', lon: -56, lat: -12, priority: 0 },
  { name: 'EUROPE', lon: 24, lat: 50, priority: 0 },
  { name: 'AFRICA', lon: 22, lat: 11, priority: 0 },
  { name: 'ASIA', lon: 96, lat: 45, priority: 0 },
  { name: 'ANTARCTICA', lon: 32, lat: -76, priority: 0 },
  { name: 'PACIFIC OCEAN', lon: -138, lat: 11, priority: 1 },
  { name: 'ATLANTIC OCEAN', lon: -45, lat: 28, priority: 1 },
  { name: 'INDIAN OCEAN', lon: 82, lat: -24, priority: 1 },
  { name: 'ARCTIC OCEAN', lon: 0, lat: 77, priority: 1 },
];

const COUNTRIES: readonly PlanPlace[] = [
  { name: 'Canada', lon: -100, lat: 50, minZoom: 0 },
  { name: 'Mexico', lon: -102, lat: 23, minZoom: 0 },
  { name: 'Brazil', lon: -55, lat: -10, minZoom: 0 },
  { name: 'Argentina', lon: -64, lat: -34, minZoom: 0 },
  { name: 'France', lon: 2, lat: 46, minZoom: 0 },
  { name: 'Egypt', lon: 30, lat: 26, minZoom: 0 },
  { name: 'Nigeria', lon: 8, lat: 10, minZoom: 0 },
  { name: 'Kenya', lon: 38, lat: 1, minZoom: 0 },
  { name: 'China', lon: 104, lat: 35, minZoom: 0 },
  { name: 'India', lon: 79, lat: 22, minZoom: 0 },
  { name: 'Japan', lon: 138, lat: 36, minZoom: 0 },
  { name: 'Australia', lon: 134, lat: -25, minZoom: 0 },
];

/** One label system for this zoom. Raster place names own the zoom once they appear. */
export function planNameSystem(zoom: number): 'vector' | 'raster' {
  return zoom < PLAN_RASTER_NAME_ZOOM ? 'vector' : 'raster';
}

/** Names for one plan-map zoom. The raster range has no vector names. */
export function planPlaces(zoom: number): readonly PlanPlace[] {
  if (planNameSystem(zoom) !== 'vector') return [];
  return COUNTRIES;
}

export function planTier(minZoom: number): readonly PlanPlace[] {
  return COUNTRIES.filter((place) => place.minZoom === minZoom);
}
