import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { defineConfig, type ConfigEnv } from 'vite';
import { runtimeCaching } from './src/sw-runtime-caching';
import { VitePWA } from 'vite-plugin-pwa';

// Read the repo-root VERSION file at build time so the app version stamped
// into JSON export envelopes (and any other operator-visible build marker)
// tracks the slot/ship pipeline automatically. Previously hardcoded into
// `profile-crud.ts` as `APP_VERSION = '1.6.12.0'` — stale on every ship.
const APP_VERSION = readFileSync(resolve(__dirname, '../VERSION'), 'utf-8').trim();

const noWebStorage = '--no-experimental-webstorage';
const testExecArgv = process.allowedNodeEnvironmentFlags?.has(noWebStorage) ? [noWebStorage] : [];

const webConfig = defineConfig({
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
        runtimeCaching,

        // Don't cache cross-origin opaque responses by default. Opaque
        // responses inflate cache size and can mask 404s as cached successes.
        // The runtimeCaching rules above scope the tile sources we do want.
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
          // Keep profile hydration a single lazy import on a Map retry.
          if (id.endsWith('/index.html') || id.endsWith('/src/host/file-export.ts')) return 'index';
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
    // Replace only the bootstrap call, never the adapter, facade, or their dependencies.
    alias: [{ find: /^(?:\.\/|\.\.\/src\/)host\/install-browser$/, replacement: resolve(__dirname, 'test/install-browser.ts') }],
    setupFiles: ['test/setup.ts'],
    include: ['test/**/*.test.ts', 'src/map/**/*.test.ts', 'src/host/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: ['src/**/*.ts'],
      exclude: ['src/main.ts', 'src/map/index.ts', 'src/**/*.test.ts'],
      thresholds: { lines: 80, functions: 80, branches: 75, statements: 80 },
    },
  },
});

async function config({ command, mode }: ConfigEnv) {
  if (mode !== 'ios') return webConfig;
  if (command !== 'build') throw new Error('The iOS shell requires a build');
  const { iosBuild } = await import('./scripts/ios-build');
  return iosBuild(__dirname);
}

export default Object.assign(config, { test: webConfig.test });
