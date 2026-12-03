import type { RuntimeCaching } from 'workbox-build';

import { createAppShellHandler, createAppShellMatcher, NAVIGATION_FALLBACK_DENYLIST } from './sw-navigation';

export const runtimeCaching: RuntimeCaching[] = [
          {
            // Published hazard files change without a new app build. NetworkOnly
            // so a 404 is never stored and a later 200 is not hidden by that 404.
            urlPattern: /\/hazards\/.*\.json(\?.*)?$/,
            handler: 'NetworkOnly',
          },
          {
            // App navigations. Registered after precache, which no longer
            // contains index.html, so this route is the one that answers
            // `/`, `/?u=`, and `/anil`. Denylisted paths are not matched and
            // reach the network as themselves (Access 302, /api/app).
            urlPattern: createAppShellMatcher(NAVIGATION_FALLBACK_DENYLIST),
            handler: createAppShellHandler(),
          },
          {
            // manifest.json: NetworkFirst. Falls back to cache when offline OR
            // when the network is so slow it'd hang the boot path. The
            // frontend's snapshot-first boot already handles the common LOS
            // case; this is the SW-level second line of defense.
            //
            // Timeout raised 2s -> 8s (operator report 2026-08-24: "have to hit
            // refresh twice to get non-stale data"). ISS downlink RTT runs
            // hundreds of ms to multiple seconds and degrades further near
            // handover, so a 2s budget expired routinely and NetworkFirst
            // served the cached manifest — indistinguishable from "the app is
            // stale". The second refresh then hit a warm connection and
            // succeeded, which is exactly the two-refresh pattern reported.
            // 8s still bounds the boot path well under the snapshot-first
            // fallback, and going to cache remains correct on a true LOS.
            urlPattern: /\/manifest\.json(\?.*)?$/,
            handler: 'NetworkFirst',
            options: {
              cacheName: 'opd-manifest',
              networkTimeoutSeconds: 8,
              expiration: {
                maxEntries: 1,
                maxAgeSeconds: 60 * 60 * 24 * 7, // 7 days; manifest changes hourly so this is just an upper bound
              },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
          {
            // V4-P2 forecast cloud frames: CacheFirst, immutable — the path
            // carries the GFS run key (/clouds-fcst/<run>/<frame>/z/x/y.png)
            // so a new run never collides with a cached one. Online-only by
            // default (locked A5): nothing precaches these; the cache just
            // keeps already-viewed frames cheap while scrubbing. LRU-capped
            // at ~3 frames' worth of tiles; runs rotate twice a day so the
            // TTL is an upper bound, not the eviction driver.
            urlPattern: /\/clouds-fcst\/\d{8}T\d{6}Z\/.*\.png(\?.*)?$/,
            handler: 'CacheFirst',
            options: {
              cacheName: 'opd-tiles-fcst',
              expiration: {
                maxEntries: 256,
                maxAgeSeconds: 60 * 60 * 24, // 24h — two render cycles
              },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
          {
            // Versioned artifacts: CacheFirst, immutable. The path includes
            // the version slug (/v/YYYYMMDDTHHMMSSZ/...) so different
            // versions get different cache keys and never overwrite.
            urlPattern: /\/v\/\d{8}T\d{6}Z\/[^/]+\.json(\?.*)?$/,
            handler: 'CacheFirst',
            options: {
              cacheName: 'opd-versioned-artifacts',
              expiration: {
                // Cap at 60 entries (~10 versions × 6 artifacts) so the cache
                // doesn't grow unbounded as the daemon publishes new versions
                // hourly across the 8-month mission.
                maxEntries: 60,
                maxAgeSeconds: 60 * 60 * 24 * 30,
              },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
          {
            // World-view basemap tiles (z0-3): a SEPARATE long-lived cache from
            // opd-tiles-carto below. The map opens at z2 (world view), but the
            // per-target precache only covers z6/8/10 — so the default view was
            // a cache miss → black map offline (observed 2026-06-06). These ~85
            // tiles (z0:1+z1:4+z2:16+z3:64) are static (the dark basemap never
            // changes), so 30d TTL and a dedicated cache that natural-pan LRU
            // eviction can never touch. MUST be registered BEFORE the general
            // carto rule below — Workbox matches routes in registration order,
            // and z0-3 URLs also match the general /cartocdn\.com\// pattern.
            urlPattern: /^https:\/\/[a-d]\.basemaps\.cartocdn\.com\/dark_all\/[0-3]\//,
            handler: 'CacheFirst',
            options: {
              cacheName: 'opd-tiles-carto-base',
              expiration: {
                maxEntries: 90,
                maxAgeSeconds: 60 * 60 * 24 * 30, // 30 days — static basemap
              },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
          {
            // Carto basemap tiles: CacheFirst LRU bounded.
            // statuses [0, 200] — both opaque (status 0) and real-CORS
            // (status 200) responses cache. MapLibre's tile <img> fetches
            // are no-cors → opaque status 0; the V4-P2 precache uses
            // fetch() with default CORS → real status 200. Both code
            // paths need to populate this cache.
            //
            // Earlier v1.2.2.0 narrowed to [200] only to avoid caching
            // opaque 429/5xx as "valid" tiles. In production that
            // regressed both paths: precache fires before the SW takes
            // control on first load (so opd-tiles-* never seeds), and
            // MapLibre's natural pan path is the only fallback — and
            // its opaque responses were being rejected, leaving the map
            // blank on subsequent loads. The cached-error risk is
            // theoretical at our request volume; the broken-tile
            // operational failure was observed. Revert to [0, 200].
            urlPattern: /^https:\/\/[a-d]\.basemaps\.cartocdn\.com\//,
            handler: 'CacheFirst',
            options: {
              cacheName: 'opd-tiles-carto',
              expiration: {
                maxEntries: 100,
                maxAgeSeconds: 60 * 60 * 24 * 7, // 7 days
              },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
          {
            // IR frame probes must not be answered by the 7-day GIBS CacheFirst
            // rule below. A cached 200 would refresh the hold with no network
            // check. Painted tiles omit opdProbe=1 and stay cacheable.
            urlPattern: /^https:\/\/gibs\.earthdata\.nasa\.gov\/.*[?&]opdProbe=1(?:&|$)/,
            handler: 'NetworkOnly',
          },
          {
            // RealEarth frame probes must not be cached. Painted tiles omit
            // opdProbe=1 and name the resolved frame in the product id.
            urlPattern: /^https:\/\/realearth\.ssec\.wisc\.edu\/api\/latest\?.*[?&]opdProbe=1(?:&|$)/,
            handler: 'NetworkOnly',
          },
          {
            // Pinned RealEarth frames. The product id carries the exact time
            // (ID_YYYYMMDD_hhmmss). Successful responses stay for a day.
            // Probes are /api/latest and never match this pattern.
            urlPattern: /^https:\/\/realearth\.ssec\.wisc\.edu\/api\/image\?products=[^&]+_\d{8}_\d{6}(?:&|$)/,
            handler: 'CacheFirst',
            options: {
              cacheName: 'opd-tiles-realearth-ir',
              expiration: {
                maxEntries: 256,
                maxAgeSeconds: 60 * 60 * 24,
              },
              cacheableResponse: { statuses: [200] },
            },
          },
          {
            // Static ISS marbles, matched before the shared GIBS caches so a
            // Blue Marble pyramid cannot evict queue clouds or daily true color.
            // 256 entries covers z0-3 of both products (170) with room to spare.
            urlPattern: /^https:\/\/gibs\.earthdata\.nasa\.gov\/wmts\/epsg3857\/best\/(?:BlueMarble_NextGeneration\/default\/GoogleMapsCompatible_Level8|VIIRS_Black_Marble\/default\/2016-01-01\/GoogleMapsCompatible_Level8)\//,
            handler: 'CacheFirst',
            options: {
              cacheName: 'opd-tiles-iss-static',
              expiration: {
                maxEntries: 256,
                maxAgeSeconds: 60 * 60 * 24 * 30,
              },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
          {
            // World-view GIBS tiles (z0-3) for BOTH the cloud overlay and VIIRS
            // night-lights: a dedicated cache so the world view of those layers
            // survives offline regardless of natural-pan LRU. Without it, a
            // layer toggled on offline over an unvisited area shows nothing
            // (a hidden layer never fetched its tiles). The `Level\d/[0-3]/`
            // match pins it to z0-3 only (z10 etc. fall through to the general
            // gibs rule below). MUST precede that rule (Workbox first-match).
            urlPattern: /^https:\/\/gibs\.earthdata\.nasa\.gov\/.*GoogleMapsCompatible_Level\d\/[0-3]\//,
            handler: 'CacheFirst',
            options: {
              cacheName: 'opd-tiles-gibs-base',
              expiration: {
                maxEntries: 200, // ~85 clouds + ~85 VIIRS at z0-3
                maxAgeSeconds: 60 * 60 * 24 * 7, // 7 days
              },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
          {
            // GIBS true-color tiles: CacheFirst with shorter TTL (imagery
            // is daily; the imagery-date badge surfaces staleness in the UI).
            // statuses [0, 200] — see carto rationale above.
            urlPattern: /^https:\/\/gibs\.earthdata\.nasa\.gov\//,
            handler: 'CacheFirst',
            options: {
              cacheName: 'opd-tiles-gibs',
              expiration: {
                maxEntries: 200,
                // 7 days (was 24h). A day-stale cloud layer beats a BLANK one
                // offline; the imagery-date badge already surfaces staleness.
                maxAgeSeconds: 60 * 60 * 24 * 7,
              },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
          {
            // World-view Esri Dark Gray (z0-3): the clouds-ON basemap. Its own
            // cache so these 85 tiles do not evict World Imagery from
            // opd-tiles-esri-base. MUST precede that /tile/[0-3]/ route.
            urlPattern: /^https:\/\/server\.arcgisonline\.com\/ArcGIS\/rest\/services\/Canvas\/World_Dark_Gray_Base\/MapServer\/tile\/[0-3]\//,
            handler: 'CacheFirst',
            options: {
              cacheName: 'opd-tiles-dark-base',
              expiration: {
                maxEntries: 90,
                maxAgeSeconds: 60 * 60 * 24 * 30,
              },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
          {
            // World-view Esri imagery (z0-3): dedicated cache so the clouds-OFF
            // basemap renders offline at world view. /tile/[0-3]/ pins it to z0-3;
            // deeper zooms fall through to the general esri rule. MUST precede it.
            urlPattern: /^https:\/\/server\.arcgisonline\.com\/.*\/MapServer\/tile\/[0-3]\//,
            handler: 'CacheFirst',
            options: {
              cacheName: 'opd-tiles-esri-base',
              expiration: {
                maxEntries: 90, // z0-3 = 85 tiles
                maxAgeSeconds: 60 * 60 * 24 * 30, // 30 days — imagery is static
              },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
          {
            // Esri World Imagery tiles (v1.5.1.0 — clouds-off basemap for
            // Chris's "feature picking" workflow). CacheFirst LRU bounded
            // same as Carto. Tile size ~100KB vs Carto's ~30KB so total
            // cache footprint stays well under quota.
            urlPattern: /^https:\/\/server\.arcgisonline\.com\//,
            handler: 'CacheFirst',
            options: {
              cacheName: 'opd-tiles-esri',
              expiration: {
                maxEntries: 100,
                maxAgeSeconds: 60 * 60 * 24 * 7, // 7 days
              },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
          {
            // POST /api/log: NetworkOnly. The existing offline-queue logic in
            // calib.ts handles the "queue locally if network fails" path;
            // we don't want the SW to interfere with that.
            urlPattern: /\/api\/log(\?.*)?$/,
            handler: 'NetworkOnly',
            method: 'POST',
          },
        ]
