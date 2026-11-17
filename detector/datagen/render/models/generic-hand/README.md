# generic-hand

`left.glb` and `right.glb` are the WebXR generic hand meshes from
[@webxr-input-profiles/assets](https://www.npmjs.com/package/@webxr-input-profiles/assets)
1.0.19 (`dist/profiles/generic-hand/`), unmodified. Copyright (c) 2019 Amazon,
published under the MIT license, whose text is in [LICENSE.md](LICENSE.md)
(copied from that package). A skinned mesh (1360 vertices) over the 25 WebXR
hand joints; `src/page/hands.ts` re-parents the joints into finger chains and
poses them. Bundled into `dist/page.js` as base64 by `build.ts`.
