# Third-party notices

FoamCNC is licensed under the MIT License (see `LICENSE`). It includes two third-party libraries as vendored
source in `web/vendor/`, each unchanged from the package it came from, with its own license file and a `VERSION`
file. `web/vendor/README.md` says how they were fetched.

| Library | Version | License | License file |
|---|---|---|---|
| three.js (with its `OrbitControls.js` and `STLLoader.js` add-ons) | 0.187.0 | MIT | `web/vendor/three/LICENSE` |
| clipper2-js (a JavaScript port of Clipper2) | 1.2.4 | Boost Software License 1.0 | `web/vendor/clipper2-js/LICENSE` |

- **three.js** is used by the 3D view (`web/view3d.js`, `web/machine3d.js`). Copyright 2010-2026 three.js authors.
- **clipper2-js** is used for polygon offsetting (`web/geom.js`). The Clipper2 original is copyright Angus Johnson
  2010-2023. The npm package ships no license file; the `LICENSE` kept here is the Boost Software License 1.0 text
  that the source headers of `clipper2-js.mjs` name.
