# Offline software notices

The signed-out planner embeds plain text in Settings → Software licenses.
The build reads the installed MapLibre GL JS, satellite.js and Vite core
licenses, the source font notices and the existing Capacitor template
license. It also uses these files.

| File | Source |
| --- | --- |
| [capacitor-spm.txt](capacitor-spm.txt) | [Capacitor Swift Package 8.6.2](https://github.com/ionic-team/capacitor-swift-pm/blob/b945758eaf3f034cea377e3138a60611cb40a88b/LICENSE.md) |
| [cordova.txt](cordova.txt) | [Apache Cordova iOS notice](https://github.com/apache/cordova-ios/blob/4.5.4/NOTICE) and Apache License 2.0 for the compatibility code |
| [maplibre-6.11.2.txt](maplibre-6.11.2.txt) | The 16 dependencies embedded in the [MapLibre GL JS 6.11.2 distribution](https://github.com/maplibre/maplibre-gl-js/tree/v6.11.2) |

For a MapLibre update, inspect the `node_modules` entries in the source maps
for the main, shared and worker modules. Match those sources to the vendor's
versions and collect the corresponding notices. The app's own dependency
resolution can differ from the shipped JavaScript. For example, 6.11.2
bundles Earcut 3.2.3. Use the installed MapLibre version in the filename
and update the Settings test after that comparison.

When the native SDK changes, compare the pinned Swift package and Cordova
source notices again. Run `bun run test:ios-build` in the frontend directory
to check the built text and controls in Chromium and WebKit.
