// A real hand for the close-up scenes: the WebXR generic hand (models/generic-hand,
// MIT), a sculpted skinned mesh over the 25 hand joints, posed per sample.
//
// The procedural hands in hands.ts are lofted tubes; at webcam distance, where
// the hand is as big as the card, they read as a mannequin. This one is posed by
// flexing its joints, and the card is then fitted to the posed hand rather than
// the hand to the card: every posed vertex is measured, the card plane goes just
// in front of whatever the card rests on, and only the thumb may come round to
// the face. A finger can therefore never poke through a card, which with id-0
// occluders would punch a skin-coloured hole in the label.
//
// Hand frame (after normalisation): wrist at the origin, fingers along +Y, palm
// facing +Z, for both hands. A card frame: centred, face +Z, Y up its long side.
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import * as SkeletonUtils from 'three/examples/jsm/utils/SkeletonUtils.js';
// Bundled by build.ts with the base64 loader: the page needs no extra route.
import rightGlb from '../../models/generic-hand/right.glb';
import leftGlb from '../../models/generic-hand/left.glb';
import { rr, pick, chance } from '../scenarios';

type RNG = () => number;
type Side = 'left' | 'right';

const MM = 0.001;
const CW = 63 * MM, CH = 88 * MM;
const FINGERS = ['index', 'middle', 'ring', 'pinky'] as const;
const chain = (f: string) => ['metacarpal', 'phalanx-proximal', 'phalanx-intermediate', 'phalanx-distal', 'tip'].map((s) => `${f}-finger-${s}`);
const THUMB = ['thumb-metacarpal', 'thumb-phalanx-proximal', 'thumb-phalanx-distal', 'thumb-tip'];

interface Template {
  root: THREE.Group;
  /** Wrist cross-section in the hand frame, where the forearm joins. */
  wrist: { cx: number; cz: number; rx: number; rz: number };
}
let templates: Record<Side, Template> | null = null;
/** Why fits fail, for tuning: window.__handStats in a page. */
const stats: Record<string, number> = {};
const why = (k: string) => { stats[k] = (stats[k] ?? 0) + 1; };
(globalThis as any).__handStats = stats;

const SKIN = [0xf0cbb6, 0xe2b79c, 0xd2a283, 0xbc8968, 0x9c6b4b, 0x7a5038, 0x5a3a29, 0x45291d];

function b64(s: string) {
  const bin = atob(s.slice(s.indexOf(',') + 1));
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u.buffer;
}

async function loadTemplate(data: string, side: Side): Promise<Template> {
  const gltf = await new GLTFLoader().parseAsync(b64(data), '');
  const scene = gltf.scene;
  scene.updateMatrixWorld(true);
  const bone = (n: string) => {
    const b = scene.getObjectByName(n);
    if (!b) throw new Error(`generic hand: no joint ${n}`);
    return b;
  };
  // The file lists every joint flat under the armature, so turning a knuckle
  // would not carry the rest of the finger. attach() keeps world transforms, so
  // the bind pose (and the skin's inverse bind matrices) stay valid.
  const wrist = bone('wrist');
  for (const n of [THUMB[0], ...FINGERS.map((f) => chain(f)[0])]) wrist.attach(bone(n));
  for (const c of [THUMB, ...FINGERS.map(chain)]) for (let i = 1; i < c.length; i++) bone(c[i - 1]).attach(bone(c[i]));
  scene.updateMatrixWorld(true);

  const at = (n: string) => bone(n).getWorldPosition(new THREE.Vector3());
  const w = at('wrist');
  const Y = at('middle-finger-phalanx-proximal').sub(w).normalize();
  const across = at('index-finger-phalanx-proximal').sub(at('pinky-finger-phalanx-proximal'));
  // Right palm towards you, fingers up: the index is on your right, so index x
  // fingers is the palm normal; the left hand is its mirror.
  const Z = new THREE.Vector3().crossVectors(across, Y).normalize();
  if (side === 'left') Z.negate();
  const X = new THREE.Vector3().crossVectors(Y, Z).normalize();
  Z.crossVectors(X, Y).normalize();
  scene.applyMatrix4(new THREE.Matrix4().makeBasis(X, Y, Z).setPosition(w).invert());
  const root = new THREE.Group();
  root.add(scene);
  root.updateMatrixWorld(true);

  const mesh = findSkin(root);
  const v = new THREE.Vector3();
  let x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9;
  for (let i = 0; i < mesh.geometry.attributes.position.count; i++) {
    mesh.getVertexPosition(i, v); v.applyMatrix4(mesh.matrixWorld);
    if (v.y < -0.004 || v.y > 0.012) continue;
    x0 = Math.min(x0, v.x); x1 = Math.max(x1, v.x); z0 = Math.min(z0, v.z); z1 = Math.max(z1, v.z);
  }
  return { root, wrist: { cx: (x0 + x1) / 2, cz: (z0 + z1) / 2, rx: (x1 - x0) / 2, rz: (z1 - z0) / 2 } };
}

