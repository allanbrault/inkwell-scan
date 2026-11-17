import { makeHand, makeGrip, makeOpenPalm } from "./hands";
import { handsReady, riggedHandGeometries } from "./rigged-hand";
import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { mulberry32, rr, ri, pick, chance, clamp01, type SampleSpec, type CardAsset, type SceneKnob } from '../scenarios';

/**
 * THE LABEL DEFINITION, hand-checked against 104 corrected broadcast frames.
 *
 * A card is labelled only when its PRINTED FACE is visible to the camera.
 * Card backs -- sleeved backs, deck stacks, discard piles, the fan a player
 * holds towards themselves -- are rendered in full but take id 0 in the ID
 * pass: depth-writing occluders that never produce a label. A card image
 * printed inside a broadcast overlay panel (featured card, decklist strip) IS
 * a card, because it is a face-up printed card. Card art printed on a playmat,
 * a poster, a screen or a deck box is NOT. Binder close-ups deliberately label
 * only fully framed cards; cropped neighbouring pockets remain context.
 */
const LABEL_BACKS = false;

const MM = 0.001;
const CW = 63 * MM, CH = 88 * MM, CT = 0.3 * MM, CR = 3 * MM;
const SW = 66 * MM, SH = 91 * MM;              // sleeve outer size

let renderer: THREE.WebGLRenderer;
let envRT: THREE.WebGLRenderTarget;
let gpuString = 'unknown';
const texCache = new Map<string, THREE.Texture>();
let backTex: THREE.Texture;
// One back per game: a benchmark renders several games in one page.
const backTexByUrl = new Map<string, THREE.Texture>();
// Keep one attempt's materials alive until the next attempt has rendered. Three
// releases a shader program when its last material is disposed; overlapping the
// lifetimes lets the next scene reuse it instead of recompiling every frame.
// Textures and geometry are still freed immediately, and this cache is bounded
// to one previous attempt (including attempts rejected by the label checks).
let previousMaterials = new Set<THREE.Material>();
let retiringMaterials = new Set<THREE.Material>();

// ---------- GL health ----------
// A lost WebGL context does not throw: three.js logs a shader error and every
// subsequent frame renders solid black. A 10k render once wrote ~4400 black
// images with empty label files because of this. The CLI cannot watch for it
// over the console -- playwright delivers console events on the CDP pump, so a
// message logged during sample N arrives after N's evaluate has resolved and is
// blamed on N+1. So the page counts its own trouble and reports the tally back
// with every sample, where it cannot race.
let glErrors = 0;
let contextLost = false;
const GL_TROUBLE = /shader error|program|context lost|invalid_operation|validate_status/i;

function watchGl(canvas: HTMLCanvasElement) {
  canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); contextLost = true; });
  canvas.addEventListener('webglcontextrestored', () => { contextLost = false; });
  const inner = console.error.bind(console);
  console.error = (...args: unknown[]) => {
    if (GL_TROUBLE.test(args.map(String).join(' '))) glErrors++;
    inner(...args);
  };
}

/**
 * Kill this page's GL context on purpose, so the CLI's refuse-and-recycle path
 * can be tested without waiting for a real driver failure. The renderer's
 * canvas is never added to the DOM, so a test cannot reach it any other way.
 */
export function __loseContextForTest() {
  const gl = renderer?.getContext() as WebGL2RenderingContext | undefined;
  const ext = gl?.getExtension('WEBGL_lose_context');
  if (!ext) return false;
  ext.loseContext();
  return true;
}

/** Health of this page's GL context, reported with every sample. */
export function glHealth() {
  const lost = contextLost || !!renderer?.getContext().isContextLost?.();
  return { glErrors, contextLost: lost };
}

function initRenderer() {
  const canvas = document.createElement('canvas');
  watchGl(canvas);
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true, alpha: false });
  renderer.setPixelRatio(1);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  const gl = renderer.getContext();
  const dbg = gl.getExtension('WEBGL_debug_renderer_info');
  gpuString = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER));
  const pmrem = new THREE.PMREMGenerator(renderer);
  envRT = pmrem.fromScene(new RoomEnvironment(), 0.04);
}

async function loadTex(url: string, srgb = true) {
  const key = url + (srgb ? '#s' : '#l');
  const hit = texCache.get(key);
  if (hit) return hit;
  const t = await new THREE.TextureLoader().loadAsync(url);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.anisotropy = 8;
  if (texCache.size > 220) { const k = texCache.keys().next().value as string; texCache.get(k)!.dispose(); texCache.delete(k); }
  texCache.set(key, t);
  return t;
}

/**
 * A card's face texture. Landscape art (a Riftbound battlefield, a Lorcana
 * location) is printed sideways on a portrait card, so it is turned a quarter
 * turn clockwise -- the same turn a recognizer gives landscape art when it
 * builds its bank (to_portrait in the recognizer's common.py) -- instead
 * of being stretched across the card, which is what every render before this
 * did: no model trained on them had ever seen a real battlefield.
 */
async function loadFaceTex(url: string, srgb = true) {
  const t = await loadTex(url, srgb);
  const im = t.image as HTMLImageElement;
  if (!(im.naturalWidth > im.naturalHeight)) return t;
  const key = url + (srgb ? '#s' : '#l') + '#cw';
  const hit = texCache.get(key);
  if (hit) return hit;
  const c = document.createElement('canvas');
  c.width = im.naturalHeight; c.height = im.naturalWidth;
  const ctx = c.getContext('2d')!;
  ctx.translate(c.width, 0); ctx.rotate(Math.PI / 2);   // (x, y) -> (W - y, x): clockwise
  ctx.drawImage(im, 0, 0);
  const rt = new THREE.CanvasTexture(c);
  rt.colorSpace = t.colorSpace; rt.anisotropy = 8;
  texCache.set(key, rt);
  return rt;
}

// Rasterise canvas sources at their native size before shrinking them. Drawing
// an HTML image directly at thumbnail size can reuse a different decoder scale
// depending on whether this worker previously uploaded it as a WebGL texture.
const rasterImages = new WeakMap<HTMLImageElement, HTMLCanvasElement>();
async function rasterImage(url: string) {
  const im = (await loadTex(url)).image as HTMLImageElement;
  let canvas = rasterImages.get(im);
  if (!canvas) {
    canvas = document.createElement('canvas');
    canvas.width = im.naturalWidth; canvas.height = im.naturalHeight;
    canvas.getContext('2d')!.drawImage(im, 0, 0);
    rasterImages.set(im, canvas);
  }
  return canvas;
}

function roundedShape(w: number, h: number, r: number) {
  const s = new THREE.Shape();
  const x = -w / 2, y = -h / 2;
  s.moveTo(x + r, y);
  s.lineTo(x + w - r, y); s.quadraticCurveTo(x + w, y, x + w, y + r);
  s.lineTo(x + w, y + h - r); s.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  s.lineTo(x + r, y + h); s.quadraticCurveTo(x, y + h, x, y + h - r);
  s.lineTo(x, y + r); s.quadraticCurveTo(x, y, x + r, y);
  return s;
}
function planarUV(g: THREE.BufferGeometry, w: number, h: number, flipX = false) {
  const p = g.attributes.position, uv = new Float32Array(p.count * 2);
  for (let i = 0; i < p.count; i++) {
    let u = (p.getX(i) + w / 2) / w;
    const v = (p.getY(i) + h / 2) / h;
    if (flipX) u = 1 - u;
    uv[i * 2] = u; uv[i * 2 + 1] = v;
  }
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
}

// cached geometries
let coreGeo: THREE.BufferGeometry, faceGeo: THREE.BufferGeometry, backGeo: THREE.BufferGeometry;
let sleeveGeo: THREE.BufferGeometry, pocketGeo: THREE.BufferGeometry;
function initGeo() {
  const sh = roundedShape(CW, CH, CR);
  coreGeo = new THREE.ExtrudeGeometry(sh, { depth: CT, bevelEnabled: false, curveSegments: 6 });
  coreGeo.translate(0, 0, -CT / 2);
  faceGeo = new THREE.ShapeGeometry(sh, 6); planarUV(faceGeo, CW, CH);
  // No X flip: the back mesh is already rotated by pi about Y, so flipping the
  // UVs too would mirror it and make the back quad's TL/TR/BR/BL map to the
  // texture's TR/TL/BL/BR -- inconsistent with the keypoint convention.
  backGeo = new THREE.ShapeGeometry(sh, 6); planarUV(backGeo, CW, CH);
  sleeveGeo = new THREE.ShapeGeometry(roundedShape(SW, SH, CR), 6);
  planarUV(sleeveGeo, SW, SH);
  pocketGeo = new THREE.PlaneGeometry(69 * MM, 94 * MM);
}

/**
 * Two textures every card shares. Both are built from their own fixed seed, so
 * they are identical whatever order the scenes ask for them -- a texture built
 * off the sample rng would silently couple every card's edge to the draw order.
 */
let edgeTex: THREE.Texture, wearTex: THREE.Texture;
function initCardTex() {
  const R = mulberry32(0x5eed1e);
  // card edge: laminated board, so a run of light and dark along the cut
  const N = 256, ec = document.createElement('canvas'); ec.width = N; ec.height = 4;
  const ex = ec.getContext('2d')!, eim = ex.createImageData(N, 4);
  const grain = noise1(R, 48);
  for (let i = 0; i < N; i++) {
    const v = 0.70 + 0.26 * grain((i / N) * 48) + (R() - 0.5) * 0.13;
    const g8 = Math.max(0, Math.min(255, v * 255));
    for (let j = 0; j < 4; j++) { const o = (j * N + i) * 4; eim.data[o] = eim.data[o + 1] = eim.data[o + 2] = g8; eim.data[o + 3] = 255; }
  }
  ex.putImageData(eim, 0, 0);
  edgeTex = canvasTex(ec, true, 1);
  edgeTex.repeat.set(40, 1);                 // the U axis runs along the cut, in metres
  // corner wear: the white board showing through where the ink has rubbed off
  const M = 64, wc = document.createElement('canvas'); wc.width = wc.height = M;
  const wx = wc.getContext('2d')!, wim = wx.createImageData(M, M);
  const fine = noise2(R, 32);
  for (let j = 0; j < M; j++) for (let i = 0; i < M; i++) {
    const dx = (i / M - 0.85), dy = (j / M - 0.15);
    const d = Math.hypot(dx, dy) / 0.55;
    const a = Math.max(0, 1 - d) ** 1.7 * (0.45 + 0.55 * fine(i / M * 14, j / M * 14));
    const o = (j * M + i) * 4;
    wim.data[o] = wim.data[o + 1] = wim.data[o + 2] = 252;
    wim.data[o + 3] = Math.max(0, Math.min(255, a * 255));
  }
  wx.putImageData(wim, 0, 0);
  wearTex = new THREE.CanvasTexture(wc);
  wearTex.colorSpace = THREE.SRGBColorSpace;
}
const CACHED_GEO = () => [coreGeo, faceGeo, backGeo, sleeveGeo, pocketGeo, ...riggedHandGeometries()];

// ---------- value noise helpers (deterministic per-sample) ----------
function noise1(r: () => number, n: number) {
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = r();
  return (x: number) => {
    const t = ((x % n) + n) % n, i = Math.floor(t), f = t - i;
    const s = f * f * (3 - 2 * f);
    return a[i] * (1 - s) + a[(i + 1) % n] * s;
  };
}
function noise2(r: () => number, n: number) {
  const a = new Float32Array(n * n);
  for (let i = 0; i < n * n; i++) a[i] = r();
  const at = (x: number, y: number) => a[(((y % n) + n) % n) * n + (((x % n) + n) % n)];
  return (x: number, y: number) => {
    const xi = Math.floor(x), yi = Math.floor(y), fx = x - xi, fy = y - yi;
    const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
    const a0 = at(xi, yi) * (1 - sx) + at(xi + 1, yi) * sx;
    const a1 = at(xi, yi + 1) * (1 - sx) + at(xi + 1, yi + 1) * sx;
    return a0 * (1 - sy) + a1 * sy;
  };
}
function canvasTex(c: HTMLCanvasElement, srgb: boolean, repeat: number) {
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(repeat, repeat);
  t.anisotropy = 8;
  return t;
}

/** Height field -> tangent-space normal map, for fabric/neoprene weave. */
function normalFromHeight(h: Float32Array, n: number, strength: number) {
  const c = document.createElement('canvas'); c.width = c.height = n;
  const x = c.getContext('2d')!;
  const im = x.createImageData(n, n);
  const at = (i: number, j: number) => h[(((j % n) + n) % n) * n + (((i % n) + n) % n)];
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const dx = (at(i + 1, j) - at(i - 1, j)) * strength;
    const dy = (at(i, j + 1) - at(i, j - 1)) * strength;
    let nx = -dx, ny = -dy, nz = 1;
    const l = Math.hypot(nx, ny, nz); nx /= l; ny /= l; nz /= l;
    const o = (j * n + i) * 4;
    im.data[o] = (nx * 0.5 + 0.5) * 255; im.data[o + 1] = (ny * 0.5 + 0.5) * 255;
    im.data[o + 2] = (nz * 0.5 + 0.5) * 255; im.data[o + 3] = 255;
  }
  x.putImageData(im, 0, 0);
  return c;
}

/** `tileM` is how many metres one texture tile covers, so a surface tiles at a
 *  believable real-world scale no matter how big the plane it lands on is. */
interface Surface { map: THREE.Texture; normalMap?: THREE.Texture; roughness: number; normalScale?: number; tileM: number; }

const WOODS: [number, number, number][] = [
  [92, 62, 38], [122, 84, 50], [70, 44, 28], [140, 104, 68], [58, 38, 26],
];

/** Long low-frequency grain along X + fine noise + per-board colour variation. */
function woodSurface(r: () => number): Surface {
  const N = 512;
  const c = document.createElement('canvas'); c.width = c.height = N;
  const x = c.getContext('2d')!;
  const im = x.createImageData(N, N);
  const base = pick(r, WOODS);
  const grain = noise1(r, 24);        // ring position across the grain
  const fine = noise2(r, 64);
  const warp = noise1(r, 8);
  const boards = ri(r, 2, 4);
  const boardTint = new Float32Array(boards);
  for (let i = 0; i < boards; i++) boardTint[i] = rr(r, 0.86, 1.14);
  const ringFreq = rr(r, 5, 11);
  for (let j = 0; j < N; j++) {
    const board = Math.min(boards - 1, Math.floor((j / N) * boards));
    const tint = boardTint[board];
    const edge = Math.abs(((j / N) * boards) % 1 - 0.5) > 0.47 ? 0.62 : 1; // board seam
    for (let i = 0; i < N; i++) {
      // grain runs along +x: sample the ring field mostly in y, warped slightly by x
      const gy = (j / N) * ringFreq * 24 + warp(i / N * 8) * 2.2;
      const ring = grain(gy);
      const band = 0.5 + 0.5 * Math.sin(ring * Math.PI * 2 + (i / N) * rr(r, 0.4, 1.6));
      const streak = fine(i / N * 60, j / N * 8) * 0.35;      // stretched fine fibres
      const v = (0.72 + 0.30 * band + streak * 0.5) * tint * edge;
      const o = (j * N + i) * 4;
      im.data[o] = Math.min(255, base[0] * v + (fine(i / N * 90, j / N * 90) - 0.5) * 12);
      im.data[o + 1] = Math.min(255, base[1] * v + (fine(i / N * 90, j / N * 90) - 0.5) * 10);
      im.data[o + 2] = Math.min(255, base[2] * v + (fine(i / N * 90, j / N * 90) - 0.5) * 8);
      im.data[o + 3] = 255;
    }
  }
  x.putImageData(im, 0, 0);
  // normals from the grain field only (fibres, not colour)
  const H = new Float32Array(N * N);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    H[j * N + i] = grain((j / N) * ringFreq * 24) * 0.6 + fine(i / N * 60, j / N * 10) * 0.4;
  }
  return {
    map: canvasTex(c, true, 1),
    normalMap: canvasTex(normalFromHeight(H, N, 1.4), false, 1),
    normalScale: rr(r, 0.15, 0.4),
    roughness: rr(r, 0.35, 0.62),
    tileM: rr(r, 0.42, 0.75),          // one tile ~ half a metre of table
  };
}

/** Felt / fabric playmat: flat dark colour, a big low-contrast printed logo, woven normals. */
function feltSurface(r: () => number): Surface {
  const N = 512;
  const c = document.createElement('canvas'); c.width = c.height = N;
  const x = c.getContext('2d')!;
  const hue = r() * 360, sat = ri(r, 8, 40), lum = ri(r, 7, 22);
  x.fillStyle = `hsl(${hue},${sat}%,${lum}%)`; x.fillRect(0, 0, N, N);
  // one large low-contrast printed logo blob, centred-ish
  const cx = rr(r, 0.35, 0.65) * N, cy = rr(r, 0.35, 0.65) * N, R = rr(r, 0.22, 0.40) * N;
  const lh = (hue + rr(r, 100, 260)) % 360;
  x.globalAlpha = rr(r, 0.06, 0.16);
  x.fillStyle = `hsl(${lh},${ri(r, 20, 60)}%,${ri(r, 45, 80)}%)`;
  for (let i = 0; i < ri(r, 3, 6); i++) {
    x.beginPath();
    x.ellipse(cx + rr(r, -0.3, 0.3) * R, cy + rr(r, -0.3, 0.3) * R, R * rr(r, 0.45, 1), R * rr(r, 0.4, 0.9), r() * 6.28, 0, 6.28);
    x.fill();
  }
  x.lineWidth = R * rr(r, 0.05, 0.13); x.strokeStyle = `hsl(${lh},40%,70%)`;
  x.beginPath(); x.arc(cx, cy, R * rr(r, 0.7, 1.05), 0, 6.28); x.stroke();
  // a faint printed play-zone rectangle, like a real mat
  if (chance(r, 0.5)) {
    x.globalAlpha = 0.09; x.lineWidth = 3;
    x.strokeRect(N * 0.08, N * 0.30, N * 0.84, N * 0.40);
  }
  x.globalAlpha = 1;
  // fine fabric speckle
  const im = x.getImageData(0, 0, N, N);
  const fine = noise2(r, 128);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const o = (j * N + i) * 4;
    const n = (fine(i / N * 200, j / N * 200) - 0.5) * 26 + (r() - 0.5) * 10;
    im.data[o] += n; im.data[o + 1] += n; im.data[o + 2] += n;
  }
  x.putImageData(im, 0, 0);
  // woven height: two crossing thread systems
  const H = new Float32Array(N * N);
  const tf = rr(r, 40, 80);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    H[j * N + i] = Math.sin(i / N * tf * 6.28) * 0.5 + Math.sin(j / N * tf * 6.28) * 0.5 + fine(i / N * 40, j / N * 40) * 0.6;
  }
  return {
    map: canvasTex(c, true, 1),
    normalMap: canvasTex(normalFromHeight(H, N, 0.9), false, 1),
    normalScale: rr(r, 0.25, 0.6),
    roughness: rr(r, 0.82, 0.96),
    tileM: 0.62,                        // a playmat prints its art exactly once
  };
}

