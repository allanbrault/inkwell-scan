import type { BunPlugin } from 'bun';
import { readFileSync } from 'node:fs';

/** `import data from './x.glb'` as a base64 string (Bun's own base64 loader emitted "" in an iife build). */
export const glbBase64: BunPlugin = {
  name: 'glb-base64',
  setup(build) {
    build.onLoad({ filter: /\.glb$/ }, ({ path }) => ({
      contents: `export default ${JSON.stringify(readFileSync(path).toString('base64'))};`,
      loader: 'js',
    }));
  },
};
