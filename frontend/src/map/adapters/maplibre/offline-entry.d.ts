/** Bound only by the signed-out iOS build. */
declare module 'virtual:opd-basemap' {
  export type OfflineMap = import('./offline').OfflineMap;
  export const createOfflineMap: typeof import('./offline').createOfflineMap;
}