/** Tan laminate desk: warm even tone with a printed fleck pattern. */
function laminateSurface(r: () => number): Surface {
  const N = 512;
  const c = document.createElement('canvas'); c.width = c.height = N;
  const x = c.getContext('2d')!;
  const base = [ri(r, 186, 216), ri(r, 168, 196), ri(r, 136, 168)];
  x.fillStyle = `rgb(${base[0]},${base[1]},${base[2]})`; x.fillRect(0, 0, N, N);
  const fine = noise2(r, 96);
  const im = x.getImageData(0, 0, N, N);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const o = (j * N + i) * 4;
    const s = (fine(i / N * 150, j / N * 150) - 0.5) * 30 + (fine(i / N * 12, j / N * 12) - 0.5) * 14;
    im.data[o] += s; im.data[o + 1] += s * 0.9; im.data[o + 2] += s * 0.7;
  }
  x.putImageData(im, 0, 0);
  x.globalAlpha = 0.05; x.strokeStyle = '#5a4a34'; x.lineWidth = 1;
  for (let i = 0; i < 120; i++) {
    const y = r() * N; x.beginPath(); x.moveTo(0, y); x.lineTo(N, y + rr(r, -3, 3)); x.stroke();
  }
  x.globalAlpha = 1;
  return { map: canvasTex(c, true, 1), roughness: rr(r, 0.22, 0.45), tileM: rr(r, 0.35, 0.7) };
}

/** Dark neoprene mat: near-black rubber, stippled surface, very rough. */
function neopreneSurface(r: () => number): Surface {
  const N = 512;
  const c = document.createElement('canvas'); c.width = c.height = N;
  const x = c.getContext('2d')!;
  const g = ri(r, 12, 30);
  x.fillStyle = `rgb(${g},${g + ri(r, 0, 4)},${g + ri(r, 0, 6)})`; x.fillRect(0, 0, N, N);
  const fine = noise2(r, 128);
  const im = x.getImageData(0, 0, N, N);
  const H = new Float32Array(N * N);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const o = (j * N + i) * 4;
    const stipple = fine(i / N * 220, j / N * 220);
    const n = (stipple - 0.5) * 16 + (r() - 0.5) * 6;
    im.data[o] += n; im.data[o + 1] += n; im.data[o + 2] += n;
    H[j * N + i] = stipple;
  }
  x.putImageData(im, 0, 0);
  return {
    map: canvasTex(c, true, 1),
    normalMap: canvasTex(normalFromHeight(H, N, 1.1), false, 1),
    normalScale: rr(r, 0.3, 0.7),
    roughness: rr(r, 0.88, 0.98),
    tileM: rr(r, 0.45, 0.85),
  };
}

/** Photo-backed mat. Used sparingly (10%) so the set is not dominated by COCO. */
async function photoSurface(r: () => number, url: string): Promise<Surface> {
  const t = await loadTex(url);
  const c = t.clone(); c.needsUpdate = true;
  c.wrapS = c.wrapT = THREE.RepeatWrapping;
  return { map: c, roughness: rr(r, 0.5, 0.85), tileM: rr(r, 0.5, 1.1) };
}

/** The desk under everything: wood, laminate, neoprene, or (10%) a photo. */
async function tableSurface(spec: SampleSpec, r: () => number, forceDark = false, noPhoto = false): Promise<Surface> {
  if (!forceDark && spec.surfaceUrls?.wood && chance(r, noPhoto ? 0.92 : 0.72)) {
    const map = (await loadTex(spec.surfaceUrls.wood)).clone(); map.needsUpdate = true;
    return {map, roughness: rr(r,0.48,0.64), tileM: 1.25};
  }
  if (spec.bgPhotoUrls.length && !forceDark && !noPhoto && chance(r, 0.05)) return photoSurface(r, pick(r, spec.bgPhotoUrls));
  if (forceDark) return chance(r, 0.5) ? neopreneSurface(r) : feltSurface(r);
  const x = r();
  if (x < 0.42) return woodSurface(r);
  if (x < 0.72) return laminateSurface(r);
  return neopreneSurface(r);
}

/** Tile the maps so one texture tile covers `s.tileM` metres of a `sizeM` plane. */
function surfaceMaterial(s: Surface, sizeM: number) {
  const rep = Math.max(1, sizeM / s.tileM);
  for (const t of [s.map, s.normalMap]) if (t) { t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(rep, rep); t.needsUpdate = true; }
  const m = new THREE.MeshStandardMaterial({ map: s.map, roughness: s.roughness, metalness: 0 });
  if (s.normalMap) { m.normalMap = s.normalMap; m.normalScale.setScalar(s.normalScale ?? 0.3); }
  return m;
}

/** Words a real mat, banner or overlay prints, in block capitals. */
const EVENT_WORDS = [
  'CHAMPIONSHIP', 'PRO TOUR', 'CHALLENGE', 'WORLDS', 'REGIONALS', 'GRAND FINALS',
  'OPEN SERIES', 'SET CHAMPIONSHIP', 'LEAGUE CUP', 'QUALIFIER', 'MASTERS', 'INVITATIONAL',
];

/** Cover-fit an image into a destination rect, centre-cropped. */
function drawCover(x: CanvasRenderingContext2D, im: CanvasImageSource, iw: number, ih: number,
                   dx: number, dy: number, dw: number, dh: number) {
  const s = Math.max(dw / iw, dh / ih);
  const sw = dw / s, sh = dh / s;
  x.drawImage(im, (iw - sw) / 2, (ih - sh) / 2, sw, sh, dx, dy, dw, dh);
}

/**
 * A finite playmat laid on the desk: felt or neoprene, printed once (so the
 * logo lands at a believable scale) at real playmat proportions.
 *
 * `artUrl` prints a real card FRONT onto the mat, which is exactly what
 * tournament mats in real footage do -- and it is the hardest
 * negative in the whole set, because it is a card picture that is NOT a card.
 * Nothing printed on the mat is ever labelled.
 */
async function addPlaymat(scene: THREE.Scene, r: () => number, minW: number, minD: number, artUrl: string | null = null,
                          textures?: SampleSpec['surfaceUrls'], exactSize = false) {
  const w = exactSize ? minW : Math.max(minW, rr(r, 0.58, 0.64));
  const d = exactSize ? minD : Math.max(minD, w * 0.57);
  const cv = document.createElement('canvas'); cv.width = 1536; cv.height = Math.round(cv.width * d / w);
  const x = cv.getContext('2d')!, W = cv.width, H = cv.height;
  const printed = !!textures?.playmat && chance(r, 0.64);
  x.fillStyle = pick(r, ['#202d39','#24272c','#233532','#322b3a']); x.fillRect(0,0,W,H);
  if (printed) {
    const im = await rasterImage(textures!.playmat!);
    // Keep the artwork's geometry: cropping replaces stretching a portrait card.
    drawCover(x, im, im.width, im.height, 0,0,W,H);
    x.fillStyle = 'rgba(15,22,29,0.12)'; x.fillRect(0,0,W,H);
  }
  if (textures?.fabric) {
    const im = await rasterImage(textures.fabric);
    x.save(); x.globalCompositeOperation = printed ? 'soft-light' : 'source-over';
    x.globalAlpha = printed ? 0.25 : 0.70;
    drawCover(x,im,im.width,im.height,0,0,W,H); x.restore();
  }
  if (artUrl) {
    const im = await rasterImage(artUrl);
    const ch = H * 0.70, cw = ch * CW / CH;
    x.save(); x.globalAlpha = 0.78;
    x.drawImage(im,W * 0.78-cw/2,(H-ch)/2,cw,ch); x.restore();
  }
  // Fine stitches follow the physical edge; a small event mark stays out of play.
  const edge = Math.max(5, W * 0.005);
  x.strokeStyle = 'rgba(7,10,14,0.88)'; x.lineWidth = edge * 2;
  rrect(x,edge,edge,W-2*edge,H-2*edge,edge*1.5); x.stroke();
  x.strokeStyle = 'rgba(160,168,178,0.40)'; x.lineWidth = 1.4; x.setLineDash([2.4,4]);
  rrect(x,edge*1.2,edge*1.2,W-edge*2.4,H-edge*2.4,edge*1.5); x.stroke(); x.setLineDash([]);
  if (chance(r,0.45)) {
    x.fillStyle = printed ? 'rgba(245,242,231,0.75)' : 'rgba(198,205,215,0.55)';
    x.font = `600 ${Math.round(H*0.032)}px sans-serif`; x.textAlign='right';
    x.fillText(pick(r,EVENT_WORDS),W*0.965,H*0.94);
  }
  // Microscopic weave stays subtle; oversized weave normals look like carpet.
  const surface = neopreneSurface(r);
  surface.map.dispose(); surface.map = canvasTex(cv,true,1);
  const material = new THREE.MeshStandardMaterial({map:surface.map,roughness:rr(r,0.86,0.95),metalness:0,
    normalMap:surface.normalMap,normalScale:new THREE.Vector2(0.07,0.07)});
  for (const t of [surface.map,surface.normalMap]) if(t) {t.wrapS=t.wrapT=THREE.ClampToEdgeWrapping;t.repeat.set(1,1);}
  const geometry = new THREE.ShapeGeometry(roundedShape(w,d,0.009),12);
  planarUV(geometry,w,d);
  const mat = new THREE.Mesh(geometry, material);
  mat.rotation.x = -Math.PI/2; mat.position.set(rr(r,-0.015,0.015),0.00012,rr(r,-0.015,0.015));
  mat.rotateZ(rr(r,-0.025,0.025)); mat.receiveShadow = true; scene.add(mat);
  return mat;
}

// ---------- cards ----------
interface CardInst {
  group: THREE.Group; id: number; isBack: boolean;
  /** Which card art this instance wears (`<game>/<stem>`), or null if unknown. */
  cardId: string | null;
  /** Deliberately overlapped (a held fan): dropping it is expected, not a false
   *  negative, so it must not throw the whole frame away and re-sample. */
  soft?: boolean;
}

/**
 * The back of a sleeved card: a printed polypropylene panel, not a flat fill.
 * A subtle vignette + weave noise and a real specular response is the whole
 * difference between "sleeved card back" and "cream rectangle"; 30% of sleeves
 * are matte black, which is what most of a tournament hall actually plays.
 */
function sleeveBackMaterial(r: () => number, base: THREE.Color | undefined, matte: boolean) {
  const col = (base ?? new THREE.Color().setHSL(r(), rr(r, 0.20, 0.75), rr(r, 0.10, 0.32))).clone();
  if (matte) col.lerp(new THREE.Color(0x0a0a0c), rr(r, 0.72, 0.95));
  const N = 64, c = document.createElement('canvas'); c.width = c.height = N;
  const x = c.getContext('2d')!;
  x.fillStyle = `rgb(${col.r * 255 | 0},${col.g * 255 | 0},${col.b * 255 | 0})`;
  x.fillRect(0, 0, N, N);
  const im = x.getImageData(0, 0, N, N);
  const fine = noise2(r, 32);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const o = (j * N + i) * 4;
    // vignette towards the sleeve lip + a fine printed weave
    const d = Math.max(Math.abs(i / N - 0.5), Math.abs(j / N - 0.5)) * 2;
    const k = 1 - 0.22 * d ** 3 + (fine(i / N * 26, j / N * 26) - 0.5) * 0.09;
    im.data[o] *= k; im.data[o + 1] *= k; im.data[o + 2] *= k;
  }
  x.putImageData(im, 0, 0);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8;
  return new THREE.MeshPhysicalMaterial({
    map: t, metalness: 0,
    roughness: matte ? rr(r, 0.74, 0.92) : rr(r, 0.26, 0.50),
    clearcoat: matte ? 0 : rr(r, 0.35, 0.8), clearcoatRoughness: rr(r, 0.08, 0.22),
    envMapIntensity: matte ? rr(r, 0.15, 0.35) : rr(r, 0.7, 1.3),
    sheen: matte ? rr(r, 0.2, 0.5) : 0, sheenRoughness: 0.9,
  });
}

async function makeCard(r: () => number, a: CardAsset, id: number, forceBack: boolean, opts: { darkSleeve?: boolean; sleeveP?: number; sleeveColor?: THREE.Color; sleeveMatte?: boolean } = {}): Promise<CardInst> {
  const g = new THREE.Group();
  const tex = await loadFaceTex(a.url);
  // A card's cut edge is grey board, not the cream of its face, and the cut
  // itself is never clean: `edgeTex` runs light/dark along the perimeter.
  const edge = new THREE.MeshPhysicalMaterial({
    map: edgeTex, color: new THREE.Color().setHSL(rr(r, 0.08, 0.15), rr(r, 0.02, 0.10), rr(r, 0.60, 0.80)),
    roughness: rr(r, 0.55, 0.85), metalness: 0,
  });
  const core = new THREE.Mesh(coreGeo, edge);
  core.castShadow = true; core.receiveShadow = true;
  g.add(core);
  const front = new THREE.MeshPhysicalMaterial({
    map: tex, roughness: rr(r, 0.4, 0.6), metalness: 0.0,
    clearcoat: rr(r, 0.1, 0.3), clearcoatRoughness: 0.25,
  });
  // Foil: for Lorcana cards we have the publisher's own foil mask, so the
  // iridescence lands exactly where the real foil is. Other games get a flat
  // maskless sheen instead.
  if (a.foilMask && chance(r, 0.15)) {
    front.iridescence = rr(r, 0.5, 1.0);
    front.iridescenceIOR = rr(r, 1.4, 1.9);
    front.iridescenceThicknessRange = [rr(r, 80, 200), rr(r, 400, 900)];
    front.iridescenceMap = await loadFaceTex(a.foilMask, false);
  } else if (!a.foilMask && chance(r, 0.08)) {
    front.iridescence = rr(r, 0.25, 0.55);
    front.iridescenceIOR = 1.6;
  }
  const back = new THREE.MeshPhysicalMaterial({ map: backTex, roughness: 0.55, clearcoat: 0.15 });
  const fm = new THREE.Mesh(faceGeo, front);
  fm.position.z = CT / 2 + 1e-5; fm.castShadow = true; fm.receiveShadow = true;
  const bm = new THREE.Mesh(backGeo, back);
  bm.position.z = -CT / 2 - 1e-5; bm.rotation.y = Math.PI; bm.receiveShadow = true;
  g.add(fm, bm);
  // Only meshes tagged `cardMesh` take the instance id in the ID pass. Anything
  // else parented to the card group (a gripping hand, a fingertip over a
  // corner) is an occluder and must render as id 0, or skin becomes card mask.
  for (const m of [core, fm, bm]) (m as any).userData.cardMesh = true;
  // 20% of cards are played: one or two corners rubbed back to the white board.
  // Tagged as card, because wear IS the card -- an id-0 patch here would punch
  // a hole in the mask exactly where the corner keypoint is probed.
  if (chance(r, 0.20)) {
    for (let i = 0, n = ri(r, 1, 2); i < n; i++) {
      const sx = chance(r, 0.5) ? 1 : -1, sy = chance(r, 0.5) ? 1 : -1;
      const sz = rr(r, 0.005, 0.009);
      const wm = new THREE.Mesh(new THREE.PlaneGeometry(sz * 2, sz * 2), new THREE.MeshBasicMaterial({
        map: wearTex, transparent: true, opacity: rr(r, 0.20, 0.55), depthWrite: false, toneMapped: false,
      }));
      wm.position.set(sx * (CW / 2 - sz - 0.0015), sy * (CH / 2 - sz - 0.0015), CT / 2 + 4e-5);
      wm.scale.x = sx; wm.scale.y = sy;                 // the gradient always faces its own corner
      (wm as any).userData.cardMesh = true;
      g.add(wm);
    }
  }
  // A face-down card is an occluder, not an instance: id 0 keeps it in the depth
  // buffer (so it really does hide what is under it) with no label of its own.
  const inst: CardInst = { group: g, id: forceBack && !LABEL_BACKS ? 0 : id, isBack: forceBack,
    cardId: a.cardId ?? null };
  if (chance(r, opts.sleeveP ?? 0.30)) {
    // Sleeve front: thin, low-transmission, dim env response. A thick high-IOR
    // slab reads as a glowing rim in the render, which never happens in a photo.
    const matte = chance(r, 0.5);
    // A sleeve is 50 microns of polypropylene. Modelling it with `transmission`
    // turns it into a milky slab that washes the card out and picks up a bright
    // rim; a thin alpha layer that contributes only specular does not.
    const sf = new THREE.MeshPhysicalMaterial({
      transparent: true, opacity: matte ? rr(r, 0.10, 0.18) : rr(r, 0.04, 0.10),
      color: 0xffffff, metalness: 0, ior: 1.46, depthWrite: false,
      roughness: matte ? rr(r, 0.28, 0.38) : rr(r, 0.14, 0.30),
      specularIntensity: matte ? 0.25 : 0.55,
      envMapIntensity: matte ? 0.12 : 0.30,
    });
    const sm = new THREE.Mesh(sleeveGeo, sf);
    sm.position.z = CT / 2 + 0.22 * MM;
    (sm as any).userData.clear = true;      // see-through: hidden in the ID pass
    const dark = opts.darkSleeve;
    const blackBack = opts.sleeveMatte ?? chance(r, 0.30);
    const baseCol = opts.sleeveColor ??
      new THREE.Color().setHSL(r(), dark ? rr(r, 0.0, 0.20) : rr(r, 0.18, 0.70), dark ? rr(r, 0.04, 0.12) : rr(r, 0.10, 0.32));
    const sb = new THREE.Mesh(sleeveGeo, sleeveBackMaterial(r, baseCol, blackBack));
    sb.position.z = -CT / 2 - 0.22 * MM; sb.rotation.y = Math.PI;
    // The coloured sleeve back is opaque and IS the visible surface of a
    // face-down sleeved card, so it writes depth with the card's own id.
    (sb as any).userData.cardMesh = true;
    g.add(sm, sb);
  }
  return inst;
}

