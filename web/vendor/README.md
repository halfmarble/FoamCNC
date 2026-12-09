# vendor/

Pinned third-party libraries, committed as vendored source (no CDN, no bundler), each in its own folder with its
LICENSE and a VERSION file. Fetched with `npm pack` (never installed, no code run) and copied byte for byte.
  `geom.js` replaces `ClipperOffset.prototype.offsetPolygon` at import time to fix a bug in clipper2-js 1.2.4 (it passes
  `cnt - 1` as the previous vertex for every vertex); revisit that patch when the library is upgraded.

- `clipper2-js/` 1.2.4: the pure-JS Clipper2 port, one ES module `clipper2-js.mjs` (the package's `fesm2020` file, no
  imports). Its trailing `sourceMappingURL` comment names a `.map` file that is not vendored; it is harmless.
  The package ships no LICENSE file: `LICENSE` here is the Boost Software License 1.0 its source headers name.
- `three/` 0.187.0: `build/three.module.js` and `build/three.core.js` (the module build is split in two; it imports
  `./three.core.js`, so both are needed; `three.cjs`, `three.tsl.js` and the `webgpu` builds are not used and not
  vendored), and `examples/jsm/controls/OrbitControls.js`, which imports the bare specifier `three`.
  `examples/jsm/loaders/STLLoader.js` (imports `three` too) reads the rig meshes in `web/rig/`; it is
  `package/examples/jsm/loaders/STLLoader.js` of https://registry.npmjs.org/three/-/three-0.187.0.tgz, SHA-256
  `a07441b8cd812faf8049741fe5e95373b19547e4038694753dfec26fe230a7eb`.

Import map for `index.html`, paths relative to the page in `web/`:

    <script type="importmap">
    { "imports": { "three": "./vendor/three/build/three.module.js",
                   "three/addons/": "./vendor/three/examples/jsm/" } }
    </script>

node and deno do not use the map: a test that loads three.js itself resolves `three` with its own loader hook or
does not load it (the view is page only).
