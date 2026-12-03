import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { defineConfig } from 'vite';
import { createAppShellHandler, createAppShellMatcher, NAVIGATION_FALLBACK_DENYLIST } from './src/sw-navigation';
import { VitePWA } from 'vite-plugin-pwa';

// Read the repo-root VERSION file at build time so the app version stamped
// into JSON export envelopes (and any other operator-visible build marker)
// tracks the slot/ship pipeline automatically. Previously hardcoded into
// `profile-crud.ts` as `APP_VERSION = '1.6.12.0'` — stale on every ship.
const APP_VERSION = readFileSync(resolve(__dirname, '../VERSION'), 'utf-8').trim();

const noWebStorage = '--no-experimental-webstorage';
const testExecArgv = process.allowedNodeEnvironmentFlags?.has(noWebStorage) ? [noWebStorage] : [];

export default defineConfig({
  cacheDir: '.vite-cache',
  define: {
    // Substituted as a string literal everywhere `__APP_VERSION__` appears
    // in src/. Vitest does NOT run vite's define pass; modules that read
    // this must provide a runtime fallback for the test environment.
    __APP_VERSION__: JSON.stringify(APP_VERSION),
  },
  plugins: [
    {
      name: 'opd-map-stylesheet-identity',
      apply: 'build',
      transformIndexHtml: {
        order: 'post',
        handler(_html, context) {
          const stylesheets = Object.values(context.bundle ?? {}).filter((asset) =>
            asset.type === 'asset' && /(?:^|\/)maplibre-vendor-[^/]+\.css$/.test(asset.fileName));
          if (stylesheets.length !== 1) throw new Error('Expected one native MapLibre stylesheet');
          return [{
            tag: 'meta',
            attrs: { name: 'opd-map-stylesheet', content: `/${stylesheets[0]!.fileName}` },
            injectTo: 'head',
          }];
        },
      },
    },
    VitePWA({
      // registerType: 'prompt' so vite-plugin-pwa does not inject its own
      // clientsClaim via 'autoUpdate'. This file's workbox block is the
      // one place that flag is set. There is no update prompt and nothing
      // imports virtual:pwa-register. skipWaiting: true activates the new
      // worker on install. clientsClaim: true makes that worker take
      // control of open tabs. public/sw-shell.js then navigates those tabs
      // onto the current index.html.
      registerType: 'prompt',
      injectRegister: 'auto',

      // Use generateSW (Workbox builds the SW from the routing config below).
      // injectManifest would be needed if we wanted custom non-Workbox SW logic,
      // which we don't — the V2 plan's routing rules are pure Workbox patterns.
      strategies: 'generateSW',

      // PWA manifest. SVG-only icons for V3.0 — most modern browsers accept
      // SVG. iOS Safari falls back to apple-touch-icon (the existing inline
      // SVG favicon in index.html). Real PNG icons are TODO V2-P3 polish.
      manifest: {
        name: 'SNAP (SNAP\'s Not an Astro Photographer)',
        short_name: 'SNAP',
        description: 'Earth-photography planner for the ISS shot queue.',
        theme_color: '#0b0d12',
        background_color: '#0b0d12',
        display: 'standalone',
        start_url: '/',
        icons: [
          {
            // Inline SVG matching the existing index.html favicon (satellite emoji).
            // Browsers that don't support SVG icons fall back to apple-touch-icon.
            src: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Crect width='100' height='100' fill='%230b0d12'/%3E%3Ctext y='.9em' font-size='90'%3E%F0%9F%9B%B0%EF%B8%8F%3C/text%3E%3C/svg%3E",
            sizes: 'any',
            type: 'image/svg+xml',
            purpose: 'any',
          },
        ],
      },

      workbox: {
        // Precache hashed assets only. index.html is not in this list: a
        // precached shell is cache-first, and Safari will keep serving that
        // copy after a deploy until website data is cleared. Navigations use
        // the Network-backed app-shell route below. public/sw-shell.js seeds
        // the offline copy and reloads open tabs when the new worker activates.
        // v1.4.3.0: geojson stays precached so the coastline overlay
        // (ne_110m_coastline.geojson, ~80KB) survives loss of signal.
        globPatterns: ['**/*.{js,css,svg,ico,woff2,geojson}', '**/label-catalog*.json'],
        importScripts: ['sw-shell.js'],

        // skipWaiting: new SW activates as soon as installed (doesn't sit in
        // 'waiting' state).
        //
        // clientsClaim flipped false -> true 2026-08-24 (operator decision).
        // The V2 plan chose false to avoid a "new SW + old JS" multi-tab race,
        // but the cost landed on the operator: with false, the already-open tab
        // stays on its OLD service worker until a natural navigation, so
        // refresh #1 re-serves the precached shell (stale data, old default
        // tab) and only refresh #2 picks up the new build. That is the
        // "have to hit refresh twice" report.
        //
        // Accepted tradeoff: the race needs two tabs open on different builds
        // at once, which is not how a single ISS iPad is used, and the cost of
        // the guard was paid on every single refresh.
        skipWaiting: true,
        clientsClaim: true,

        // Don't precache the source-map files — they're huge and only useful
        // when the dev tools are open.
        globIgnores: ['**/*.map', 'sw-shell.js', 'registerSW.js', '**/hazards/**'],

        // Runtime cache routing per the locked V2 plan.
        runtimeCaching: [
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
        ],

        // Don't cache cross-origin opaque responses by default — opaque
        // responses inflate cache size and can mask 404s as cached "successes".
        // The runtimeCaching rules above scope the tile sources we DO want.
        // vite-plugin-pwa defaults navigateFallback to index.html, which serves
        // the precached shell cache-first. Null clears that default. The
        // app-shell route answers navigations and still uses the denylist.
        navigateFallback: null,
      },

      // Don't include extra static assets in the precache from outside the
      // build dir. (vite-plugin-pwa injects the manifest link and the
      // registerSW script tag. public/registerSW.js is the script; it
      // registers with updateViaCache: 'none' and checks again when the
      // page becomes visible.)
      includeAssets: [],
    }),
  ],
  build: {
    target: 'es2022',
    sourcemap: true,
    minify: 'esbuild',
    // Bump warning threshold above MapLibre's natural ~800KB. We KNOW about
    // it, it's lazy-loaded on Map-tab click, and "your code is too big" is
    // the wrong signal for a vendor library.
    chunkSizeWarningLimit: 900,
    rollupOptions: {
      output: {
        // Pin MapLibre into its own vendor chunk. App-only updates (most
        // commits) leave the MapLibre cache intact on the ISS-side device,
        // so the second visit re-downloads only the small app chunk
        // (~5 KB gzipped) instead of the full 220 KB.
        manualChunks: (id) => {
          if (id.includes('node_modules/maplibre-gl/')) return 'maplibre-vendor';
          return undefined;
        },
      },
    },
  },
  test: {
    environment: 'happy-dom',
    globalSetup: 'test/webkit-gate.ts',
    poolOptions: {
      forks: { execArgv: testExecArgv },
      threads: { execArgv: testExecArgv },
    },
    setupFiles: ['test/setup.ts'],
    include: ['test/**/*.test.ts', 'src/map/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: ['src/**/*.ts'],
      exclude: ['src/main.ts', 'src/map/index.ts', 'src/**/*.test.ts'],
      thresholds: { lines: 80, functions: 80, branches: 75, statements: 80 },
    },
  },
});