/** Attach a grip to a card group, re-sampling until it hides <= 30% of the face. */
function addGrip(r: () => number, card: THREE.Group, cam: THREE.PerspectiveCamera, variant: 'corner' | 'edge') {
  card.updateMatrixWorld(true);
  // Which face is the camera actually looking at? A face-down or steeply
  // tilted card shows its back, and a hand built behind the front face would
  // then sit between the camera and the card -- a fist over the whole thing.
  // Half a turn about the card's own Y axis moves the grip to the other side
  // with no mirroring, so the thumb stays on the surface we can see.
  const n = new THREE.Vector3(0, 0, 1).transformDirection(card.matrixWorld);
  const away = n.dot(new THREE.Vector3().setFromMatrixPosition(card.matrixWorld).sub(cam.position)) > 0;
  for (let attempt = 0; attempt < 6; attempt++) {
    const { group, front } = makeGrip(r, variant);
    if (away) group.rotation.y = Math.PI;
    card.add(group);
    // A rigged grip is fitted so only its thumb can reach the face (exactCover);
    // a box over the whole hand and forearm would reject every one of them.
    if (coverFrac(front, card, cam) <= 0.30 && (group.userData.exactCover || coverFrac(group, card, cam) <= 0.75)) return group;
    card.remove(group);
  }
  return null;
}

/**
 * Fraction of the frame an object's world AABB covers once projected. The AABB
 * over-estimates a splayed hand, so it is a conservative cap: if this says an
 * arm is under 15% of the frame, the arm really is.
 */
function screenAreaFrac(o: THREE.Object3D, cam: THREE.PerspectiveCamera) {
  cam.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(o);
  if (box.isEmpty()) return 0;
  let mnx = 1e9, mny = 1e9, mxx = -1e9, mxy = -1e9;
  const v = new THREE.Vector3();
  for (const x of [box.min.x, box.max.x]) for (const y of [box.min.y, box.max.y]) for (const z of [box.min.z, box.max.z]) {
    v.set(x, y, z).project(cam);
    if (v.z > 1) continue;                       // behind the camera
    mnx = Math.min(mnx, v.x); mxx = Math.max(mxx, v.x);
    mny = Math.min(mny, v.y); mxy = Math.max(mxy, v.y);
  }
  if (mxx < mnx) return 1;                       // wholly behind the camera: reject
  const w = Math.min(1, mxx) - Math.max(-1, mnx), h = Math.min(1, mxy) - Math.max(-1, mny);
  return w <= 0 || h <= 0 ? 0 : (w * h) / 4;     // the NDC viewport is 2x2
}

/** Screen-space AABB of an object, in NDC. */
function screenBox(o: THREE.Object3D, cam: THREE.PerspectiveCamera) {
  cam.updateMatrixWorld(true);
  const b = new THREE.Box3().setFromObject(o);
  const v = new THREE.Vector3();
  let mnx = 1e9, mny = 1e9, mxx = -1e9, mxy = -1e9;
  for (const x of [b.min.x, b.max.x]) for (const y of [b.min.y, b.max.y]) for (const z of [b.min.z, b.max.z]) {
    v.set(x, y, z).project(cam);
    mnx = Math.min(mnx, v.x); mxx = Math.max(mxx, v.x);
    mny = Math.min(mny, v.y); mxy = Math.max(mxy, v.y);
  }
  return [mnx, mny, mxx, mxy] as [number, number, number, number];
}

/**
 * How much of the card an occluder actually covers, as the overlap of the two
 * screen boxes over the card's box. A correctly sized hand is ~2x a card, so
 * capping its total size against the card would reject every grip -- what
 * matters is how much of the card it hides.
 */
function coverFrac(occ: THREE.Object3D, card: THREE.Object3D, cam: THREE.PerspectiveCamera) {
  const [ax, ay, axx, ayy] = screenBox(occ, cam);
  const [bx, by, bxx, byy] = screenBox(card, cam);
  const ca = Math.max(1e-6, (bxx - bx) * (byy - by));
  const ow = Math.min(axx, bxx) - Math.max(ax, bx), oh = Math.min(ayy, byy) - Math.max(ay, by);
  return ow <= 0 || oh <= 0 ? 0 : (ow * oh) / ca;
}

// ---------- props (negatives, clutter) ----------
/**
 * A deck box: standing (most of them) or laid flat. A standing one gets the
 * card back printed on an upright face, the way every real box is decorated --
 * upright, so it can never be mistaken for a face-down card on the table.
 */
function deckBox(r: () => number) {
  const w = rr(r, 0.072, 0.085), h = rr(r, 0.096, 0.112), d = rr(r, 0.030, 0.052);
  // Two thirds of the boxes on a stream table are a saturated brand colour --
  // pillar-box red, royal blue, teal -- not the dark neutral a generic HSL draw
  // gives you; the reference frames are full of them.
  const col = chance(r, 0.66)
    ? new THREE.Color().setHSL(pick(r, [0.995, 0.02, 0.60, 0.64, 0.47, 0.51, 0.13]) + rr(r, -0.012, 0.012), rr(r, 0.55, 0.92), rr(r, 0.24, 0.46))
    : new THREE.Color().setHSL(r(), rr(r, 0.05, 0.55), rr(r, 0.03, 0.26));
  const m = new THREE.MeshPhysicalMaterial({ color: col, roughness: rr(r, 0.25, 0.7), clearcoat: rr(r, 0.1, 0.5), clearcoatRoughness: 0.3 });
  const stand = chance(r, 0.65);
  const [bx, by, bz] = stand ? [w, h, d] : [w, d, h];
  const g = new THREE.Mesh(new THREE.BoxGeometry(bx, by, bz), m);
  g.position.y = by / 2; g.castShadow = true; g.receiveShadow = true;
  // the lid: a slightly proud, slightly darker band, so the box is not a
  // flat-shaded toy brick from every angle
  const lidH = by * rr(r, 0.18, 0.34);
  const lid = new THREE.Mesh(new THREE.BoxGeometry(bx * 1.02, lidH, bz * 1.02),
    new THREE.MeshPhysicalMaterial({
      color: col.clone().multiplyScalar(rr(r, 0.55, 0.85)),
      roughness: rr(r, 0.3, 0.75), clearcoat: 0.2,
    }));
  lid.position.y = by / 2 - lidH / 2;
  lid.castShadow = true; lid.receiveShadow = true; g.add(lid);
  if (stand && backTex && chance(r, 0.7)) {
    const art = new THREE.Mesh(new THREE.PlaneGeometry(bx * rr(r, 0.62, 0.82), by * rr(r, 0.42, 0.60)),
      new THREE.MeshStandardMaterial({ map: backTex, roughness: rr(r, 0.3, 0.6) }));
    art.position.set(0, -by * rr(r, 0.05, 0.20), bz / 2 + 0.0004);
    g.add(art);
  }
  return g;
}
/** A plastic or metal counter: the other thing that is always on the table. */
function token(r: () => number) {
  const rad = rr(r, 0.006, 0.012), th = rr(r, 0.0015, 0.004);
  const metal = chance(r, 0.35);
  const g = new THREE.Mesh(new THREE.CylinderGeometry(rad, rad * rr(r, 0.94, 1.0), th, 18, 1),
    new THREE.MeshPhysicalMaterial({
      color: new THREE.Color().setHSL(r(), metal ? rr(r, 0.05, 0.3) : rr(r, 0.4, 0.95), metal ? rr(r, 0.45, 0.7) : rr(r, 0.25, 0.6)),
      roughness: metal ? rr(r, 0.15, 0.4) : rr(r, 0.35, 0.7), metalness: metal ? rr(r, 0.6, 0.95) : 0,
      clearcoat: metal ? 0 : 0.4,
    }));
  g.position.y = th / 2; g.rotation.y = r() * 6.28; g.castShadow = true; g.receiveShadow = true;
  return g;
}
/** A pen lying on the table, because someone is always tracking life totals. */
function pen(r: () => number) {
  const g = new THREE.Group();
  const len = rr(r, 0.125, 0.150), rad = rr(r, 0.0035, 0.0052);
  const body = new THREE.Mesh(new THREE.CylinderGeometry(rad, rad * 0.92, len, 12, 1),
    new THREE.MeshPhysicalMaterial({
      color: new THREE.Color().setHSL(r(), rr(r, 0.1, 0.8), rr(r, 0.06, 0.45)),
      roughness: rr(r, 0.15, 0.45), clearcoat: 0.6,
    }));
  body.rotation.z = Math.PI / 2; body.position.y = rad; body.castShadow = true; g.add(body);
  const cap = new THREE.Mesh(new THREE.CylinderGeometry(rad * 1.08, rad * 1.02, len * 0.22, 12, 1),
    new THREE.MeshPhysicalMaterial({ color: 0x1b1d22, roughness: 0.3, metalness: 0.3 }));
  cap.rotation.z = Math.PI / 2; cap.position.set(-len * 0.40, rad, 0); cap.castShadow = true; g.add(cap);
  const tip = new THREE.Mesh(new THREE.ConeGeometry(rad * 0.9, len * 0.09, 10),
    new THREE.MeshStandardMaterial({ color: 0x2a2c30, roughness: 0.4, metalness: 0.5 }));
  tip.rotation.z = -Math.PI / 2; tip.position.set(len * 0.545, rad, 0); g.add(tip);
  g.rotation.y = r() * 6.28;
  return g;
}
function die(r: () => number) {
  const s = rr(r, 0.011, 0.018);
  const m = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color().setHSL(r(), rr(r, 0.3, 0.9), rr(r, 0.25, 0.6)),
    roughness: rr(r, 0.05, 0.3), ior: 1.5, clearcoat: 0.6, clearcoatRoughness: 0.1,
  });
  const g = new THREE.Mesh(chance(r, 0.5) ? new THREE.BoxGeometry(s, s, s) : new THREE.IcosahedronGeometry(s * 0.8, 0), m);
  g.position.y = s / 2; g.rotation.set(r() * 3, r() * 3, r() * 3); g.castShadow = true;
  return g;
}
function phone(r: () => number) {
  const g = new THREE.Group();
  const w = rr(r, 0.070, 0.078), h = rr(r, 0.145, 0.163);
  const body = new THREE.Mesh(new THREE.BoxGeometry(w, 0.009, h),
    new THREE.MeshPhysicalMaterial({ color: 0x14161a, roughness: 0.35, metalness: 0.6 }));
  body.position.y = 0.0045; body.castShadow = true; g.add(body);
  const scr = new THREE.Mesh(new THREE.PlaneGeometry(w * 0.93, h * 0.95),
    new THREE.MeshStandardMaterial({ color: 0x0a0c10, roughness: 0.08, emissive: new THREE.Color().setHSL(rr(r, 0.5, 0.7), 0.5, chance(r, 0.5) ? 0.10 : 0.0) }));
  scr.rotation.x = -Math.PI / 2; scr.position.y = 0.0091; g.add(scr);
  return g;
}
function notebook(r: () => number) {
  const g = new THREE.Group();
  const w = rr(r, 0.13, 0.16), h = rr(r, 0.19, 0.23), t = rr(r, 0.006, 0.014);
  const cover = new THREE.Mesh(new THREE.BoxGeometry(w, t, h),
    new THREE.MeshStandardMaterial({ color: new THREE.Color().setHSL(r(), rr(r, 0.1, 0.5), rr(r, 0.1, 0.4)), roughness: 0.8 }));
  cover.position.y = t / 2; cover.castShadow = true; cover.receiveShadow = true; g.add(cover);
  if (chance(r, 0.6)) {
    const paper = new THREE.Mesh(new THREE.PlaneGeometry(w * 0.94, h * 0.96),
      new THREE.MeshStandardMaterial({ color: 0xf3efe4, roughness: 0.9 }));
    paper.rotation.x = -Math.PI / 2; paper.position.y = t + 0.0004; g.add(paper);
  }
  return g;
}

// ---------- binder page ----------
interface BinderPage { PW: number; PH: number; bow: (x: number) => number; slope: (x: number) => number; tint: THREE.Color; }
/**
 * One polypropylene binder page: a bowed sheet (a page in a ring binder never
 * lies flat), a punched margin on one side, and optionally the rings through
 * it. `bow`/`slope` let everything laid on the page follow its curve.
 */
function binderPage(r: () => number, scene: THREE.Scene, y: number): BinderPage {
  const PW = 0.245, PH = 0.305;
  // The bow is one-sided: a page that dips BELOW its own base plane sinks under
  // the table, and every card in that column vanishes with it.
  const amp = rr(r, 0.0012, 0.0038), phase = r() * 6.28, k = rr(r, 0.7, 1.5);
  const bow = (x: number) => (Math.sin((x / PW + 0.5) * Math.PI * k + phase) * 0.5 + 0.5) * amp;
  const slope = (x: number) => Math.cos((x / PW + 0.5) * Math.PI * k + phase) * 0.5 * amp * Math.PI * k / PW;
  const geo = new THREE.PlaneGeometry(PW, PH, 20, 20);
  const pos = geo.attributes.position;
  // local +Z becomes world up once the page is laid down
  for (let i = 0; i < pos.count; i++) pos.setZ(i, bow(pos.getX(i)));
  geo.computeVertexNormals();
  const light = chance(r, 0.25);
  const mat = new THREE.MeshStandardMaterial({
    color: new THREE.Color().setHSL(r(), light ? rr(r, 0, 0.04) : 0.10, light ? rr(r, 0.55, 0.78) : rr(r, 0.03, 0.13)),
    roughness: rr(r, 0.55, 0.85), metalness: 0,
  });
  const page = new THREE.Mesh(geo, mat);
  page.rotation.x = -Math.PI / 2; page.position.y = y; page.receiveShadow = true;
  scene.add(page);
  // punched margin down one side, three holes, sometimes with the rings in them
  const side = chance(r, 0.5) ? -1 : 1;
  const hx = side * (PW / 2 - rr(r, 0.008, 0.013));
  const holeR = rr(r, 0.0035, 0.0050);
  const holeMat = new THREE.MeshStandardMaterial({ color: 0x07080a, roughness: 0.9 });
  const ringMat = new THREE.MeshStandardMaterial({ color: 0xb9bec6, roughness: rr(r, 0.15, 0.35), metalness: 0.85 });
  const rings = chance(r, 0.55);
  const nH = chance(r, 0.3) ? 4 : 3;
  for (let i = 0; i < nH; i++) {
    const hz = (i - (nH - 1) / 2) * (PH * rr(r, 0.24, 0.30));
    const hole = new THREE.Mesh(new THREE.CircleGeometry(holeR, 14), holeMat);
    hole.rotation.x = -Math.PI / 2; hole.position.set(hx, y + bow(hx) + 0.0002, hz);
    scene.add(hole);
    if (!rings) continue;
    const R = holeR * rr(r, 2.2, 3.2);
    const ring = new THREE.Mesh(new THREE.TorusGeometry(R, holeR * 0.42, 6, 20), ringMat);
    // the ring arcs up out of the hole and over the page edge, so its plane is
    // perpendicular to the spine -- which is the torus's own XY plane
    ring.position.set(hx + side * R * 0.55, y + bow(hx) + R * 0.10, hz);
    ring.castShadow = true;
    scene.add(ring);
  }
  // the punched margin itself reads as a slightly raised welded strip
  const marg = new THREE.Mesh(new THREE.BoxGeometry(rr(r, 0.004, 0.007), 0.5 * MM, PH * 0.98),
    new THREE.MeshStandardMaterial({ color: mat.color.clone().multiplyScalar(1.5), roughness: 0.5, metalness: 0.05 }));
  marg.position.set(side * (PW / 2 - rr(r, 0.019, 0.024)), y + 0.0003, 0);
  scene.add(marg);
  return { PW, PH, bow, slope, tint: mat.color.clone() };
}

/**
 * Nine welded pockets. Each pocket is its own clear sheet; between them run the
 * weld seams -- a 2.6mm dark base with a narrower glossy ridge on top, which is
 * what actually catches the light on a real page. Empty pockets sometimes show
 * the next page's cards faintly through the sheet.
 */