function findSkin(o: THREE.Object3D) {
  let m: THREE.SkinnedMesh | null = null;
  o.traverse((x) => { if ((x as THREE.SkinnedMesh).isSkinnedMesh) m = x as THREE.SkinnedMesh; });
  if (!m) throw new Error('generic hand: no skinned mesh');
  return m as THREE.SkinnedMesh;
}

/** Resolves once both hands are parsed; a failure leaves the procedural hands in charge. */
export const handsReady: Promise<boolean> = Promise.all([loadTemplate(rightGlb, 'right'), loadTemplate(leftGlb, 'left')])
  .then(([right, left]) => { templates = { right, left }; return true; })
  .catch((e) => { console.warn('rigged hands unavailable, using procedural ones:', e); return false; });

export const riggedHandsLoaded = () => templates !== null;

/** Shared with every clone, so a sample's teardown must leave it alone. */
export function riggedHandGeometries(): THREE.BufferGeometry[] {
  return templates ? [findSkin(templates.right.root).geometry, findSkin(templates.left.root).geometry] : [];
}

function skinMaterial(r: RNG) {
  const base = new THREE.Color(pick(r, SKIN)).multiplyScalar(rr(r, 0.93, 1.05));
  // A little redness, more on lighter skin, the way a palm and knuckles flush.
  base.lerp(new THREE.Color(0xc9614f), rr(r, 0.0, 0.10));
  return new THREE.MeshPhysicalMaterial({
    color: base, roughness: rr(r, 0.52, 0.70), metalness: 0,
    // Sheen at grazing angles and a faint clearcoat: skin's oily top layer
    // over a diffuse body. Cheap stand-ins for subsurface scattering.
    sheen: rr(r, 0.25, 0.45), sheenRoughness: 0.75, sheenColor: base.clone().lerp(new THREE.Color(0xff9a80), 0.5),
    clearcoat: rr(r, 0.04, 0.12), clearcoatRoughness: rr(r, 0.45, 0.7),
  });
}

interface Rig { root: THREE.Group; mesh: THREE.SkinnedMesh; side: Side; bone(n: string): THREE.Object3D; tpl: Template }

function cloneRig(r: RNG, side: Side, mat: THREE.Material): Rig {
  const tpl = templates![side];
  const root = SkeletonUtils.clone(tpl.root) as THREE.Group;
  const mesh = findSkin(root);
  mesh.material = mat;
  mesh.castShadow = true; mesh.receiveShadow = true;
  mesh.frustumCulled = false;                 // a posed skin's box is not its bind box
  const s = rr(r, 0.9, 1.07);                 // hand size, a child's to a large adult's
  root.scale.setScalar(s);
  root.updateMatrixWorld(true);
  return { root, mesh, side, tpl, bone: (n) => root.getObjectByName(n)! };
}

/** Turn a joint about an axis given in the rig's frame (the rig root is unrotated while posing). */
function turn(rig: Rig, name: string, axis: THREE.Vector3, angle: number) {
  const b = rig.bone(name);
  b.updateWorldMatrix(true, false);
  const q = b.getWorldQuaternion(new THREE.Quaternion()).invert();
  b.rotateOnAxis(axis.clone().applyQuaternion(q).normalize(), angle);
  b.updateMatrixWorld(true);
}

const pos = (rig: Rig, n: string) => rig.bone(n).getWorldPosition(new THREE.Vector3());
const Zp = new THREE.Vector3(0, 0, 1);

