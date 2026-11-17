/** Bundle the three.js scene into datagen/render/dist/page.js, which the renderer serves. */
import { glbBase64 } from './glb-plugin';
const here = import.meta.dir;
const r = await Bun.build({
  entrypoints: [`${here}/src/page/scene.ts`],
  outdir: `${here}/dist`,
  target: 'browser',
  format: 'iife',
  minify: false,
  naming: 'page.js',
  plugins: [glbBase64],
});
if (!r.success) { for (const l of r.logs) console.error(l); process.exit(1); }
console.log('built datagen/render/dist/page.js', (Bun.file(`${here}/dist/page.js`).size / 1024) | 0, 'KB');