function binderPockets(r: () => number, scene: THREE.Scene, y: number, gapX: number, gapZ: number,
                       page: BinderPage, out: THREE.Object3D[], empty: number[] = []) {
  const pitchX = CW + gapX, pitchZ = CH + gapZ;
  const pocketGeoLocal = new THREE.PlaneGeometry(pitchX - 1.6 * MM, pitchZ - 1.6 * MM);
  for (let s = 0; s < 9; s++) {
    const col = s % 3, row = Math.floor(s / 3);
    const px = (col - 1) * pitchX, pz = (row - 1) * pitchZ;
    const py = y + page.bow(px), tilt = Math.atan(page.slope(px));
    // Same reasoning as the sleeves: a clear alpha layer, per-pocket roughness
    // so each pocket catches the light slightly differently.
    const p = new THREE.Mesh(pocketGeoLocal, new THREE.MeshPhysicalMaterial({
      transparent: true, opacity: rr(r, 0.04, 0.12), color: 0xffffff, depthWrite: false,
      metalness: 0, ior: 1.46, roughness: rr(r, 0.08, 0.26),
      specularIntensity: rr(r, 0.3, 0.7), envMapIntensity: rr(r, 0.15, 0.45),
    }));
    p.rotation.x = -Math.PI / 2; p.position.set(px, py, pz);
    p.rotateOnWorldAxis(new THREE.Vector3(0, 0, 1), tilt);
    (p as any).userData.clear = true;
    scene.add(p); out.push(p);
    // the next page's card, faintly, through an empty pocket
    if (empty.includes(s) && backTex) {
      const gh = new THREE.Mesh(faceGeo, new THREE.MeshBasicMaterial({
        map: backTex, transparent: true, opacity: rr(r, 0.16, 0.30), depthWrite: false,
        color: new THREE.Color().setScalar(rr(r, 0.20, 0.40)),
      }));
      gh.rotation.x = -Math.PI / 2; gh.position.set(px + rr(r, -2, 2) * MM, py + 0.0003, pz + rr(r, -2, 2) * MM);
      gh.rotateZ(rr(r, -0.04, 0.04));
      (gh as any).userData.clear = true;
      scene.add(gh); out.push(gh);
    }
  }
  // A weld is the page's own material fused, so it is the page's colour with a
  // touch more light on the ridge -- not a bright white wire over it.
  const base = new THREE.MeshStandardMaterial({ color: page.tint.clone().multiplyScalar(0.7), roughness: 0.6, metalness: 0.03 });
  const ridge = new THREE.MeshPhysicalMaterial({
    color: page.tint.clone().multiplyScalar(rr(r, 1.35, 1.9)).addScalar(0.04),
    roughness: rr(r, 0.24, 0.44), clearcoat: 0.35, clearcoatRoughness: 0.25,
    envMapIntensity: rr(r, 0.25, 0.6),
  });
  const bw = rr(r, 2.0, 3.0) * MM;
  /** One weld: a dark base strip with a narrower glossy ridge sitting on it. */
  const weld = (cx: number, cz: number, w: number, d: number) => {
    const tilt = Math.atan(page.slope(cx)), py = y + page.bow(cx);
    for (const [mat, mw, md, mh, dy] of [
      [base, w, d, 0.35 * MM, 0.00018],
      [ridge, w > d ? w : w * 0.45, w > d ? d * 0.45 : d, 0.5 * MM, 0.00034],
    ] as [THREE.Material, number, number, number, number][]) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(mw, mh, md), mat);
      m.position.set(cx, py + dy, cz);
      m.rotateOnWorldAxis(new THREE.Vector3(0, 0, 1), tilt);
      m.receiveShadow = true;
      scene.add(m);
    }
  };
  const spanZ = pitchZ * 3;
  for (let i = 0; i < 4; i++) {
    weld((i - 1.5) * pitchX, 0, bw, spanZ);                        // vertical welds
    // horizontal welds are cut into column-wide pieces so they follow the bow
    for (let c = 0; c < 3; c++) weld((c - 1) * pitchX, (i - 1.5) * pitchZ, pitchX, bw);
  }
}

// ---------- broadcast overlay (2D post pass) ----------
/**
 * The graphics a tournament stream composites over its table camera: bands down
 * each side with a player cam, a name plate, a score and a clock, thin dark bars
 * top and bottom, a featured-card panel and sometimes a decklist strip.
 *
 * They are painted in the 2D post pass into the region the table camera was
 * framed to leave free, and every pixel they cover is erased from the id map --
 * so a table card that does slip under a band is clipped honestly instead of
 * being labelled through an opaque panel.
 *
 * The card images the panels print ARE cards: a face-up printed card is a card
 * wherever it is printed, so the featured panel and every decklist thumbnail
 * emit a label of their own, all four corners visible.
 */
interface Overlay {
  masks: [number, number, number, number][];                              // px rects
  cards: { x: number; y: number; w: number; h: number; rot: number; cardId: string | null }[];  // px, labelled
  paint: (g: CanvasRenderingContext2D) => void;
}

const OV_SCHEMES: { bg: string; edge: string; accent: string; text: string; ink: string }[] = [
  { bg: '#0b1430', edge: '#2b4a8f', accent: '#3f7ae0', text: '#eef3ff', ink: '#040814' },  // navy
  { bg: '#08090c', edge: '#3a3d46', accent: '#c8a13a', text: '#f4f1e7', ink: '#000000' },  // black + gold
  { bg: '#2a0912', edge: '#7a1a2a', accent: '#e04a5a', text: '#fff0f1', ink: '#160306' },  // red
  { bg: '#062a2c', edge: '#0e6a6a', accent: '#2fd4c4', text: '#e9ffff', ink: '#021415' },  // teal
  { bg: '#1a1206', edge: '#6b5416', accent: '#f0c04a', text: '#fff8e6', ink: '#120c02' },  // gold
];
const OV_FIRST = ['JAKE', 'MICHAL', 'ADAM', 'TYLER', 'EDMOND', 'COBEY', 'JEROME', 'LUCAS', 'MARK',
  'SHOMA', 'ALEX', 'YUKI', 'SOFIA', 'OMAR', 'NINA', 'PABLO', 'HANNAH', 'DEREK', 'KENJI', 'ELIF'];
const OV_LAST = ['NG', 'NOWAK', 'ROPER', 'LITVAK', 'CHIU', 'PHAM', 'HUH', 'BASTOGNE', 'SILVA',
  'TANAKA', 'MULLER', 'OKAFOR', 'RIVERA', 'KOVACS', 'LINDQVIST', 'ABARA', 'WEISS', 'DUPONT'];
const ovName = (r: () => number) => `${pick(r, OV_FIRST)} ${pick(r, OV_LAST)}`;

function rrect(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, rad: number) {
  const k = Math.max(0, Math.min(rad, w / 2, h / 2));
  g.beginPath();
  g.moveTo(x + k, y); g.lineTo(x + w - k, y); g.quadraticCurveTo(x + w, y, x + w, y + k);
  g.lineTo(x + w, y + h - k); g.quadraticCurveTo(x + w, y + h, x + w - k, y + h);
  g.lineTo(x + k, y + h); g.quadraticCurveTo(x, y + h, x, y + h - k);
  g.lineTo(x, y + k); g.quadraticCurveTo(x, y, x + k, y);
  g.closePath();
}

async function buildBroadcastOverlay(
  r: () => number, W: number, H: number, band: number,
  photos: string[], nextCard: () => CardAsset,
): Promise<Overlay> {
  const s = pick(r, OV_SCHEMES);
  const masks: [number, number, number, number][] = [];
  const cards: Overlay['cards'] = [];
  const topH = ri(r, 34, 66);
  const botH = chance(r, 0.70) ? ri(r, 28, 58) : 0;
  const evt = pick(r, EVENT_WORDS);
  const roundTxt = chance(r, 0.5) ? `ROUND ${ri(r, 1, 15)}` : pick(r, ['QUARTERFINAL', 'SEMIFINAL', 'GRAND FINAL', 'TOP 8', 'SWISS 6']);
  const clock = `${ri(r, 4, 59)}:${String(ri(r, 0, 59)).padStart(2, '0')}`;
  const names = [ovName(r), ovName(r)];
  const score = [ri(r, 0, 3), ri(r, 0, 3)];
  const pts = [ri(r, 0, 24), ri(r, 0, 24)];
  const pad = 12, cw = band - pad * 2;
  const camAsp = [rr(r, 0.62, 0.84), rr(r, 0.62, 0.84)];
  // Two different faces: picking twice from a 3-photo pool lands on the same
  // crop often enough to look like a bug, so the second one steps past the first.
  const camImg: (HTMLCanvasElement | null)[] = [];
  const p0 = photos.length ? Math.floor(r() * photos.length) % photos.length : 0;
  for (let i = 0; i < 2; i++) {
    const url = photos.length ? photos[(p0 + i * (1 + ri(r, 0, Math.max(0, photos.length - 2)))) % photos.length] : '';
    camImg.push(url && chance(r, 0.7) ? await rasterImage(url) : null);
  }
  const blobHue = [ri(r, 0, 359), ri(r, 0, 359)];
  const lower = chance(r, 0.55);          // a lower-third strip inside the bands

  // ---- featured card panel, 60% of frames ----
  const wantList = chance(r, 0.30);
  const listTop = chance(r, 0.35);
  const listH = wantList ? ri(r, 86, 130) : 0;
  const listY = listTop ? topH : H - botH - listH;
  const wantFeat = chance(r, 0.60);
  const featSide = chance(r, 0.5) ? 0 : 1;
  let featImg: HTMLCanvasElement | null = null;
  let featCardId: string | null = null;
  let featW = 0, featH = 0, featX = 0, featY = 0, featRot = 0;
  if (wantFeat) {
    const featCard = nextCard();
    featImg = await rasterImage(featCard.url);
    featCardId = featCard.cardId ?? null;
    featW = Math.max(90, Math.min(band - 22, ri(r, 150, 260)));
    featH = featW * (CH / CW);
    featX = featSide === 0 ? band / 2 : W - band / 2;
    featY = (wantList && !listTop ? listY : H - botH) - featH / 2 - ri(r, 26, 96);
    featRot = rr(r, -0.012, 0.012);
    cards.push({ x: featX, y: featY, w: featW, h: featH, rot: featRot, cardId: featCardId });
  }

  // ---- decklist strip, 30% of frames ----
  const listImgs: HTMLCanvasElement[] = [];
  let lcw = 0, lch = 0, lx0 = 0, lgap = 0;
  if (wantList) {
    const n = ri(r, 6, 12);
    lch = listH - ri(r, 12, 24);
    lcw = lch * (CW / CH);
    lgap = rr(r, 8, 26);
    lx0 = (W - (n * lcw + (n - 1) * lgap)) / 2 + rr(r, -70, 70);
    for (let i = 0; i < n; i++) {
      const listCard = nextCard();
      listImgs.push(await rasterImage(listCard.url));
      const x = lx0 + i * (lcw + lgap) + lcw / 2;
      cards.push({ x, y: listY + listH / 2, w: lcw, h: lch, rot: 0, cardId: listCard.cardId ?? null });
    }
  }

  masks.push([0, 0, band, H], [W - band, 0, band, H], [0, 0, W, topH]);
  if (botH) masks.push([0, H - botH, W, botH]);
  if (wantList) masks.push([0, listY, W, listH]);

  const paint = (g: CanvasRenderingContext2D) => {
    g.save();
    g.textBaseline = 'alphabetic';
    // ---- side bands ----
    for (let i = 0; i < 2; i++) {
      const bx = i === 0 ? 0 : W - band;
      const grad = g.createLinearGradient(bx, 0, bx, H);
      grad.addColorStop(0, s.bg); grad.addColorStop(1, s.ink);
      g.fillStyle = grad; g.fillRect(bx, 0, band, H);
      g.strokeStyle = s.edge; g.lineWidth = 3;
      const ex = i === 0 ? band - 1.5 : W - band + 1.5;
      g.beginPath(); g.moveTo(ex, 0); g.lineTo(ex, H); g.stroke();
      // player cam
      const ch = Math.round(cw * camAsp[i]), cy = topH + 16;
      const im = camImg[i];
      if (im) {
        g.save(); rrect(g, bx + pad, cy, cw, ch, 6); g.clip();
        drawCover(g, im, im.width || 1, im.height || 1, bx + pad, cy, cw, ch);
        g.restore();
      } else {
        g.fillStyle = '#15171c'; g.fillRect(bx + pad, cy, cw, ch);
        g.fillStyle = `hsl(${blobHue[i]},22%,42%)`;
        g.beginPath(); g.ellipse(bx + band / 2, cy + ch * 0.46, cw * 0.20, ch * 0.26, 0, 0, 6.28); g.fill();
        g.beginPath(); g.ellipse(bx + band / 2, cy + ch * 1.05, cw * 0.40, ch * 0.36, 0, 0, 6.28); g.fill();
      }
      g.strokeStyle = s.accent; g.lineWidth = 2; g.strokeRect(bx + pad + 1, cy + 1, cw - 2, ch - 2);
      // name plate
      const ny = cy + ch + 10;
      g.fillStyle = s.accent; g.fillRect(bx + pad, ny, cw, 34);
      g.fillStyle = s.ink; g.font = 'bold 17px sans-serif'; g.textAlign = 'center';
      g.fillText(names[i], bx + band / 2, ny + 23, cw - 10);
      // big score
      g.fillStyle = s.text; g.font = 'bold 76px sans-serif';
      g.fillText(String(score[i]), bx + band / 2, ny + 34 + 74);
      // small round / timer box
      const ty = ny + 34 + 96;
      g.fillStyle = s.edge; rrect(g, bx + pad + cw * 0.12, ty, cw * 0.76, 36, 6); g.fill();
      g.fillStyle = s.text; g.font = 'bold 18px sans-serif';
      g.fillText(i === 0 ? clock : `${pts[i]} PTS`, bx + band / 2, ty + 25);
      if (lower) {
        g.fillStyle = s.edge; g.globalAlpha = 0.7;
        g.fillRect(bx + pad, ty + 48, cw, 22); g.globalAlpha = 1;
        g.fillStyle = s.text; g.font = '13px sans-serif';
        g.fillText(`SEED ${pts[i] % 9 + 1}  ·  ${score[i]}-${(score[i] + 1) % 4}`, bx + band / 2, ty + 64);
      }
    }
    // ---- top bar ----
    g.fillStyle = s.ink; g.fillRect(0, 0, W, topH);
    g.strokeStyle = s.accent; g.lineWidth = 2;
    g.beginPath(); g.moveTo(0, topH - 1); g.lineTo(W, topH - 1); g.stroke();
    g.fillStyle = s.text; g.font = `bold ${Math.round(topH * 0.44)}px sans-serif`;
    g.textAlign = 'left'; g.fillText(evt, 22, topH * 0.68);
    g.textAlign = 'center'; g.fillText(roundTxt, W / 2, topH * 0.68);
    g.textAlign = 'right'; g.fillText(clock, W - 22, topH * 0.68);
    // ---- bottom bar ----
    if (botH) {
      g.fillStyle = s.ink; g.fillRect(0, H - botH, W, botH);
      g.strokeStyle = s.edge; g.lineWidth = 2;
      g.beginPath(); g.moveTo(0, H - botH + 1); g.lineTo(W, H - botH + 1); g.stroke();
      g.fillStyle = s.text; g.font = `bold ${Math.round(botH * 0.40)}px sans-serif`;
      g.textAlign = 'left'; g.fillText(`${names[0]}  vs  ${names[1]}`, 22, H - botH * 0.32);
      g.textAlign = 'right'; g.fillText(evt, W - 22, H - botH * 0.32);
    }
    // ---- decklist strip ----
    if (wantList) {
      g.fillStyle = s.ink; g.globalAlpha = 0.92; g.fillRect(0, listY, W, listH); g.globalAlpha = 1;
      g.strokeStyle = s.edge; g.lineWidth = 2;
      g.strokeRect(1, listY + 1, W - 2, listH - 2);
      for (let i = 0; i < listImgs.length; i++) {
        const im = listImgs[i], x = lx0 + i * (lcw + lgap), y = listY + (listH - lch) / 2;
        g.save(); rrect(g, x, y, lcw, lch, 3); g.clip();
        g.drawImage(im, x, y, lcw, lch);
        g.restore();
        g.strokeStyle = 'rgba(0,0,0,0.6)'; g.lineWidth = 1; g.strokeRect(x + 0.5, y + 0.5, lcw - 1, lch - 1);
      }
    }
    // ---- featured card panel ----
    if (featImg) {
      const px = featX - featW / 2, py = featY - featH / 2;
      g.fillStyle = s.ink; g.globalAlpha = 0.92;
      rrect(g, px - 9, py - 30, featW + 18, featH + 44, 8); g.fill();
      g.globalAlpha = 1;
      g.strokeStyle = s.accent; g.lineWidth = 2;
      rrect(g, px - 9, py - 30, featW + 18, featH + 44, 8); g.stroke();
      g.fillStyle = s.accent; g.font = 'bold 15px sans-serif'; g.textAlign = 'center';
      g.fillText('FEATURED CARD', featX, py - 11, featW);
      g.save();
      g.translate(featX, featY); g.rotate(featRot);
      g.drawImage(featImg, -featW / 2, -featH / 2, featW, featH);
      g.strokeStyle = 'rgba(0,0,0,0.55)'; g.lineWidth = 1.5;
      g.strokeRect(-featW / 2, -featH / 2, featW, featH);
      g.restore();
    }
    g.restore();
  };

  return { masks, cards, paint };
}

// ---------- flat placement bookkeeping ----------
interface Rect { x: number; z: number; hw: number; hz: number; }
function flatBounds(x: number, z: number, rot: number): Rect {
  const c = Math.abs(Math.cos(rot)), s = Math.abs(Math.sin(rot));
  return { x, z, hw: (CW * c + CH * s) / 2, hz: (CW * s + CH * c) / 2 };
}
const overlaps = (a: Rect, b: Rect, pad = 0) =>
  Math.abs(a.x - b.x) < a.hw + b.hw + pad && Math.abs(a.z - b.z) < a.hz + b.hz + pad;

// ---------- scene assembly ----------
interface Built {
  scene: THREE.Scene; camera: THREE.PerspectiveCamera; cards: CardInst[];
  transparent: THREE.Object3D[];   // hidden in the id pass (they do not occlude)
  hard: boolean;                   // force heavy degradation
  overlay: Overlay | null;         // 2D broadcast graphics, painted after the 3D pass
  variant?: string;
  fullCardsOnly?: boolean;
}

function addLights(scene: THREE.Scene, r: () => number, radius: number, hard: boolean) {
  const el = THREE.MathUtils.degToRad(hard ? rr(r, 12, 40) : rr(r, 30, 80)), az = r() * Math.PI * 2;
  const D = Math.max(2.5, radius * 4);
  const dir = new THREE.DirectionalLight(0xfff3e0, hard ? rr(r, 0.3, 0.9) : rr(r, 0.8, 2.0));
  dir.position.set(Math.cos(az) * Math.cos(el) * D, Math.sin(el) * D, Math.sin(az) * Math.cos(el) * D);
  dir.castShadow = true; dir.shadow.mapSize.set(2048, 2048);
  const cs = dir.shadow.camera as THREE.OrthographicCamera;
  const e = Math.max(0.5, radius * 1.4);
  cs.left = -e; cs.right = e; cs.top = e; cs.bottom = -e; cs.near = 0.05; cs.far = D * 3;
  dir.shadow.bias = -0.0004;
  dir.shadow.radius = rr(r, 1, 4);        // how soft the key light's edge is
  scene.add(dir);
  if (chance(r, 0.4)) {
    const sp = new THREE.SpotLight(0xffffff, rr(r, 2, 8), Math.max(4, radius * 6), rr(r, 0.3, 0.9), 0.6, 1.6);
    sp.position.set(rr(r, -radius, radius), rr(r, 0.6, 1.6), rr(r, -radius, radius));
    scene.add(sp);
  }
  return dir;
}

