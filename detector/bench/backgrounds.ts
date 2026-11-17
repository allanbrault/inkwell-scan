// Fetch a frozen suite's background photos into assets/backgrounds.
//
//   bun run bench:backgrounds              # suite v2
//   bun run bench:backgrounds --suite v3
//
// The photos are COCO 2017 training images, named by their COCO id
// (000000000009.jpg), downloaded from the COCO project's own image server.
// They are not ours to redistribute: each one keeps the licence its Flickr
// author gave it (see https://cocodataset.org/#termsofuse). A name that is not
// a COCO id cannot be fetched; the renderer draws a plain stand-in for it,
// which keeps the scene's layout and changes only its pixels.
//
// The COCO server returns the original files; a suite's frames were rendered
// from copies re-encoded at the same size, so pixels differ slightly where a
// photo shows (a mat print, a backdrop, a broadcast camera box), never the
// layout or the labels.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadManifest } from './frozen';
import { BG_DIR } from './suite';

const argv = process.argv.slice(2);
const arg = (n: string, d?: string) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : d; };

const COCO = 'http://images.cocodataset.org/train2017';
const { manifest } = loadManifest(arg('suite', 'v2')!);
mkdirSync(BG_DIR, { recursive: true });

let fetched = 0, present = 0;
const unavailable: string[] = [], failed: string[] = [];
for (const name of manifest.backgrounds) {
  const file = join(BG_DIR, name);
  if (existsSync(file)) { present++; continue; }
  if (!/^\d{12}\.jpg$/.test(name)) { unavailable.push(name); continue; }
  const res = await fetch(`${COCO}/${name}`);
  if (!res.ok) { failed.push(`${name} (HTTP ${res.status})`); continue; }
  writeFileSync(file, new Uint8Array(await res.arrayBuffer()));
  fetched++;
}
console.log(`${BG_DIR}: ${fetched} fetched, ${present} already there, of ${manifest.backgrounds.length}`);
if (unavailable.length) {
  console.log(`${unavailable.length} are not public (${unavailable.join(', ')}): scenes that draw one get a stand-in photo.`);
}
if (failed.length) {
  console.error(`failed: ${failed.join(', ')}`);
  process.exit(1);
}