interface Pose {
  /** Per finger, index to pinky: [knuckle, middle joint, end joint] flexion, radians, + = towards the palm. */
  curl: [number, number, number][];
  spread: number;
  /** Thumb: out of the palm plane (towards +Z), across the palm, and its two joints' curl. */
  thumbOut: number; thumbAcross: number; thumbCurl: [number, number];
}

function applyPose(rig: Rig, p: Pose) {
  const mid = pos(rig, 'middle-finger-phalanx-proximal');
  FINGERS.forEach((f, i) => {
    const c = chain(f);
    const base = pos(rig, c[1]);
    const dir = pos(rig, c[4]).sub(base).normalize();
    // Abduction about the palm normal, away from the middle finger.
    const away = Math.sign(base.x - mid.x);
    if (f !== 'middle') turn(rig, c[1], Zp, -away * p.spread * (f === 'pinky' ? 1.4 : 1));
    const lateral = new THREE.Vector3().crossVectors(dir, Zp).normalize();
    for (let k = 0; k < 3; k++) turn(rig, c[k + 1], lateral, p.curl[i][k]);
  });
  poseThumb(rig, p.thumbOut, p.thumbAcross, p.thumbCurl);
  rig.root.updateMatrixWorld(true);
}

/** Thumb joints back to rest, then posed: the grip search tries many thumbs on one hand. */
function poseThumb(rig: Rig, out: number, acrossAngle: number, curl: [number, number]) {
  const rest = (rig.root.userData.thumbRest ??= THUMB.map((n) => rig.bone(n).quaternion.clone())) as THREE.Quaternion[];
  THUMB.forEach((n, i) => rig.bone(n).quaternion.copy(rest[i]));
  rig.root.updateMatrixWorld(true);
  const mid = pos(rig, 'middle-finger-phalanx-proximal');
  const p = { thumbOut: out, thumbAcross: acrossAngle, thumbCurl: curl };
  const t0 = pos(rig, THUMB[0]);
  const tdir = pos(rig, THUMB[3]).sub(t0).normalize();
  const outAxis = new THREE.Vector3().crossVectors(tdir, Zp).normalize();
  turn(rig, THUMB[0], outAxis, p.thumbOut);
  turn(rig, THUMB[0], Zp, Math.sign(t0.x - mid.x) * p.thumbAcross * -1);
  const d2 = pos(rig, THUMB[3]).sub(pos(rig, THUMB[1])).normalize();
  const curlAxis = new THREE.Vector3().crossVectors(d2, Zp).normalize();
  turn(rig, THUMB[1], curlAxis, p.thumbCurl[0]);
  turn(rig, THUMB[2], curlAxis, p.thumbCurl[1]);
  rig.root.updateMatrixWorld(true);
}

/** Posed vertex positions in the rig's frame, and which of them belong to the thumb. */
function posedVertices(rig: Rig) {
  const g = rig.mesh.geometry;
  const n = g.attributes.position.count;
  const skinIdx = g.attributes.skinIndex, skinW = g.attributes.skinWeight;
  const thumbBones = new Set(rig.mesh.skeleton.bones.flatMap((b, i) => (b.name.startsWith('thumb') ? [i] : [])));
  const pts: THREE.Vector3[] = [], thumb: boolean[] = [];
  for (let i = 0; i < n; i++) {
    const v = new THREE.Vector3();
    rig.mesh.getVertexPosition(i, v); v.applyMatrix4(rig.mesh.matrixWorld);
    pts.push(v);
    let best = 0, bi = -1;
    for (let k = 0; k < 4; k++) { const w = skinW.getComponent(i, k); if (w > best) { best = w; bi = skinIdx.getComponent(i, k); } }
    thumb.push(thumbBones.has(bi));
  }
  return { pts, thumb };
}