/** Overhead camera height that makes a card come out `targetPx` wide at `width`. */
function heightForCardPx(targetPx: number, fovDeg: number, width: number, height: number) {
  const t = Math.tan(THREE.MathUtils.degToRad(fovDeg / 2));
  // cardPx = CW * width / (2 * h * t * aspect) = CW * height / (2 * h * t)
  return (CW * height) / (2 * targetPx * t);
}

async function build(spec: SampleSpec, r: () => number): Promise<Built> {
  const scene = new THREE.Scene();
  scene.environment = envRT.texture;
  scene.environmentIntensity = rr(r, 0.35, 0.9);
  scene.background = new THREE.Color(0x0b0b0c);
  const transparent: THREE.Object3D[] = [];
  const cards: CardInst[] = [];
  let overlay: Overlay | null = null;
  let variant: string | undefined;
  let fullCardsOnly = false;
  const aspect = spec.width / spec.height;
  const camera = new THREE.PerspectiveCamera(rr(r, 30, 45), aspect, 0.02, 60);
  const hard = spec.scenario === 'hardtail';
  const sc = spec.scenario;
  // The flip is always drawn first, so pinning one never shifts a later draw.
  const pin = (k: SceneKnob, drawn: boolean) => spec.force?.[k] ?? drawn;

  const assets = spec.cards;
  let uid = 0;
  const nextAsset = (): CardAsset => assets[(uid++) % assets.length];
  let idc = 0;
  const nextId = () => (idc < 240 ? ++idc : idc);

  // Decided up front: a photo desk under a playmat is never visible anyway, and
  // a tiled COCO photo at desk scale is the least believable surface we have.
  const isTable = sc === 'table' || sc === 'broadcast';
  const bc = sc === 'broadcast';
  const tableWantsMat = isTable && chance(r, bc ? 0.96 : 0.82);
  const surf = await tableSurface(spec, r, hard, tableWantsMat);
  const table = new THREE.Mesh(new THREE.PlaneGeometry(6, 6), surfaceMaterial(surf, 6));
  table.rotation.x = -Math.PI / 2; table.receiveShadow = true;
  scene.add(table);

  const layFlat = (g: THREE.Group, y: number, rotY: number) => {
    g.rotation.set(-Math.PI / 2, 0, 0);
    g.rotateZ(rotY);
    g.position.y = y;
  };

  if (isTable) {
    // ---- overhead two-player table, laid out in lanes across the visible area ----
    const fov = rr(r, 34, 50);
    camera.fov = fov;
    // A stream camera is higher and steadier than a phone over a kitchen table:
    // 50-110 px a card at 1920 is what the corrected frames measure.
    const targetPx = bc ? rr(r, 50, 110) : rr(r, 54, 132);
    const h = heightForCardPx(targetPx, fov, spec.width, spec.height);
    const t = Math.tan(THREE.MathUtils.degToRad(fov / 2));
    const halfZ = h * t, halfX = halfZ * aspect;
    // The broadcast graphics live in bands down each side, so the table itself
    // has to stay inside the centre region they leave free.
    const sideBand = bc ? ri(r, 200, 260) : 0;
    const regionFrac = bc ? (spec.width - 2 * sideBand) / spec.width : 1;
    const useX = halfX * 0.88 * regionFrac, useZ = halfZ * (bc ? 0.78 : 0.88);
    // Two physical player mats face opposite ways, with a seam between them.
    // Printed card art occasionally remains a hard negative, at its real aspect.
    if (tableWantsMat) {
      const mw = Math.min(0.78, Math.max(0.56, useX * 1.80)), md = mw * rr(r, 0.54, 0.59);
      for (const side of [-1,1]) {
        const mat = await addPlaymat(scene, r, mw, md,
          chance(r, 0.10) ? nextAsset().url : null, spec.surfaceUrls, true);
        mat.position.set(rr(r,-0.010,0.010), 0.00012, side * (md / 2 + 0.007));
        mat.rotation.set(-Math.PI/2,0,0); mat.rotateZ((side < 0 ? Math.PI : 0) + rr(r,-0.018,0.018));
      }
    }
    const placed: Rect[] = [];
    // Each player sleeved their own deck: one colour, one finish, one rate for
    // the whole half of the table, which is what a real game looks like.
    type Deck = { sleeveP: number; sleeveColor: THREE.Color; sleeveMatte: boolean };
    const deckOf = (): Deck => ({
      sleeveP: chance(r, 0.45) ? rr(r, 0.75, 1.0) : rr(r, 0.0, 0.12),
      sleeveColor: new THREE.Color().setHSL(r(), rr(r, 0.2, 0.8), rr(r, 0.08, 0.34)),
      sleeveMatte: chance(r, 0.30),
    });
    const decks: Record<number, Deck> = { 1: deckOf(), [-1]: deckOf() };
    const tryPlace = async (x: number, z: number, rot: number, faceDown: boolean, deck: Deck, stackN = 1) => {
      const b = flatBounds(x, z, rot);
      for (const p of placed) if (overlaps(p, b, 1.5 * MM)) return false;
      placed.push(b);
      for (let k = 0; k < stackN; k++) {
        const c = await makeCard(r, nextAsset(), nextId(), faceDown && k === stackN - 1, deck);
        layFlat(c.group, 0.0006 + k * 0.32 * MM, rot + rr(r, -0.03, 0.03));
        c.group.position.x = x + rr(r, -1.2, 1.2) * MM;
        c.group.position.z = z + rr(r, -1.2, 1.2) * MM;
        if (faceDown && k === stackN - 1) c.group.rotateY(Math.PI);
        scene.add(c.group); cards.push(c);
      }
      return true;
    };
    // one deck + one discard per side, modelled as an opaque pile body with a
    // real card on top (so we never label 8 fully hidden instances)
    const pileBody = (x: number, z: number, rot: number, n: number) => {
      const th = n * 0.33 * MM;
      const m = new THREE.Mesh(new THREE.BoxGeometry(CW, th, CH),
        new THREE.MeshStandardMaterial({ map: edgeTex, color: new THREE.Color().setHSL(0.10, 0.05, rr(r, 0.62, 0.78)), roughness: 0.8 }));
      m.position.set(x, th / 2 + 0.0004, z); m.rotation.y = rot;
      m.castShadow = true; m.receiveShadow = true;
      scene.add(m);
      return th;
    };
    for (const side of [1, -1]) {
      const flip = side < 0 ? Math.PI : 0;                 // opponent half rotated 180
      const rowZ = side * rr(r, 0.18, 0.36) * useZ;
      const maxRow = Math.max(1, Math.floor((useX * 2) / (CW * 1.28)));
      const nRow = ri(r, 2, Math.min(6, maxRow));
      const step = (useX * 1.7) / Math.max(1, nRow);
      for (let i = 0; i < nRow; i++) {
        const x = -useX * 0.85 + step * (i + 0.5) + rr(r, -step * 0.15, step * 0.15);
        const rot = flip + rr(r, -0.10, 0.10) + (chance(r, 0.18) ? Math.PI / 2 : 0);
        const stackN = chance(r, 0.08) ? ri(r, 2, 4) : 1;
        await tryPlace(x, rowZ + rr(r, -3, 3) * MM, rot, chance(r, 0.10), decks[side], stackN);
      }
      // a second lane further out (locations / items), lightly populated
      const rowZ2 = side * rr(r, 0.52, 0.74) * useZ;
      const n2 = ri(r, 1, 4);
      for (let i = 0; i < n2; i++) {
        const x = rr(r, -useX * 0.6, useX * 0.6);
        await tryPlace(x, rowZ2 + rr(r, -4, 4) * MM, flip + rr(r, -0.12, 0.12), chance(r, 0.08), decks[side]);
      }
      // deck + discard, out at the side
      const dx = (chance(r, 0.5) ? 1 : -1) * rr(r, 0.62, 0.86) * useX;
      const dz = side * rr(r, 0.42, 0.72) * useZ;
      // Deck and discard are both face-down piles: the deck always, the discard
      // 3 times in 4 (the fourth shows a face-up top card). Neither pile body is
      // ever labelled, and a face-down top card is now an id-0 occluder too.
      const discardDown = chance(r, 0.75);
      for (const [px, pz, down] of [[dx, dz, true], [dx - Math.sign(dx) * (CW + 8 * MM), dz, discardDown]] as [number, number, boolean][]) {
        const b = flatBounds(px, pz, flip);
        if (placed.some((p) => overlaps(p, b, 1 * MM))) continue;
        placed.push(b);
        const n = ri(r, 6, 26);
        const th = pileBody(px, pz, flip, n);
        const c = await makeCard(r, nextAsset(), nextId(), down, decks[side]);
        layFlat(c.group, th + 0.0009, flip + rr(r, -0.05, 0.05));
        c.group.position.x = px + rr(r, -1, 1) * MM; c.group.position.z = pz + rr(r, -1, 1) * MM;
        if (down) c.group.rotateY(Math.PI);
        scene.add(c.group); cards.push(c);
      }
    }
    // 10-20% controlled partial overlaps on top of already-placed cards
    const nOver = Math.round(cards.length * rr(r, 0.10, 0.20));
    for (let i = 0; i < nOver && placed.length; i++) {
      const base = placed[Math.floor(r() * placed.length)];
      const ang = r() * 6.28, off = rr(r, 0.30, 0.60) * CW;
      const c = await makeCard(r, nextAsset(), nextId(), chance(r, 0.1), decks[chance(r, 0.5) ? 1 : -1]);
      layFlat(c.group, 0.0016 + rr(r, 0, 0.0004), rr(r, -3.2, 3.2));
      c.group.position.x = base.x + Math.cos(ang) * off;
      c.group.position.z = base.z + Math.sin(ang) * off * 1.3;
      if (c.isBack) c.group.rotateY(Math.PI);
      scene.add(c.group); cards.push(c);
    }
    // Slid stacks: a card with one to three others pushed off one side of it --
    // a unit standing on a Riftbound battlefield, a row of runes, copies of one
    // card fanned out. The card underneath is half hidden and still a label
    // (its whole quad, like every partly covered card); 70% of the time it is a
    // landscape-printed card, which a per-game pool of 300 barely holds.
    const bases = spec.bases ?? [];
    for (const side of [1, -1]) {
      for (let s = 0, n = chance(r, 0.7) ? ri(r, 1, 3) : 0; s < n; s++) {
        const units = ri(r, 1, 3);
        const span = CH * (1 + units * 0.7);
        // A table is crowded by now: look for room a few times before giving up.
        let x = 0, z = 0, room = false;
        for (let t = 0; t < 8 && !room; t++) {
          x = rr(r, -useX * 0.85, useX * 0.85); z = side * rr(r, 0.08, 0.85) * useZ;
          room = !placed.some((p) => overlaps(p, { x, z, hw: span / 2, hz: span / 2 }, 1 * MM));
        }
        if (!room) continue;
        placed.push({ x, z, hw: span / 2, hz: span / 2 });
        const rot = (side < 0 ? Math.PI : 0) + rr(r, -0.12, 0.12) + (chance(r, 0.35) ? Math.PI / 2 : 0);
        const baseAsset = bases.length && chance(r, 0.7) ? bases[Math.floor(r() * bases.length)] : nextAsset();
        const base = await makeCard(r, baseAsset, nextId(), false, decks[side]);
        layFlat(base.group, 0.0006, rot);
        base.group.position.x = x; base.group.position.z = z;
        scene.add(base.group); cards.push(base);
        // the base card's own axes on the table: local x is its width, local y its height
        const ax = new THREE.Vector3(1, 0, 0).applyQuaternion(base.group.quaternion);
        const ay = new THREE.Vector3(0, 1, 0).applyQuaternion(base.group.quaternion);
        const alongWidth = chance(r, 0.6);
        const axis = alongWidth ? ax : ay, cross = alongWidth ? ay : ax;
        const dim = alongWidth ? CW : CH, crossDim = alongWidth ? CH : CW;
        const dir = chance(r, 0.5) ? 1 : -1;
        const copies = chance(r, 0.2);
        let off = 0;
        for (let k = 1; k <= units; k++) {
          off += rr(r, 0.25, 0.7) * dim;
          const c = await makeCard(r, copies ? baseAsset : nextAsset(), nextId(), false, decks[side]);
          layFlat(c.group, 0.0006 + k * 0.35 * MM, rot + rr(r, -0.06, 0.06));
          const lat = rr(r, -0.06, 0.06) * crossDim;
          c.group.position.x = x + axis.x * off * dir + cross.x * lat;
          c.group.position.z = z + axis.z * off * dir + cross.z * lat;
          scene.add(c.group); cards.push(c);
        }
      }
    }
    // Rune rows: Riftbound players channel runes into a row in front of them,
    // face up, touching or overlapping, a few turned sideways once spent. They
    // look like sleeve backs (one big symbol) and every one is a card.
    const rowArt = spec.rows ?? [];
    for (const side of [1, -1]) {
      if (!rowArt.length || !chance(r, 0.5)) continue;
      const n = ri(r, 4, 12);
      const kinds = [rowArt[Math.floor(r() * rowArt.length)], rowArt[Math.floor(r() * rowArt.length)]];
      const step = CW * (chance(r, 0.5) ? rr(r, 1.02, 1.12) : rr(r, 0.35, 0.8));
      const span = step * (n - 1) + CH;
      let x0 = 0, z = 0, room = false;
      for (let t = 0; t < 8 && !room; t++) {
        x0 = rr(r, -useX * 0.85, useX * 0.85 - span); z = side * rr(r, 0.3, 0.95) * useZ;
        room = !placed.some((p) => overlaps(p, { x: x0 + span / 2, z, hw: span / 2, hz: CH / 2 }, 1 * MM));
      }
      if (!room) continue;
      placed.push({ x: x0 + span / 2, z, hw: span / 2, hz: CH / 2 });
      const rot = (side < 0 ? Math.PI : 0) + rr(r, -0.06, 0.06);
      for (let k = 0; k < n; k++) {
        const c = await makeCard(r, kinds[k % 2 === 0 || chance(r, 0.6) ? 0 : 1], nextId(), false, decks[side]);
        const spent = chance(r, 0.2);
        layFlat(c.group, 0.0006 + k * 0.33 * MM, rot + (spent ? Math.PI / 2 : 0) + rr(r, -0.04, 0.04));
        c.group.position.x = x0 + k * step + rr(r, -1, 1) * MM;
        c.group.position.z = z + rr(r, -1.5, 1.5) * MM;
        scene.add(c.group); cards.push(c);
      }
    }
    const wantArm = chance(r, 0.30);
    // Clutter: a deck box per player out at the table edge, then dice, tokens
    // and (rarely) a phone or a pen, none of them on top of a card.
    const dropProp = (o: THREE.Object3D, hw: number, hz: number, zone: number, band: [number, number] = [0.15, 1.0]) => {
      for (let t = 0; t < 12; t++) {
        const x = rr(r, -useX, useX), z = zone * rr(r, band[0], band[1]) * useZ;
        const b: Rect = { x, z, hw, hz };
        if (placed.some((q) => overlaps(q, b, 2 * MM))) continue;
        placed.push(b);
        o.position.x = x; o.position.z = z;
        scene.add(o);
        return true;
      }
      return false;
    };
    // Every player on a stream table has a deck box out, most have two.
    for (const side of [1, -1]) {
      for (let i = 0, n = chance(r, 0.45) ? 2 : 1; i < n; i++) {
        const b = deckBox(r); b.rotation.y = rr(r, -0.5, 0.5) + (side < 0 ? Math.PI : 0);
        dropProp(b, 0.05, 0.06, side, [0.72, 1.02]);
      }
    }
    if (chance(r, 0.30)) { const nb = notebook(r); nb.rotation.y = rr(r, -0.4, 0.4); dropProp(nb, 0.09, 0.12, chance(r, 0.5) ? 1 : -1, [0.60, 1.02]); }
    for (let i = 0, n = ri(r, 0, 4); i < n; i++) dropProp(die(r), 0.014, 0.014, chance(r, 0.5) ? 1 : -1);
    for (let i = 0, n = ri(r, 0, 3); i < n; i++) dropProp(token(r), 0.012, 0.012, chance(r, 0.5) ? 1 : -1);
    if (chance(r, 0.18)) { const ph2 = phone(r); ph2.rotation.y = r() * 6.28; dropProp(ph2, 0.06, 0.09, chance(r, 0.5) ? 1 : -1); }
    if (chance(r, 0.16)) dropProp(pen(r), 0.075, 0.075, chance(r, 0.5) ? 1 : -1);
    // A broadcast rig is bolted down: near-nadir, level, barely any roll.
    const jit = bc ? 5 : 12;
    const pitch = THREE.MathUtils.degToRad(rr(r, -jit, jit)), yaw = THREE.MathUtils.degToRad(rr(r, -jit, jit));
    camera.position.set(Math.sin(yaw) * h * 0.35, h, Math.sin(pitch) * h * 0.35 + 0.001);
    camera.up.set(0, 0, -1);
    camera.lookAt(rr(r, -0.02, 0.02) * halfX, 0, rr(r, -0.02, 0.02) * halfZ);
    camera.rotateZ(bc ? rr(r, -0.03, 0.03) : rr(r, -0.2, 0.2));
    camera.updateProjectionMatrix();
    // A fan of 3-7 cards held over the table, faces up: the single most common
    // partial-occlusion case on a stream, and every face-up card in it IS a
    // label. The hand behind it is an id-0 occluder like every other hand.
    if (pin('handFan', chance(r, 0.30))) {
      const fside = chance(r, 0.5) ? 1 : -1;
      const n = ri(r, 3, 7);
      const spread = rr(r, 0.26, 0.40);   // wide enough that every card shows a real wedge
      const tilt = THREE.MathUtils.degToRad(rr(r, 14, 40));   // leaning back towards its player
      const yawG = new THREE.Group();
      yawG.rotation.y = (fside < 0 ? Math.PI : 0) + rr(r, -0.35, 0.35);
      yawG.position.set(rr(r, -useX * 0.55, useX * 0.55), rr(r, 0.075, 0.155), fside * rr(r, 0.70, 0.98) * useZ);
      const fan = new THREE.Group();
      fan.rotation.x = -Math.PI / 2 + tilt;
      yawG.add(fan);
      const pivotR = CH * rr(r, 0.42, 0.50);
      const fanDeck = decks[fside];
      for (let i = 0; i < n; i++) {
        const c = await makeCard(r, nextAsset(), nextId(), false, fanDeck);
        const pv = new THREE.Group();
        pv.rotation.z = (i - (n - 1) / 2) * spread + rr(r, -0.02, 0.02);
        c.group.position.set(rr(r, -1, 1) * MM, pivotR, i * 0.36 * MM);
        pv.add(c.group);
        fan.add(pv);
        c.soft = i < n - 1;                // all but the front card are expected to be clipped
        cards.push(c);
      }
      // the hand sits behind the fan, along its own normal, fingers running up
      const nrm = new THREE.Vector3(0, Math.cos(tilt), Math.sin(tilt));
      const fup = new THREE.Vector3(0, Math.sin(tilt), -Math.cos(tilt));
      const hand = makeHand(r, { arm: true, bend: [0.45, 1.0], spread: 0.7 });
      hand.rotation.x = -Math.PI / 2 + tilt;
      hand.position.copy(nrm).multiplyScalar(-rr(r, 0.010, 0.018))
        .addScaledVector(fup, -rr(r, 0.010, 0.040))
        .add(new THREE.Vector3(rr(r, -0.012, 0.012), 0, 0));
      yawG.add(hand);
      scene.add(yawG);
    }
    // An arm reaching in from a table edge, capped at 15% of the frame so it
    // never becomes a pink wall across a third of the image.
    if (wantArm) {
      for (let attempt = 0; attempt < 6; attempt++) {
        const hand = makeHand(r, { arm: true });
        const edge = ri(r, 0, 3);
        const ex = edge === 0 ? -halfX : edge === 1 ? halfX : rr(r, -halfX * 0.6, halfX * 0.6);
        const ez = edge === 2 ? -halfZ : edge === 3 ? halfZ : rr(r, -halfZ * 0.6, halfZ * 0.6);
        hand.position.set(ex * rr(r, 0.85, 1.10), rr(r, 0.006, 0.016), ez * rr(r, 0.85, 1.10));
        hand.rotation.set(-Math.PI / 2 + rr(r, -0.25, 0.10), 0, 0);
        hand.rotateZ(Math.atan2(-ex, -ez) + rr(r, -0.35, 0.35));
        scene.add(hand);
        if (screenAreaFrac(hand, camera) <= 0.15) break;
        scene.remove(hand);
      }
    }
    addLights(scene, r, Math.max(halfX, halfZ), false);
    if (bc) {
      overlay = await buildBroadcastOverlay(r, spec.width, spec.height, sideBand,
        spec.bgPhotoUrls, () => nextAsset());
    }
  } else if (sc === 'stack') {
    if (chance(r, 0.5)) await addPlaymat(scene, r, 0.3, 0.24);
    const spanX = rr(r, 0.05, 0.12), spanZ = rr(r, 0.04, 0.09);
    const piles = ri(r, 2, 5);
    const placed: Rect[] = [];
    for (let i = 0; i < piles; i++) {
      let cx = 0, cz = 0, rot = 0, ok = false;
      for (let t = 0; t < 10 && !ok; t++) {
        cx = rr(r, -spanX, spanX); cz = rr(r, -spanZ, spanZ);
        rot = (chance(r, 0.25) ? Math.PI / 2 : 0) + (chance(r, 0.5) ? Math.PI : 0) + rr(r, -0.1, 0.1);
        const b = flatBounds(cx, cz, rot);
        ok = !placed.some((p) => overlaps(p, b, chance(r, 0.3) ? -CW * 0.4 : 1 * MM));
        if (ok) placed.push(b);
      }
      if (!ok) continue;
      const n = ri(r, 2, 6);
      for (let k = 0; k < n; k++) {
        const faceDown = k === n - 1 && chance(r, 0.2);
        const c = await makeCard(r, nextAsset(), nextId(), faceDown);
        layFlat(c.group, 0.0007 + k * 0.34 * MM, rot + rr(r, -0.06, 0.06));
        c.group.position.x = cx + rr(r, -2.5, 2.5) * MM;
        c.group.position.z = cz + rr(r, -2.5, 2.5) * MM;
        if (faceDown) c.group.rotateY(Math.PI);
        scene.add(c.group); cards.push(c);
      }
    }
    const fov = rr(r, 34, 48); camera.fov = fov;
    const h = heightForCardPx(rr(r, 130, 300), fov, spec.width, spec.height);
    const pitch = THREE.MathUtils.degToRad(rr(r, -22, 22)), yaw = THREE.MathUtils.degToRad(rr(r, -22, 22));
    camera.position.set(Math.sin(yaw) * h * 0.5, h, Math.sin(pitch) * h * 0.5 + 0.001);
    camera.up.set(0, 0, -1);
    camera.lookAt(rr(r, -0.02, 0.02), 0, rr(r, -0.02, 0.02));
    camera.rotateZ(rr(r, -0.25, 0.25));
    addLights(scene, r, 0.3, false);
  } else if (sc === 'single') {
    if (chance(r, 0.45)) await addPlaymat(scene, r, 0.3, 0.24);
    const c = await makeCard(r, nextAsset(), nextId(), false);
    // 35% of singles are a card being picked up rather than lying flat: raised
    // off the desk, tilted, and held in a thumb-opposed grip.
    const held = pin('held', chance(r, 0.35));
    if (held) {
      c.group.rotation.set(-Math.PI / 2 + THREE.MathUtils.degToRad(rr(r, 16, 58)), 0, 0);
      c.group.rotateZ(rr(r, -0.6, 0.6) + (chance(r, 0.15) ? Math.PI : 0));
      c.group.position.set(rr(r, -0.02, 0.02), rr(r, 0.030, 0.075), rr(r, -0.02, 0.02));
    } else {
      layFlat(c.group, 0.0007, rr(r, -0.35, 0.35) + (chance(r, 0.15) ? Math.PI : 0));
      c.group.position.x = rr(r, -0.01, 0.01); c.group.position.z = rr(r, -0.01, 0.01);
    }
    scene.add(c.group); cards.push(c);
    if (pin('neighbour', chance(r, 0.35))) {
      const d = await makeCard(r, nextAsset(), nextId(), chance(r, 0.3));
      const side = ri(r, 0, 3);
      layFlat(d.group, 0.0007, rr(r, -0.4, 0.4));
      d.group.position.x = side === 0 ? -rr(r, 0.075, 0.11) : side === 1 ? rr(r, 0.075, 0.11) : rr(r, -0.03, 0.03);
      d.group.position.z = side === 2 ? -rr(r, 0.10, 0.14) : side === 3 ? rr(r, 0.10, 0.14) : rr(r, -0.02, 0.02);
      if (d.isBack) d.group.rotateY(Math.PI);
      scene.add(d.group); cards.push(d);
    }
    const fill = rr(r, 0.45, 0.85);
    const fov = rr(r, 45, 65);
    camera.fov = fov;
    const h = (CH / fill) / (2 * Math.tan(THREE.MathUtils.degToRad(fov / 2)));
    const pitch = THREE.MathUtils.degToRad(rr(r, -25, 25)), yaw = THREE.MathUtils.degToRad(rr(r, -25, 25));
    camera.position.set(Math.sin(yaw) * h * 0.6, Math.max(0.12, h), Math.sin(pitch) * h * 0.6 + 0.001);
    camera.up.set(0, 0, -1);
    const aim = new THREE.Vector3(c.group.position.x + rr(r, -0.015, 0.015), held ? c.group.position.y : 0, c.group.position.z + rr(r, -0.02, 0.02));
    camera.lookAt(aim);
    camera.rotateZ(rr(r, -0.2, 0.2));
    // Someone showing a card to a phone frames all of it: most singles keep the
    // whole card in view, the camera backed off along its own line of sight
    // (same angle, same composition) until it fits. The rest stay cropped.
    if (chance(r, held ? 0.9 : 0.8)) {
      camera.updateProjectionMatrix();
      const m = 0.03;
      for (let k = 0; k < 20; k++) {
        camera.updateMatrixWorld(true);
        c.group.updateMatrixWorld(true);
        const inside = [[-1, 1], [1, 1], [1, -1], [-1, -1]].every(([sx, sy]) => {
          const p = new THREE.Vector3(sx * CW / 2, sy * CH / 2, 0).applyMatrix4(c.group.matrixWorld).project(camera);
          return p.z < 1 && Math.abs(p.x) <= 1 - 2 * m && Math.abs(p.y) <= 1 - 2 * m;
        });
        if (inside) break;
        camera.position.sub(aim).multiplyScalar(1.07).add(aim);
      }
    }
    if (held) {
      camera.updateProjectionMatrix();
      const grip = addGrip(r, c.group, camera, chance(r, 0.5) ? 'corner' : 'edge');
      // A hand this close to the lens can fill the frame and bury the card, so
      // it comes off again if it does.
      // (A rigged grip's box includes its whole forearm; its cover is checked exactly instead.)
      if (grip && !grip.userData.exactCover && screenAreaFrac(grip, camera) > 0.60) c.group.remove(grip);
      // keep the hand out of the desk: lift card and camera together, which
      // clears the table without changing the framing
      const bb = new THREE.Box3().setFromObject(c.group);
      if (bb.min.y < 0.004) {
        const lift = 0.004 - bb.min.y;
        c.group.position.y += lift; camera.position.y += lift;
      }
    }
    // a hand may enter over the desk
    if (!held && chance(r, 0.25)) {
      camera.updateProjectionMatrix();
      for (let attempt = 0; attempt < 6; attempt++) {
        const hand = makeHand(r, { arm: true });
        hand.position.set(rr(r, -0.10, 0.10), rr(r, 0.008, 0.020), rr(r, 0.10, 0.18));
        hand.rotation.set(-Math.PI / 2 + rr(r, -0.25, 0.25), 0, 0);
        hand.rotateZ(rr(r, -0.5, 0.5) + Math.PI);
        scene.add(hand);
        if (screenAreaFrac(hand, camera) <= 0.15) break;
        scene.remove(hand);
      }
    }
    addLights(scene, r, 0.3, false);
  } else if (sc === 'webcam' || sc === 'hardtail') {
    // a card held up to a webcam, with a real room behind it
    const Y = 0.25;
    const dark = hard;
    // Shown to a webcam, a card is pinched far more often than laid on a palm.
    const palmPose = pin('palm', !hard && chance(r, 0.15));
    variant = hard ? 'hardtail' : palmPose ? 'webcam-palm' : 'webcam-thumb';
    const c = await makeCard(r, nextAsset(), nextId(), hard && chance(r, 0.25), { darkSleeve: dark, sleeveP: hard ? 0.85 : 0.30 });
    const tiltMax = hard ? 72 : palmPose ? 22 : 28;
    c.group.rotation.set(
      THREE.MathUtils.degToRad(palmPose ? rr(r, -72, -57) : rr(r, -tiltMax, tiltMax)),
      THREE.MathUtils.degToRad(rr(r, -tiltMax, tiltMax)),
      THREE.MathUtils.degToRad(rr(r, -20, hard ? 60 : 20)));
    // hardtail pushes the card half out of frame
    const offX = hard ? rr(r, 0.04, 0.085) * (chance(r, 0.5) ? 1 : -1) : rr(r, -0.02, 0.02);
    const offY = hard ? rr(r, 0.04, 0.08) * (chance(r, 0.5) ? 1 : -1) : 0;
    c.group.position.set(offX, Y + offY, rr(r, -0.01, 0.01));
    if (c.isBack) c.group.rotateY(Math.PI);
    scene.add(c.group); cards.push(c);
    if (hard && chance(r, 0.4)) {
      const d = await makeCard(r, nextAsset(), nextId(), chance(r, 0.4), { darkSleeve: true, sleeveP: 0.9 });
      d.group.rotation.set(THREE.MathUtils.degToRad(rr(r, -75, 75)), THREE.MathUtils.degToRad(rr(r, -75, 75)), r() * 6.28);
      d.group.position.set(-Math.sign(offX || 1) * rr(r, 0.05, 0.10), Y + rr(r, -0.06, 0.06), rr(r, -0.03, 0.03));
      if (d.isBack) d.group.rotateY(Math.PI);
      scene.add(d.group); cards.push(d);
    }
    // desk in the lower part of the frame
    table.position.y = Y - rr(r, 0.10, 0.16);
    // The desk is behind the hand; a six-metre plane through the wrist makes
    // the arm appear severed at the tabletop.
    table.geometry.dispose(); table.geometry = new THREE.PlaneGeometry(3, 1);
    table.position.z = -0.70;
    if (!hard) table.visible = false;
    // wall / room plane behind the card: plain paint, or a blurred photo
    const wallZ = -rr(r, 0.5, 1.6);
    let wallMat: THREE.Material;
    if (hard && spec.bgPhotoUrls.length && chance(r, 0.45)) {
      const t = await loadTex(pick(r, spec.bgPhotoUrls));
      const cc = t.clone(); cc.needsUpdate = true;
      wallMat = new THREE.MeshStandardMaterial({ map: cc, roughness: 0.95, color: new THREE.Color().setScalar(rr(r, 0.5, 0.95)) });
    } else {
      wallMat = new THREE.MeshStandardMaterial({
        color: new THREE.Color().setHSL(rr(r, 0.05, 0.62), rr(r, 0.02, 0.22), hard ? rr(r, 0.04, 0.16) : rr(r, 0.28, 0.78)),
        roughness: 0.95,
      });
    }
    const wall = new THREE.Mesh(new THREE.PlaneGeometry(Math.abs(wallZ) * 4 + 2, Math.abs(wallZ) * 3 + 1.5), wallMat);
    wall.position.set(0, Y + 0.2, wallZ); wall.receiveShadow = true;
    scene.add(wall);
    const wantGrip = !hard || chance(r, 0.35);
    // Leave room for the supporting hand and wrist, so neither reads as a
    // disconnected fingertip and the open-palm pose can be understood.
    const fill = hard ? rr(r, 0.6, 1.4) : palmPose ? rr(r, 0.31, 0.38) : rr(r, 0.40, 0.50);
    const fov = rr(r, 35, 60);
    const dist = (CH / fill) / (2 * Math.tan(THREE.MathUtils.degToRad(fov / 2)));
    camera.fov = fov;
    camera.position.set(rr(r, -0.02, 0.02), Y + (palmPose ? rr(r,0.14,0.18) : rr(r, -0.01, 0.02)), Math.max(0.10, Math.min(hard ? 0.34 : 0.52, dist)));
    camera.lookAt(rr(r, -0.01, 0.01), Y + (hard ? rr(r, -0.03, 0.03) : palmPose ? -0.035 : -0.025), 0);
    if (hard) camera.rotateZ(rr(r, -0.6, 0.6));
    camera.updateProjectionMatrix();
    // A thumb-opposed grip, parented to the card so it follows every tilt.
    // Only the thumb is in front of the face, so the pose is under the 30% cap
    // by construction -- but a steep tilt can still swing it across the card in
    // screen space, so it is re-sampled until it measures under, then dropped.
    if (palmPose) c.group.add(makeOpenPalm(r));
    else if (wantGrip) {
      const grip = addGrip(r, c.group, camera, chance(r, 0.65) ? 'corner' : 'edge');
      if (!grip && !hard) { c.group.add(makeOpenPalm(r)); variant = 'webcam-palm'; }
    }
    addLights(scene, r, 0.5, hard);
  } else if (sc === 'binder') {
    const closeup = pin('closeup', chance(r, 0.45));
    variant = closeup ? 'binder-closeup' : 'binder-page';
    fullCardsOnly = closeup;
    const pg = binderPage(r, scene, 0.0005);
    const { PW, PH } = pg;
    const gapX = rr(r, 3, 6) * MM, gapZ = rr(r, 3, 6) * MM;
    const occupied = closeup ? 9 : ri(r, 4, 9);
    const order = [...Array(9).keys()];
    for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
    const filled = order.slice(0, occupied);
    for (const s of filled) {
      const col = s % 3, row = Math.floor(s / 3);
      const x = (col - 1) * (CW + gapX);
      const c = await makeCard(r, nextAsset(), nextId(), closeup ? false : chance(r, 0.06), { sleeveP: 0.05 });
      layFlat(c.group, 0.0012 + pg.bow(x), rr(r, -0.02, 0.02));
      c.group.position.x = x;
      c.group.position.z = (row - 1) * (CH + gapZ);
      if (c.isBack) c.group.rotateY(Math.PI);
      c.group.rotateOnWorldAxis(new THREE.Vector3(0, 0, 1), Math.atan(pg.slope(x)));   // ride the bow
      scene.add(c.group); cards.push(c);
    }
    // 30% of pages show the next page's cards faintly through the empty pockets
    const ghosts = chance(r, 0.30) ? order.slice(occupied) : [];
    binderPockets(r, scene, 0.0026, gapX, gapZ, pg, transparent, ghosts);
    // A continuous close-up range includes both the tight card view and more
    // surrounding pockets, without jumping straight back to a whole page.
    const fill = closeup ? rr(r, 0.52, 0.86) : rr(r, 0.70, 1.10);
    const fov = rr(r, 34, 48); camera.fov = fov;
    const h = ((closeup ? CH : PH) / fill) / (2 * Math.tan(THREE.MathUtils.degToRad(fov / 2)));
    const tilt = closeup ? 9 : 18;
    const pitch = THREE.MathUtils.degToRad(rr(r, -tilt, tilt)), yaw = THREE.MathUtils.degToRad(rr(r, -tilt, tilt));
    camera.position.set(Math.sin(yaw) * h * 0.45, h, Math.sin(pitch) * h * 0.45 + 0.001);
    camera.up.set(0, 0, -1);
    camera.lookAt(rr(r, -0.01, 0.01) * (closeup ? CW : PW), closeup ? 0.0012 + pg.bow(0) : 0, rr(r, -0.01, 0.01) * (closeup ? CH : PH));
    camera.rotateZ(closeup ? rr(r, -0.055, 0.055) : rr(r, -0.15, 0.15));
    addLights(scene, r, Math.max(PW, PH), false);
  } else { // negative: everything a scanner sees that is not a card
    const fov = rr(r, 34, 52); camera.fov = fov;
    const h = rr(r, 0.35, 0.95);
    const t = Math.tan(THREE.MathUtils.degToRad(fov / 2));
    const halfZ = h * t, halfX = halfZ * aspect;
    if (chance(r, 0.55)) await addPlaymat(scene, r, halfX, halfZ);
    const kinds = ri(r, 2, 5);
    const placed: Rect[] = [];
    for (let i = 0; i < kinds; i++) {
      const k = ri(r, 0, 4);
      let o: THREE.Object3D;
      if (k === 0) o = deckBox(r);
      else if (k === 1) o = chance(r, 0.5) ? phone(r) : pen(r);
      else if (k === 2) o = notebook(r);
      else if (k === 3) o = chance(r, 0.5) ? die(r) : token(r);
      else { o = makeHand(r, { arm: true }); o.rotation.x = -Math.PI / 2 + rr(r, -0.3, 0.3); }
      o.position.x = rr(r, -halfX * 0.7, halfX * 0.7);
      o.position.z = rr(r, -halfZ * 0.7, halfZ * 0.7);
      o.rotateY?.(r() * 6.28);
      scene.add(o); placed.push({ x: o.position.x, z: o.position.z, hw: 0.08, hz: 0.1 });
    }
    // an empty binder page, sometimes: the hardest negative there is
    if (chance(r, 0.35)) {
      const gapX = 4 * MM, gapZ = 4 * MM;
      const pg = binderPage(r, scene, 0.0005);
      binderPockets(r, scene, 0.0026, gapX, gapZ, pg, transparent,
        chance(r, 0.30) ? [...Array(9).keys()] : []);
    }
    for (let i = 0; i < ri(r, 0, 5); i++) {
      const d = die(r); d.position.x = rr(r, -halfX, halfX); d.position.z = rr(r, -halfZ, halfZ); scene.add(d);
    }
    const pitch = THREE.MathUtils.degToRad(rr(r, -20, 20)), yaw = THREE.MathUtils.degToRad(rr(r, -20, 20));
    camera.position.set(Math.sin(yaw) * h * 0.4, h, Math.sin(pitch) * h * 0.4 + 0.001);
    camera.up.set(0, 0, -1);
    camera.lookAt(0, 0, 0);
    camera.rotateZ(rr(r, -0.25, 0.25));
    addLights(scene, r, Math.max(halfX, halfZ), false);
  }

  camera.updateProjectionMatrix();
  return { scene, camera, cards, transparent, hard, overlay, variant, fullCardsOnly };
}

