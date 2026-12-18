/** Bound only by the signed-out iOS build. */
declare module 'virtual:opd-basemap' {
  export const installOfflineTiles: typeof import('./offline').installOfflineTiles;
  export const createOfflineIss: typeof import('./offline-iss').createOfflineIss;
  export type OfflineMap = import('./offline').OfflineMap;
  export const createOfflineMap: typeof import('./offline').createOfflineMap;
}