/** A forearm out of the wrist, along -Y, and sometimes a sleeve over it. */
function forearm(r: RNG, rig: Rig, mat: THREE.Material) {
  const g = new THREE.Group();
  const { cx, cz, rx, rz } = rig.tpl.wrist;
  const len = rr(r, 0.22, 0.30);
  const sides = 28, rings = 18, P: number[] = [], I: number[] = [];
  for (let i = 0; i <= rings; i++) {
    const t = i / rings;
    // The joint ring sits inside the hand's own wrist so no seam shows.
    const y = 0.008 - t * len;
    const grow = 1 + 0.42 * Math.sin(Math.min(1, t * 1.6) * Math.PI / 2);
    for (let j = 0; j <= sides; j++) {
      const a = (j / sides) * Math.PI * 2;
      P.push(cx + Math.cos(a) * rx * 0.97 * grow, y, cz + Math.sin(a) * rz * 0.95 * grow * (1 + 0.1 * t));
    }
  }
  for (let i = 0; i < rings; i++) for (let j = 0; j < sides; j++) {
    const a = i * (sides + 1) + j, b = a + sides + 1;
    I.push(a, a + 1, b, a + 1, b + 1, b);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  geo.setIndex(I); geo.computeVertexNormals();
  const arm = new THREE.Mesh(geo, mat);
  arm.castShadow = true; arm.receiveShadow = true;
  g.add(arm);
  if (chance(r, 0.55)) {
    // A shirt or hoodie sleeve: open-ended, loose, starting somewhere up the forearm.
    const start = rr(r, 0.03, 0.14), sl = len - start + 0.02;
    const rad = Math.max(rx, rz) * rr(r, 1.5, 1.9);
    const sg = new THREE.CylinderGeometry(rad, rad * 1.08, sl, 32, 1, true);
    const cloth = new THREE.MeshStandardMaterial({
      color: new THREE.Color().setHSL(r(), rr(r, 0.05, 0.5), rr(r, 0.08, 0.6)), roughness: rr(r, 0.8, 1.0), side: THREE.DoubleSide,
    });
    const sleeve = new THREE.Mesh(sg, cloth);
    sleeve.position.set(cx, -start - sl / 2, cz);
    sleeve.castShadow = true; sleeve.receiveShadow = true;
    g.add(sleeve);
  }
  return g;
}

/** Inside the card's rectangle, in the card's own in-plane coordinates? */
const inCard = (u: number, v: number, pad = 0) => Math.abs(u) <= CW / 2 + pad && Math.abs(v) <= CH / 2 + pad;

/**
 * Fit a card to a posed hand: the card frame (right, up, normal, centre) in the
 * hand frame, with the plane pushed just in front of every non-thumb vertex the
 * card covers. Returns the thumb's verdict too: how many of its vertices are in
 * front of the face inside the card, and how many went through it.
 */
function fitCard(verts: ReturnType<typeof posedVertices>, normal: THREE.Vector3, up: THREE.Vector3, centre: THREE.Vector3) {
  const n = normal.clone().normalize();
  const u = up.clone().sub(n.clone().multiplyScalar(up.dot(n))).normalize();
  const rt = new THREE.Vector3().crossVectors(u, n);
  let plane = -1e9;
  const d = new THREE.Vector3();
  for (let i = 0; i < verts.pts.length; i++) {
    if (verts.thumb[i]) continue;
    d.subVectors(verts.pts[i], centre);
    if (inCard(d.dot(rt), d.dot(u), 1.5 * MM)) plane = Math.max(plane, d.dot(n));
  }
  if (plane === -1e9) plane = 0;
  plane += 0.6 * MM;
  let thumbFront = 0, thumbThrough = 0;
  for (let i = 0; i < verts.pts.length; i++) {
    if (!verts.thumb[i]) continue;
    d.subVectors(verts.pts[i], centre);
    if (!inCard(d.dot(rt), d.dot(u))) continue;
    const h = d.dot(n) - plane;
    if (h > 0) thumbFront++; else if (h > -6 * MM) thumbThrough++;
  }
  const origin = centre.clone().addScaledVector(n, plane);
  return { rt, u, n, origin, thumbFront, thumbThrough };
}

/** The hand placed in card-local space: the card frame inverted. */
function placeInCard(rig: Rig, fit: ReturnType<typeof fitCard>, extra: THREE.Object3D[]) {
  const holder = new THREE.Group();
  const C = new THREE.Matrix4().makeBasis(fit.rt, fit.u, fit.n).setPosition(fit.origin);
  const inv = C.invert();
  holder.add(rig.root, ...extra);
  holder.applyMatrix4(inv);
  return holder;
}

/**
 * Thumb proxy for the coverage checks: the box of the thumb's vertices that are
 * actually over the face (in front of the card, inside it). The whole thumb's
 * box, root and all, reaches behind the card and fails every steep view.
 */
function thumbProxy(verts: ReturnType<typeof posedVertices>, fit: ReturnType<typeof fitCard>) {
  const box = new THREE.Box3();
  const d = new THREE.Vector3();
  verts.pts.forEach((p, i) => {
    if (!verts.thumb[i]) return;
    d.subVectors(p, fit.origin);
    if (d.dot(fit.n) > 0 && inCard(d.dot(fit.rt), d.dot(fit.u))) box.expandByPoint(p);
  });
  const s = box.getSize(new THREE.Vector3()), c = box.getCenter(new THREE.Vector3());
  const m = new THREE.Mesh(new THREE.BoxGeometry(Math.max(s.x, 1e-3), Math.max(s.y, 1e-3), Math.max(s.z, 1e-3)));
  m.position.copy(c); m.visible = false;
  return m;
}

/**
 * The card lies on an open palm held up to the camera: fingers loose behind its
 * upper half, the wrist below it, sometimes the thumb over a long edge.
 */
export function riggedPalm(r: RNG): THREE.Group | null {
  if (!templates) return null;
  const side: Side = chance(r, 0.8) ? 'right' : 'left';
  const mat = skinMaterial(r);
  const thumbOver = chance(r, 0.35);
  for (let attempt = 0; attempt < 6; attempt++) {
    const rig = cloneRig(r, side, mat);
    const relax = rr(r, 0.02, 0.16);
    applyPose(rig, {
      curl: FINGERS.map((_, i) => [relax + rr(r, -0.04, 0.08) + i * 0.02, relax * 1.2 + rr(r, 0, 0.12), relax + rr(r, 0, 0.1)] as [number, number, number]),
      spread: rr(r, 0.0, 0.12),
      thumbOut: thumbOver ? rr(r, 0.45, 0.75) : rr(r, -0.05, 0.25),
      thumbAcross: thumbOver ? rr(r, 0.15, 0.45) : rr(r, -0.15, 0.05),
      thumbCurl: [rr(r, 0.05, 0.35), rr(r, 0.05, 0.4)],
    });
    const verts = posedVertices(rig);
    const k = rig.root.scale.x;
    // Card centred on the palm and the base of the fingers, a little rolled.
    const centre = new THREE.Vector3(rr(r, -0.012, 0.012) * k, rr(r, 0.07, 0.10) * k, 0);
    const roll = rr(r, -0.35, 0.35);
    const up = new THREE.Vector3(-Math.sin(roll), Math.cos(roll), 0);
    const normal = new THREE.Vector3(rr(r, -0.06, 0.06), rr(r, -0.12, 0.04), 1);
    const fit = fitCard(verts, normal, up, centre);
    if (fit.thumbThrough > 12) { why('palm:through'); continue; }
    if (thumbOver && fit.thumbFront < 8) { why('palm:noThumb'); continue; }
    why('palm:ok');
    rig.root.add(forearm(r, rig, mat));
    return placeInCard(rig, fit, []);
  }
  return null;
}

/**
 * The card pinched near an edge or a corner: thumb on the face, the fingers
 * behind it, the palm and wrist out past the card's edge.
 */
export function riggedGrip(r: RNG, variant: 'corner' | 'edge'): { group: THREE.Group; front: THREE.Object3D } | null {
  if (!templates) return null;
  const side: Side = chance(r, 0.8) ? 'right' : 'left';
  const mat = skinMaterial(r);
  for (let attempt = 0; attempt < 10; attempt++) {
    const rig = cloneRig(r, side, mat);
    // The way a card is shown to a camera: fingers up behind it, nearly
    // straight, and the thumb across onto the face near the bottom edge. Ring
    // and pinky sometimes fold away.
    const fold = chance(r, 0.15) ? rr(r, 0.5, 1.0) : rr(r, 0.05, 0.3);
    const lift = rr(r, 0.0, 0.25);
    applyPose(rig, {
      curl: [
        [lift + rr(r, 0, 0.08), rr(r, 0.05, 0.3), rr(r, 0.0, 0.2)],
        [lift + rr(r, 0, 0.08), rr(r, 0.05, 0.3), rr(r, 0.0, 0.2)],
        [fold, fold * 1.1, fold * 0.6],
        [fold * 1.1, fold * 1.15, fold * 0.6],
      ],
      spread: rr(r, -0.1, 0.0), thumbOut: 0, thumbAcross: 0, thumbCurl: [0, 0],
    });
    // The card rests on the fingers and runs under the thumb pad: its plane is
    // the pad less the thumb's thickness. Tilts are searched so that every
    // finger stays behind it; roll is the corner grip's.
    const roll = variant === 'corner' ? rr(r, 0.35, 0.75) * (chance(r, 0.5) ? 1 : -1) : rr(r, -0.2, 0.2);
    // How far onto the face the thumb pad reaches: far enough to see the thumb.
    const inset = rr(r, 0.012, 0.026);
    // The card lies over the fingers, never off to the side of them: across
    // its width it is centred on the middle finger, give or take.
    const midX = pos(rig, 'middle-finger-phalanx-proximal').x + rr(r, -0.012, 0.012);
    const curl: [number, number] = [rr(r, 0.0, 0.35), rr(r, 0.0, 0.35)];
    const thumbR = 0.0085 * rig.root.scale.x;
    const frames = [];
    for (let a = -0.5; a <= 0.51; a += 0.125) for (const b of [-0.25, 0, 0.25]) {
      const n = new THREE.Vector3(0, 0, 1).applyAxisAngle(new THREE.Vector3(1, 0, 0), a).applyAxisAngle(new THREE.Vector3(0, 1, 0), b);
      const u = new THREE.Vector3(0, 1, 0).applyAxisAngle(n, roll);
      u.sub(n.clone().multiplyScalar(u.dot(n))).normalize();
      frames.push({ n, u, rt: new THREE.Vector3().crossVectors(u, n) });
    }
    const good: { out: number; acr: number; fit: ReturnType<typeof fitCard>; endOn: number }[] = [];
    const d = new THREE.Vector3();
    for (let out = -0.1; out <= 1.2; out += 0.13) for (let acr = -0.2; acr <= 1.0; acr += 0.12) {
      poseThumb(rig, out, acr, curl);
      const pad = pos(rig, THUMB[3]).lerp(pos(rig, THUMB[2]), 0.35);
      const tdir = pos(rig, THUMB[3]).sub(pos(rig, THUMB[1])).normalize();
      const verts = posedVertices(rig);
      for (const { n, u, rt } of frames) {
        const centre = pad.clone().addScaledVector(u, CH / 2 - inset);
        if (Math.abs(rt.x) > 0.2) centre.addScaledVector(rt, (midX - centre.x) / rt.x);
        const origin = centre.clone().addScaledVector(n, pad.clone().addScaledVector(n, -thumbR).sub(centre).dot(n));
        let fingersFront = 0, thumbFront = 0, thumbThrough = 0, back = -1e9;
        for (let i = 0; i < verts.pts.length; i++) {
          d.subVectors(verts.pts[i], origin);
          const h = d.dot(n);
          if (!inCard(d.dot(rt), d.dot(u), verts.thumb[i] ? 0 : 1.5 * MM)) {
            // Past the card's edge a finger may wrap a little towards the face,
            // no more: seen at an angle, anything further forward covers it.
            if (!verts.thumb[i] && h > 4 * MM) fingersFront++;
            continue;
          }
          if (verts.thumb[i]) { if (h > 0) thumbFront++; else if (h > -6 * MM) thumbThrough++; }
          else { if (h > 0.3 * MM) fingersFront++; back = Math.max(back, h); }
        }
        const ok = fingersFront <= 2 && thumbFront >= 30 && thumbThrough <= 20 && back > -0.015;
        if (ok) good.push({ out, acr, fit: { rt, u, n, origin, thumbFront, thumbThrough }, endOn: Math.abs(tdir.dot(n)) });
      }
    }
    if (!good.length) { why('grip:none'); continue; }
    why('grip:ok');
    good.sort((a, b) => a.endOn - b.endOn);
    const flat = good.slice(0, Math.max(1, Math.ceil(good.length * 0.4)));
    const pickd = flat[Math.floor(r() * flat.length)];
    poseThumb(rig, pickd.out, pickd.acr, curl);
    const verts = posedVertices(rig);
    const fit = pickd.fit;
    const front = thumbProxy(verts, fit);
    rig.root.add(forearm(r, rig, mat));
    const group = placeInCard(rig, fit, [front]);
    group.userData.exactCover = true;
    return { group, front };
  }
  return null;
}