// ---------- id pass ----------
// Every opaque mesh takes part: cards get their instance id in the red channel,
// everything else (table, hands, piles, props, walls) renders as id 0 while
// still writing depth, so a finger over a card corner really does occlude it.
// Only genuinely see-through geometry (sleeve fronts, binder pockets) is hidden.
const idScale = 0.5;
function idPass(b: Built, W: number, H: number) {
  const w = Math.round(W * idScale), h = Math.round(H * idScale);
  const rt = new THREE.WebGLRenderTarget(w, h, { colorSpace: THREE.NoColorSpace });
  const saved: [THREE.Mesh, THREE.Material | THREE.Material[]][] = [];
  const hidden: THREE.Object3D[] = [];
  const zero = new THREE.MeshBasicMaterial({ toneMapped: false, transparent: false, depthWrite: true });
  zero.color.setRGB(0, 0, 0, THREE.LinearSRGBColorSpace);
  const cardMeshes = new Set<THREE.Mesh>();
  for (const c of b.cards) {
    c.group.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!(m as any).isMesh || !(m as any).userData.cardMesh) return;
      cardMeshes.add(m);
      saved.push([m, m.material]);
      const idm = new THREE.MeshBasicMaterial({ toneMapped: false });
      idm.color.setRGB(c.id / 255, 0, 0, THREE.LinearSRGBColorSpace);
      m.material = idm;
    });
  }
  b.scene.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!(m as any).isMesh) return;
    if ((m as any).userData.clear) { if (m.visible) { hidden.push(m); m.visible = false; } return; }
    if (cardMeshes.has(m)) return;
    // everything else -- table, mat, piles, props, walls, hands, fingertips
    // parented to a card -- is an opaque depth-writing id 0 occluder
    saved.push([m, m.material]);
    m.material = zero;
  });
  for (const o of b.transparent) if (o.visible) { hidden.push(o); o.visible = false; }

  const oldBg = b.scene.background, oldEnv = b.scene.environment, oldTM = renderer.toneMapping;
  b.scene.background = new THREE.Color(0, 0, 0); b.scene.environment = null;
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.shadowMap.enabled = false;
  renderer.setRenderTarget(rt);
  renderer.render(b.scene, b.camera);
  const buf = new Uint8Array(w * h * 4);
  renderer.readRenderTargetPixels(rt, 0, 0, w, h, buf);
  renderer.setRenderTarget(null);
  renderer.shadowMap.enabled = true;
  renderer.toneMapping = oldTM; b.scene.background = oldBg; b.scene.environment = oldEnv;
  for (const [m, mat] of saved) { if (m.material !== zero) retiringMaterials.add(m.material as THREE.Material); m.material = mat; }
  retiringMaterials.add(zero);
  for (const o of hidden) o.visible = true;
  rt.dispose();
  // buf is bottom-up; flip into an id map
  const ids = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) ids[(h - 1 - y) * w + x] = buf[(y * w + x) * 4];
  return { ids, w, h };
}

// ---------- mask -> polygon ----------
/**
 * Trace the boundary of the LARGEST 4-connected component of `id`. A card split
 * by an occluder (a finger across the middle) leaves several blobs, and tracing
 * whichever one happens to come first in scan order gives a polygon for a
 * fragment while reporting the whole card's pixel count.
 */
function tracePolygon(ids: Uint8Array, w: number, h: number, id: number) {
  const seen = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  let best = -1, bestCount = 0, total = 0;
  for (let i = 0; i < w * h; i++) {
    if (ids[i] !== id) continue;
    total++;
    if (seen[i]) continue;
    let sp = 0, n = 0;
    stack[sp++] = i; seen[i] = 1;
    while (sp) {
      const q = stack[--sp]; n++;
      const qx = q % w, qy = (q - qx) / w;
      if (qx > 0 && ids[q - 1] === id && !seen[q - 1]) { seen[q - 1] = 1; stack[sp++] = q - 1; }
      if (qx < w - 1 && ids[q + 1] === id && !seen[q + 1]) { seen[q + 1] = 1; stack[sp++] = q + 1; }
      if (qy > 0 && ids[q - w] === id && !seen[q - w]) { seen[q - w] = 1; stack[sp++] = q - w; }
      if (qy < h - 1 && ids[q + w] === id && !seen[q + w]) { seen[q + w] = 1; stack[sp++] = q + w; }
    }
    if (n > bestCount) { bestCount = n; best = i; }
  }
  if (!total || best < 0) return null;
  // re-flood the winning component into its own mask, then trace that
  const comp = new Uint8Array(w * h);
  let sp = 0; stack[sp++] = best; comp[best] = 1;
  while (sp) {
    const q = stack[--sp];
    const qx = q % w, qy = (q - qx) / w;
    if (qx > 0 && ids[q - 1] === id && !comp[q - 1]) { comp[q - 1] = 1; stack[sp++] = q - 1; }
    if (qx < w - 1 && ids[q + 1] === id && !comp[q + 1]) { comp[q + 1] = 1; stack[sp++] = q + 1; }
    if (qy > 0 && ids[q - w] === id && !comp[q - w]) { comp[q - w] = 1; stack[sp++] = q - w; }
    if (qy < h - 1 && ids[q + w] === id && !comp[q + w]) { comp[q + w] = 1; stack[sp++] = q + w; }
  }
  let sx = -1, sy = -1, count = 0, minx = w, miny = h, maxx = -1, maxy = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (comp[y * w + x]) {
      count++;
      if (x < minx) minx = x; if (x > maxx) maxx = x;
      if (y < miny) miny = y; if (y > maxy) maxy = y;
      if (sy < 0) { sx = x; sy = y; }
    }
  }
  const at = (x: number, y: number) => x >= 0 && y >= 0 && x < w && y < h && comp[y * w + x] === 1;
  const d8 = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
  const pts: [number, number][] = [];
  let cx = sx, cy = sy, dir = 6, guard = 0;
  do {
    pts.push([cx, cy]);
    let found = false;
    for (let k = 0; k < 8; k++) {
      const nd = (dir + 6 + k) % 8;
      const nx = cx + d8[nd][0], ny = cy + d8[nd][1];
      if (at(nx, ny)) { cx = nx; cy = ny; dir = nd; found = true; break; }
    }
    if (!found) break;
    guard++;
  } while (!(cx === sx && cy === sy) && guard < 40000);
  return { pts, count, total, bbox: [minx, miny, maxx, maxy] as [number, number, number, number] };
}

/** Andrew's monotone chain: the convex hull of the traced contour, which holds
 *  every extreme pixel of the instance, so it is the hull of the mask itself. */
function convexHull(pts: [number, number][]): [number, number][] {
  const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cross = (o: number[], a: number[], b: number[]) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo: [number, number][] = [], hi: [number, number][] = [];
  for (const q of p) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
  for (let i = p.length - 1; i >= 0; i--) {
    const q = p[i];
    while (hi.length >= 2 && cross(hi[hi.length - 2], hi[hi.length - 1], q) <= 0) hi.pop();
    hi.push(q);
  }
  lo.pop(); hi.pop();
  return lo.concat(hi);
}

/**
 * Minimum-area enclosing rectangle by rotating calipers: the optimal rectangle
 * is flush with one hull edge, so trying every edge as the axis is exact.
 * Returns the 4 corners in consistent winding.
 */
function minAreaRect(hull: [number, number][]): [number, number][] | null {
  if (hull.length < 3) return null;
  let bestArea = Infinity, best: number[] | null = null;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    let ex = b[0] - a[0], ey = b[1] - a[1];
    const l = Math.hypot(ex, ey);
    if (l < 1e-9) continue;
    ex /= l; ey /= l;
    let mnu = Infinity, mxu = -Infinity, mnv = Infinity, mxv = -Infinity;
    for (const q of hull) {
      const u = q[0] * ex + q[1] * ey, v = -q[0] * ey + q[1] * ex;
      if (u < mnu) mnu = u; if (u > mxu) mxu = u;
      if (v < mnv) mnv = v; if (v > mxv) mxv = v;
    }
    const area = (mxu - mnu) * (mxv - mnv);
    if (area < bestArea) { bestArea = area; best = [ex, ey, mnu, mxu, mnv, mxv]; }
  }
  if (!best) return null;
  const [ex, ey, mnu, mxu, mnv, mxv] = best;
  const P = (u: number, v: number) => [u * ex - v * ey, u * ey + v * ex] as [number, number];
  return [P(mnu, mnv), P(mxu, mnv), P(mxu, mxv), P(mnu, mxv)];
}

/**
 * Rotate/reflect a rectangle's corner list onto the one of its 8 orderings
 * closest to `ref` (the card's own TL,TR,BR,BL quad), so every exported OBB
 * starts at the same physical corner of the card instead of wherever the
 * calipers happened to begin.
 */
function orderLike(rect: [number, number][], ref: [number, number][]): [number, number][] {
  let best = rect, bestD = Infinity;
  for (const w of [rect, [rect[0], rect[3], rect[2], rect[1]] as [number, number][]]) {
    for (let s = 0; s < 4; s++) {
      const cand = [0, 1, 2, 3].map((i) => w[(i + s) % 4]) as [number, number][];
      let d = 0;
      for (let i = 0; i < 4; i++) d += (cand[i][0] - ref[i][0]) ** 2 + (cand[i][1] - ref[i][1]) ** 2;
      if (d < bestD) { bestD = d; best = cand; }
    }
  }
  return best;
}

/** Convex polygon clipped to [0,w]x[0,h] (Sutherland-Hodgman). */
function clipPoly(quad: [number, number][], w: number, h: number) {
  let poly = quad.map(([x, y]) => [x, y] as [number, number]);
  const planes: [number, number, number][] = [[1, 0, 0], [-1, 0, w], [0, 1, 0], [0, -1, h]]; // ax+by+c >= 0
  for (const [a, bb, cc] of planes) {
    const next: [number, number][] = [];
    for (let i = 0; i < poly.length; i++) {
      const p = poly[i], q = poly[(i + 1) % poly.length];
      const dp0 = a * p[0] + bb * p[1] + cc, dq = a * q[0] + bb * q[1] + cc;
      if (dp0 >= 0) next.push(p);
      if ((dp0 >= 0) !== (dq >= 0)) {
        const t = dp0 / (dp0 - dq);
        next.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t]);
      }
    }
    poly = next;
    if (!poly.length) return poly;
  }
  return poly;
}
function polyArea(poly: [number, number][]) {
  let s = 0;
  for (let i = 0; i < poly.length; i++) { const p = poly[i], q = poly[(i + 1) % poly.length]; s += p[0] * q[1] - q[0] * p[1]; }
  return Math.abs(s) / 2;
}

function dp(pts: [number, number][], eps: number): [number, number][] {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length); keep[0] = 1; keep[pts.length - 1] = 1;
  const stack: [number, number][] = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    let best = -1, bd = eps;
    const [ax, ay] = pts[a], [bx, by] = pts[b];
    const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy) || 1;
    for (let i = a + 1; i < b; i++) {
      const d = Math.abs((pts[i][0] - ax) * dy - (pts[i][1] - ay) * dx) / len;
      if (d > bd) { bd = d; best = i; }
    }
    if (best > 0) { keep[best] = 1; stack.push([a, best], [best, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}

// ---------- degradation ----------
function degrade(r: () => number, src: HTMLCanvasElement, W: number, H: number, hard: boolean) {
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const x = c.getContext('2d')!;
  if (hard) x.filter = `blur(${rr(r, 1.6, 4.5).toFixed(2)}px)`;
  else if (chance(r, 0.3)) x.filter = `blur(${rr(r, 0.2, 1.0).toFixed(2)}px)`;
  x.drawImage(src, 0, 0, W, H);
  x.filter = 'none';
  if (hard || chance(r, 0.5)) {
    const im = x.getImageData(0, 0, W, H), amp = hard ? rr(r, 14, 34) : rr(r, 4, 16);
    for (let i = 0; i < im.data.length; i += 4) {
      const n = (r() - 0.5) * amp;
      im.data[i] += n; im.data[i + 1] += n; im.data[i + 2] += n;
    }
    x.putImageData(im, 0, 0);
  }
  return { canvas: c, quality: hard ? rr(r, 0.40, 0.65) : rr(r, 0.70, 0.92) };
}

const b64 = (d: string) => d.slice(d.indexOf(',') + 1);

/**
 * A card back drawn from nothing, for when assets/card-back.jpg is absent.
 *
 * Every face-down card, deck stack, discard pile and held fan wears this one
 * texture, so a missing file used to fail EVERY sample -- a fresh clone could
 * not render at all, and the doctor called it a warning. It is a warning now
 * for real.
 *
 * Deliberately generic: concentric rounded frames, a lattice and a rosette in
 * muted ink on a dark ground. No real game's back is reproduced here, and none
 * should be -- backs are never labelled (LABEL_BACKS is false), so what this
 * teaches the detector is "a card-shaped thing that is not a card face", which
 * a plausible pattern conveys as well as a real one. Drop a real card-back.jpg
 * into assets/ when you want the renders to look like your target footage.
 */
function proceduralBackTexture(): THREE.Texture {
  const W = 512, H = 716;                       // 63x88 mm at ~8 px/mm
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const g = c.getContext('2d')!;
  g.fillStyle = '#1b2233'; g.fillRect(0, 0, W, H);

  const frame = (inset: number, stroke: string, width: number) => {
    const r = 28;
    g.strokeStyle = stroke; g.lineWidth = width;
    g.beginPath();
    g.moveTo(inset + r, inset);
    g.arcTo(W - inset, inset, W - inset, H - inset, r);
    g.arcTo(W - inset, H - inset, inset, H - inset, r);
    g.arcTo(inset, H - inset, inset, inset, r);
    g.arcTo(inset, inset, W - inset, inset, r);
    g.closePath(); g.stroke();
  };
  frame(16, '#c8a24a', 6);
  frame(34, '#7b8aa8', 2);

  // Lattice inside the inner frame.
  g.save();
  g.beginPath(); g.rect(40, 40, W - 80, H - 80); g.clip();
  g.strokeStyle = 'rgba(123,138,168,0.22)'; g.lineWidth = 2;
  for (let d = -H; d < W + H; d += 26) {
    g.beginPath(); g.moveTo(d, 0); g.lineTo(d + H, H); g.stroke();
    g.beginPath(); g.moveTo(d, H); g.lineTo(d + H, 0); g.stroke();
  }
  g.restore();

  // Centre rosette: two rings of petals plus a disc.
  const cx = W / 2, cy = H / 2;
  for (const [radius, petals, size, fill] of
       [[132, 12, 30, 'rgba(200,162,74,0.38)'], [82, 8, 24, 'rgba(200,162,74,0.55)']] as const) {
    for (let i = 0; i < petals; i++) {
      const a = (i / petals) * Math.PI * 2;
      g.save();
      g.translate(cx + Math.cos(a) * radius, cy + Math.sin(a) * radius);
      g.rotate(a);
      g.fillStyle = fill;
      g.beginPath(); g.ellipse(0, 0, size, size * 0.42, 0, 0, Math.PI * 2); g.fill();
      g.restore();
    }
  }
  g.fillStyle = '#c8a24a';
  g.beginPath(); g.arc(cx, cy, 40, 0, Math.PI * 2); g.fill();
  g.fillStyle = '#1b2233';
  g.beginPath(); g.arc(cx, cy, 26, 0, Math.PI * 2); g.fill();

  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

// ---------- main entry ----------
async function renderOnce(spec: SampleSpec, seed: number, lastChance: boolean) {
  await handsReady;
  const r = mulberry32(seed);
  const W = spec.width, H = spec.height;
  // A back that will not load must not take the whole sample down with it: it
  // is one texture on unlabelled geometry, and the alternative is a repo that
  // cannot render until someone supplies a file.
  if (!backTexByUrl.has(spec.backUrl)) {
    let t: THREE.Texture;
    try {
      t = await loadTex(spec.backUrl);
    } catch {
      t = proceduralBackTexture();
    }
    backTexByUrl.set(spec.backUrl, t);
  }
  backTex = backTexByUrl.get(spec.backUrl)!;
  const b = await build(spec, r);
  renderer.setSize(W, H, false);
  renderer.toneMappingExposure = b.hard ? rr(r, 0.35, 0.8) : rr(r, 0.65, 1.0);
  renderer.render(b.scene, b.camera);
  const shot = document.createElement('canvas'); shot.width = W; shot.height = H;
  const shotContext = shot.getContext('2d')!;
  shotContext.drawImage(renderer.domElement, 0, 0);
  // The broadcast graphics are composited before degradation, so they pick up
  // the same blur, noise and JPEG the camera feed under them does.
  if (b.overlay) b.overlay.paint(shotContext);

  const out: any[] = [];
  let dropped = 0, badDrop = 0, ignoredTruncated = 0;
  // Cards deliberately left unlabelled (a binder close-up's cropped neighbours),
  // as frame-clipped boxes [x0, y0, x1, y1]: a scorer must not call a
  // detection there a false positive.
  const ignore: number[][] = [];
  if (b.cards.length) {
    const { ids, w: iw, h: ih } = idPass(b, W, H);
    // Anything an opaque overlay panel covers is gone from the camera feed, so
    // it is gone from the id map too: a table card half under a band clips to
    // what is actually visible, and one wholly under a band is simply dropped.
    if (b.overlay) {
      for (const [mx, my, mw, mh] of b.overlay.masks) {
        const x0 = Math.max(0, Math.floor(mx * idScale)), x1 = Math.min(iw, Math.ceil((mx + mw) * idScale));
        const y0 = Math.max(0, Math.floor(my * idScale)), y1 = Math.min(ih, Math.ceil((my + mh) * idScale));
        for (let y = y0; y < y1; y++) ids.fill(0, y * iw + x0, y * iw + x1);
      }
    }
    b.camera.updateMatrixWorld(true);
    // Keypoint convention: TL, TR, BR, BL of the *visible* card surface.
    // A face-up card uses the printed front quad. A face-down card uses the
    // card back as its own quad, with the same TL,TR,BR,BL order read off the
    // back as it faces the camera -- i.e. the mirrored corner set at z=-CT/2.
    // The printed face is never labelled visible when it points away, and the
    // model always learns "top-left of whatever surface I can see".
    const zf = CT / 2 + 1e-5, zb = -CT / 2 - 1e-5;
    const frontLocal = [
      new THREE.Vector3(-CW / 2, CH / 2, zf), new THREE.Vector3(CW / 2, CH / 2, zf),
      new THREE.Vector3(CW / 2, -CH / 2, zf), new THREE.Vector3(-CW / 2, -CH / 2, zf),
    ];
    const backLocal = [
      new THREE.Vector3(CW / 2, CH / 2, zb), new THREE.Vector3(-CW / 2, CH / 2, zb),
      new THREE.Vector3(-CW / 2, -CH / 2, zb), new THREE.Vector3(CW / 2, -CH / 2, zb),
    ];
    for (const c of b.cards) {
      if (!c.id) continue;                       // face-down: an id-0 occluder, never a label
      c.group.updateMatrixWorld(true);
      const local = c.isBack ? backLocal : frontLocal;
      const corners = local.map((v) => {
        const p = v.clone().applyMatrix4(c.group.matrixWorld).project(b.camera);
        return [p.x * 0.5 + 0.5, 1 - (p.y * 0.5 + 0.5), p.z] as [number, number, number];
      });
      // This intentional binder-only exclusion must happen before badDrop:
      // otherwise the resampler would keep trying to label the cropped context.
      if (b.fullCardsOnly && corners.some(([u, v, z]) => u < 0 || u > 1 || v < 0 || v > 1 || z < -1 || z > 1)) {
        ignoredTruncated++;
        const us = corners.map(([u]) => clamp01(u)), vs = corners.map(([, v]) => clamp01(v));
        ignore.push([Math.min(...us), Math.min(...vs), Math.max(...us), Math.max(...vs)]);
        continue;
      }
      const tr = tracePolygon(ids, iw, ih, c.id);
      if (!tr || tr.count < 150 * idScale * idScale) {
        dropped++; if (tr && !c.soft && tr.total >= 300 * idScale * idScale) badDrop++;
        continue;
      }
      const px = corners.map(([u, v]) => [u * iw, v * ih] as [number, number]);
      // Occlusion test compares visible pixels against the part of the quad
      // that is actually inside the frame -- comparing against the whole quad
      // would drop a half-out-of-frame card that is completely unoccluded, and
      // an unlabelled visible card is the worst thing this file can emit.
      const cq = clipPoly(px, iw, ih);
      const area = polyArea(cq);
      if (area > 4 && tr.count / area < 0.15) {
        dropped++; if (!c.soft && tr.total >= 300 * idScale * idScale) badDrop++;
        continue;
      }
      const poly = dp(tr.pts, 1.5 * idScale).map(([x, y]) => [clamp01(x / iw), clamp01(y / ih)] as [number, number]);
      if (poly.length < 3 || !cq.length) { dropped++; continue; }
      // card width in source pixels: mean of the two "horizontal" quad edges
      const edge = (a: number, bb: number) => Math.hypot((corners[a][0] - corners[bb][0]) * W, (corners[a][1] - corners[bb][1]) * H);
      const wpx = (edge(0, 1) + edge(3, 2)) / 2;
      // A card has a 3mm corner radius, so the *sharp* quad corner is never
      // inside the mask. Probe a short way along the diagonal towards the quad
      // centre instead, scaled by the card's on-screen size -- a fixed few-pixel
      // window marks every corner of every large card "occluded".
      const qcx = (px[0][0] + px[1][0] + px[2][0] + px[3][0]) / 4;
      const qcy = (px[0][1] + px[1][1] + px[2][1] + px[3][1]) / 4;
      const inset = Math.max(1.5, (CR / CW) * wpx * idScale * 1.6);
      const kp = px.map(([x, y], i) => {
        const [u, v, z] = corners[i];
        // v=0 (unlabelled) when the corner is outside the frame or behind the
        // camera; v=1 when in frame but hidden; v=2 when actually visible.
        if (u < 0 || u > 1 || v < 0 || v > 1 || z > 1) return [0, 0, 0];
        const dx0 = qcx - x, dy0 = qcy - y, dl = Math.hypot(dx0, dy0) || 1;
        const xi = Math.round(x + (dx0 / dl) * inset), yi = Math.round(y + (dy0 / dl) * inset);
        let hit = false;
        for (let dy = -2; dy <= 2 && !hit; dy++) for (let dx = -2; dx <= 2; dx++) {
          const nx = xi + dx, ny = yi + dy;
          if (nx >= 0 && ny >= 0 && nx < iw && ny < ih && ids[ny * iw + nx] === c.id) { hit = true; break; }
        }
        return [clamp01(u), clamp01(v), hit ? 2 : 1];
      });
      // Detection box = AABB of the frame-clipped FULL quad, so an occluded
      // card keeps a whole-card box consistent with its whole-card keypoints.
      // The visible-pixel bbox is kept in meta for analysis only.
      let qx0 = 1e9, qy0 = 1e9, qx1 = -1e9, qy1 = -1e9;
      for (const [x, y] of cq) { qx0 = Math.min(qx0, x); qx1 = Math.max(qx1, x); qy0 = Math.min(qy0, y); qy1 = Math.max(qy1, y); }
      const bx = clamp01((qx0 + qx1) / 2 / iw), by = clamp01((qy0 + qy1) / 2 / ih);
      const bw = clamp01((qx1 - qx0) / iw), bh = clamp01((qy1 - qy0) / ih);
      const [mnx, mny, mxx, mxy] = tr.bbox;
      // Slivers are technically correct and useless to train on.
      if ((mxx - mnx + 1) / idScale < 8 || (mxy - mny + 1) / idScale < 8) { dropped++; continue; }
      // OBB = the min-area rectangle of what is actually VISIBLE (the hull of
      // this instance's id pixels), ordered onto the card's own corner order.
      // The full quad is kept in meta: it is the right thing for a pose head
      // and the wrong thing for an oriented box, which must not claim pixels
      // a finger or a neighbouring card is covering.
      const hull = convexHull(tr.pts);
      const rect = minAreaRect(hull);
      const obb = (rect ? orderLike(rect, px) : px).map(([x, y]) => [clamp01(x / iw), clamp01(y / ih)] as [number, number]);
      out.push({
        // cardId is the art assigned to this instance -- the free ground truth
        // for a recognition test: rectify `quad`, hash it, look it up, compare.
        // Two filters are not optional for that. `faceDown` cards wear this art
        // on a face the camera cannot see. And an instance whose visible
        // fraction (visPx over the full quad's area) is small is clipped by the
        // frame or occluded, so no whole-card hash can identify it however
        // good the detector is -- a `single` close-up at 20% visible is a
        // legible corner of a card and nothing more.
        id: c.id, cardId: c.cardId, faceDown: c.isBack, poly, kp,
        bbox: [bx, by, bw, bh],
        visBbox: [clamp01((mnx + mxx + 1) / 2 / iw), clamp01((mny + mxy + 1) / 2 / ih),
                  clamp01((mxx - mnx + 1) / iw), clamp01((mxy - mny + 1) / ih)],
        obb,
        // NOT clamped to the frame. `quad` is the card's true four corners,
        // which is the only thing a rectifier or a corner-error metric can be
        // scored against; clamping moved an off-frame corner onto the frame
        // border and produced a quad that was not the card at all -- a `single`
        // close-up 1446 px wide inside a 720 px frame came out as
        // [[0,0],[1,0],[1,.45],[.25,.52]], which warps to garbage and silently
        // reported visFrac 1.00. Consumers that want frame-clipped geometry
        // have `bbox`, `visBbox` and `obb`; `visPx` over this quad's true area
        // is what makes visFrac honest for a card that overflows the frame.
        // The pose LABELS are unaffected -- `kp` above already returns the
        // (0,0,0) unlabelled sentinel for any corner outside the frame.
        quad: corners.map(([x, y]) => [x, y]),
        visPx: Math.round(tr.count / (idScale * idScale)),
        wpx: Math.round(wpx * 10) / 10,
      });
    }
  }

  // A card image printed inside a broadcast panel is a face-up printed card, so
  // it is labelled like any other -- drawn last, over everything, all four
  // corners visible by construction.
  if (b.overlay) {
    for (const oc of b.overlay.cards) {
      const co = Math.cos(oc.rot), si = Math.sin(oc.rot);
      const at = (dx: number, dy: number): [number, number] =>
        [clamp01((oc.x + dx * co - dy * si) / W), clamp01((oc.y + dx * si + dy * co) / H)];
      const q: [number, number][] = [
        at(-oc.w / 2, -oc.h / 2), at(oc.w / 2, -oc.h / 2), at(oc.w / 2, oc.h / 2), at(-oc.w / 2, oc.h / 2),
      ];
      const xs = q.map((v) => v[0]), ys = q.map((v) => v[1]);
      const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
      const box = [(x0 + x1) / 2, (y0 + y1) / 2, x1 - x0, y1 - y0] as number[];
      out.push({
        id: 0, cardId: oc.cardId, faceDown: false, overlay: true,
        poly: q, kp: q.map(([x, y]) => [x, y, 2]),
        bbox: box, visBbox: box, obb: q, quad: q,
        visPx: Math.round(oc.w * oc.h), wpx: Math.round(oc.w * 10) / 10,
      });
    }
  }

  // Teardown of one attempt's disposable geometry/materials.
  const cachedGeo = CACHED_GEO();
  const teardown = () => {
    // High-resolution mat maps belong to this sample; Material.dispose alone
    // leaves their GPU allocations alive through every new demo batch.
    const sharedTextures = new Set([...texCache.values(), ...backTexByUrl.values(), edgeTex, wearTex, envRT.texture]);
    const disposedTextures = new Set<THREE.Texture>();
    b.scene.traverse((o) => {
      // Shadow render targets are owned by the light, not by mesh materials.
      // Reclaim each 2048px map on rejected attempts too, before the next scene.
      if ((o as THREE.Light).isLight) (o as THREE.DirectionalLight).shadow?.dispose();
      const m = o as THREE.Mesh;
      if (!(m as any).isMesh) return;
      if (!cachedGeo.includes(m.geometry)) m.geometry.dispose();
      const mm = m.material as any;
      (Array.isArray(mm) ? mm : [mm]).forEach((x: any) => {
        for (const value of Object.values(x)) {
          const t = value as THREE.Texture;
          if (t?.isTexture && !sharedTextures.has(t) && !disposedTextures.has(t)) {
            t.dispose(); disposedTextures.add(t);
          }
        }
        retiringMaterials.add(x);
      });
    });
    for (const material of previousMaterials) material.dispose();
    previousMaterials = retiringMaterials;
    retiringMaterials = new Set();
  };
  // A card with real visible pixels that no rule would label is a false
  // negative -- poison for a detector. Throw the frame away and re-sample.
  if (badDrop && !lastChance) { teardown(); return { reject: true as const, badDrop }; }

  const { canvas: fin, quality } = degrade(r, shot, W, H, b.hard);
  const jpeg = b64(fin.toDataURL('image/jpeg', quality));
  let preview: string | null = null;
  if (spec.preview) {
    const pc = document.createElement('canvas'); pc.width = W; pc.height = H;
    const g = pc.getContext('2d')!;
    g.drawImage(fin, 0, 0);
    for (const a of out) {
      g.strokeStyle = '#ff00cc'; g.lineWidth = 1; g.beginPath();
      a.obb.forEach(([x, y]: number[], i: number) => i ? g.lineTo(x * W, y * H) : g.moveTo(x * W, y * H));
      g.closePath(); g.stroke();
      g.strokeStyle = a.faceDown ? '#00ccff' : '#00ff66'; g.lineWidth = 2; g.beginPath();
      a.poly.forEach(([x, y]: number[], i: number) => i ? g.lineTo(x * W, y * H) : g.moveTo(x * W, y * H));
      g.closePath(); g.stroke();
      a.kp.forEach((k: number[], i: number) => {
        if (k[2] === 0) return;
        g.fillStyle = k[2] === 2 ? '#ff2d55' : '#ffcc00';
        g.beginPath(); g.arc(k[0] * W, k[1] * H, 6, 0, 6.28); g.fill();
        g.fillStyle = '#000'; g.font = 'bold 10px sans-serif'; g.fillText(String(i + 1), k[0] * W - 3, k[1] * H + 3);
      });
    }
    if (!out.length) {
      g.strokeStyle = '#ff8800'; g.lineWidth = 6; g.strokeRect(3, 3, W - 6, H - 6);
    }
    preview = b64(pc.toDataURL('image/jpeg', 0.85));
  }
  teardown();
  if (b.scene.background && (b.scene.background as any).isTexture) (b.scene.background as any).dispose?.();
  return {
    reject: false as const, jpeg, preview, dropped, badDrop,
    ann: { scenario: spec.scenario, variant: b.variant, labelPolicy: b.fullCardsOnly ? 'fully-framed-faces' : 'visible-faces', ignoredTruncated, ignore, width: W, height: H, gpu: gpuString, cards: out },
  };
}

/**
 * Render a sample, re-sampling the whole scene (seed + 1e6 per attempt) if it
 * would have left a visibly-present card unlabelled. The last attempt is
 * accepted regardless so a pathological scene cannot loop forever.
 */
export async function renderSample(spec: SampleSpec) {
  const MAX = 3;
  let resamples = 0;
  for (let attempt = 0; ; attempt++) {
    const seed = (spec.seed + attempt * 1000000) >>> 0;
    const before = glErrors;
    const res = await renderOnce(spec, seed, attempt >= MAX - 1);
    if (!res.reject) return { ...res, resamples, gl: { ...glHealth(), sampleGlErrors: glErrors - before } };
    resamples++;
  }
}

// ---------- contact sheets ----------
const sheetTiles: { img: string; cap: string }[] = [];
export function addTile(img: string, cap: string) { sheetTiles.push({ img, cap }); }
export function tileCount() { return sheetTiles.length; }
export function sheetPages(per = 16) { return Math.max(1, Math.ceil(sheetTiles.length / per)); }

export async function contactSheet(page = 0, per = 16) {
  const tiles = sheetTiles.slice(page * per, page * per + per);
  const cols = 4, tw = 480, th = 340, rows = Math.max(1, Math.ceil(tiles.length / cols));
  const c = document.createElement('canvas'); c.width = cols * tw; c.height = rows * th;
  const g = c.getContext('2d')!;
  g.fillStyle = '#111'; g.fillRect(0, 0, c.width, c.height);
  for (let i = 0; i < tiles.length; i++) {
    const im = new Image(); im.src = 'data:image/jpeg;base64,' + tiles[i].img;
    await im.decode();
    const x = (i % cols) * tw, y = Math.floor(i / cols) * th;
    const s = Math.min(tw / im.width, (th - 26) / im.height);
    g.drawImage(im, x + (tw - im.width * s) / 2, y + 26, im.width * s, im.height * s);
    g.fillStyle = '#fff'; g.font = '14px monospace'; g.fillText(tiles[i].cap, x + 8, y + 18);
  }
  return b64(c.toDataURL('image/jpeg', 0.85));
}

export function gpu() { return gpuString; }

initRenderer(); initGeo(); initCardTex();
(window as any).CS = { renderSample, addTile, contactSheet, tileCount, sheetPages, gpu, glHealth, __loseContextForTest };
