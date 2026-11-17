import * as THREE from 'three';
import { rr, pick, chance } from '../scenarios';
import { riggedGrip, riggedPalm } from './rigged-hand';

type RNG = () => number;
interface HandOptions {
  fingers?: number; arm?: boolean; mat?: THREE.Material; bend?: [number, number];
  spread?: number; noThumb?: boolean; fingerLen?: [number, number]; tilt?: [number, number];
}
const SKIN = [0xf0cbb6, 0xdcb095, 0xbc8968, 0x956747, 0x704934, 0x4c3026];
function skinMaterial(r: RNG) {
  return new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(pick(r, SKIN)).multiplyScalar(rr(r, 0.94, 1.04)),
    roughness: rr(r, 0.66, 0.78), metalness: 0,
    sheen: 0.18, sheenRoughness: 0.9, sheenColor: new THREE.Color(0x9b6350),
    clearcoat: 0.015, clearcoatRoughness: 0.85,
  });
}
function mesh(geometry: THREE.BufferGeometry, material: THREE.Material) {
  const m = new THREE.Mesh(geometry, material);
  m.castShadow = true; m.receiveShadow = true;
  return m;
}

/** Connected elliptical rings avoid cylinder seams and square palm edges. */
function loft(rings: {center: THREE.Vector3; across: THREE.Vector3; depth: THREE.Vector3; rx: number; rz: number}[], material: THREE.Material) {
  const sides = 24, positions: number[] = [], indices: number[] = [];
  for (const ring of rings) for (let j = 0; j <= sides; j++) {
    const a = j / sides * Math.PI * 2;
    const p = ring.center.clone().addScaledVector(ring.across, Math.cos(a) * ring.rx).addScaledVector(ring.depth, Math.sin(a) * ring.rz);
    positions.push(p.x, p.y, p.z);
  }
  for (let i = 0; i < rings.length - 1; i++) for (let j = 0; j < sides; j++) {
    const a = i * (sides + 1) + j, b = a + sides + 1;
    indices.push(a, b, a + 1, a + 1, b, b + 1);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setIndex(indices); geo.computeVertexNormals();
  return mesh(geo, material);
}

/** Three phalanges share one smooth surface, with subtle joint swelling. */
function digit(points: THREE.Vector3[], radius: number, mat: THREE.Material, nailSide = -1) {
  const group = new THREE.Group();
  const curve = new THREE.CatmullRomCurve3(points);
  const rings = [];
  for (let i = 0; i <= 36; i++) {
    const t = i / 36, tangent = curve.getTangent(t).normalize();
    const across = new THREE.Vector3().crossVectors(tangent, new THREE.Vector3(0, 0, 1)).normalize();
    const depth = new THREE.Vector3().crossVectors(across, tangent).normalize();
    const tip = t > 0.88 ? Math.sqrt(Math.max(0.0001, 1 - ((t - 0.88) / 0.12) ** 2)) : 1;
    const joint = 1 + 0.055 * Math.exp(-(((t - 0.43) / 0.055) ** 2)) + 0.035 * Math.exp(-(((t - 0.73) / 0.04) ** 2));
    const rad = radius * (1 - 0.27 * t) * tip * joint;
    rings.push({ center: curve.getPoint(t), across, depth, rx: rad, rz: rad * 0.86 });
  }
  group.add(loft(rings, mat));
  // A nail is a shallow curved plate on the dorsal side, never on a fingertip pad.
  const skin = (mat as THREE.MeshPhysicalMaterial).color ?? new THREE.Color(0xc18d72);
  const nailMat = new THREE.MeshPhysicalMaterial({ color: skin.clone().lerp(new THREE.Color(0xe3b8aa), 0.42), roughness: 0.4, clearcoat: 0.16 });
  const nail = mesh(new THREE.SphereGeometry(1, 20, 12), nailMat);
  nail.scale.set(radius * 0.64, radius * 0.92, radius * 0.09);
  const at = curve.getPoint(0.83), tangent = curve.getTangent(0.83).normalize();
  nail.position.copy(at).add(new THREE.Vector3(0, 0, nailSide * radius * 0.67));
  nail.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), tangent);
  group.add(nail);
  return group;
}

/** Palm faces +Z; the wrist narrows into the forearm and all four fingers persist. */
export function makeHand(r: RNG, opts: HandOptions = {}) {
  const g = new THREE.Group(), mat = opts.mat ?? skinMaterial(r);
  const pw = rr(r, 0.071, 0.081), ph = rr(r, 0.085, 0.096), pt = rr(r, 0.021, 0.025);
  const armLength = opts.arm ? rr(r, 0.24, 0.29) : 0;
  const bottom = -ph / 2 - armLength;
  const rings = [];
  for (let i = 0; i <= 48; i++) {
    const y = THREE.MathUtils.lerp(bottom, ph / 2, i / 48);
    const t = (y + ph / 2) / ph;
    let width: number, depth: number;
    if (t < 0) {
      const arm = Math.min(1, -t * ph / Math.max(armLength, 0.001));
      width = pw * (0.31 + 0.12 * arm); depth = pt * (0.48 + 0.24 * arm);
    } else {
      width = pw * (0.31 + 0.18 * Math.sin(Math.min(1, t / 0.82) * Math.PI / 2));
      depth = pt * (0.48 + 0.055 * Math.sin(t * Math.PI) - 0.14 * t);
    }
    const cap = i === 48 ? 0.15 : 1;
    rings.push({center: new THREE.Vector3(0, y, -0.0015 * Math.sin(Math.max(0, t) * Math.PI)), across: new THREE.Vector3(1,0,0), depth: new THREE.Vector3(0,0,1), rx: width, rz: depth * cap});
  }
  g.add(loft(rings, mat));
  const lengths = [0.91, 1, 0.94, 0.73], radii = [1, 1.02, 0.94, 0.80];
  const [lo, hi] = opts.fingerLen ?? [0.068, 0.081];
  const baseLength = rr(r, lo, hi);
  for (let i = 0; i < 4; i++) {
    const len = baseLength * lengths[i], rad = pw * 0.106 * radii[i];
    const bend = rr(r, ...(opts.bend ?? [0.18, 0.55]));
    const tilt = rr(r, ...(opts.tilt ?? [-0.10, 0.08]));
    const pts = [new THREE.Vector3(0,-0.006,0)];
    let y = 0, z = 0;
    for (const [fraction, angle] of [[0.43,tilt],[0.32,tilt+bend],[0.25,tilt+bend*1.6]]) {
      y += len * fraction * Math.cos(angle); z += len * fraction * Math.sin(angle);
      pts.push(new THREE.Vector3(0,y,z));
    }
    const f = digit(pts, rad, mat);
    f.position.set((i - 1.5) * pw * 0.228, ph / 2 - (i === 3 ? 0.009 : i === 0 ? 0.003 : 0), -0.001);
    f.rotation.z = -(i - 1.3) * 0.075 * (opts.spread ?? 1);
    g.add(f);
  }
  if (!opts.noThumb) {
    g.add(digit([
      new THREE.Vector3(-pw * 0.27,-ph * 0.22,0),
      new THREE.Vector3(-pw * 0.49,-ph * 0.03,0.001),
      new THREE.Vector3(-pw * 0.68,ph * 0.12,0.002),
      new THREE.Vector3(-pw * 0.75,ph * 0.30,0.002),
    ], pw * 0.132, mat));
  }
  // Creases sit on the curved skin, with low contrast rather than painted lines.
  const creaseMat = new THREE.MeshStandardMaterial({ color: (mat as THREE.MeshPhysicalMaterial).color.clone().multiplyScalar(0.80), roughness:0.85 });
  for (const [startY, curvature] of [[0.017,0.010],[-0.013,-0.007]]) {
    const points = Array.from({length:16}, (_,i) => {
      const t = i / 15, x = (t - 0.5) * pw * 0.64;
      const y = startY + curvature * Math.sin(t * Math.PI);
      const z = pt * 0.465 * Math.sqrt(Math.max(0,1 - (x / (pw * 0.49)) ** 2)) - 0.001;
      return new THREE.Vector3(x,y,z);
    });
    g.add(mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(points),24,0.00016,5,false),creaseMat));
  }
  g.userData.palm = {pw, ph, pt, mat};
  return g;
}

/** A thumb contacts the face; four fingers oppose it behind the card. */
export function makeGrip(r: RNG, variant: 'corner' | 'edge') {
  const rigged = riggedGrip(r, variant);
  if (rigged) return rigged;
  const mat = skinMaterial(r), group = new THREE.Group(), front = new THREE.Group();
  const side = chance(r, 0.5) ? 1 : -1;
  const contactY = variant === 'corner' ? rr(r,-0.032,-0.024) : rr(r,-0.009,0.005);
  const hand = makeHand(r,{mat,arm:true,noThumb:true,bend:[-0.25,-0.10],tilt:[-0.18,-0.08],fingerLen:[0.058,0.069],spread:0.25});
  hand.position.set(side * 0.048,contactY-0.039,-0.018);
  hand.rotation.z = side * 0.20;
  group.add(hand,front);
  front.add(digit([
    new THREE.Vector3(side*0.036,contactY-0.042,-0.014),
    new THREE.Vector3(side*0.047,contactY-0.017,-0.002),
    new THREE.Vector3(side*0.036,contactY-0.003,0.0078),
    new THREE.Vector3(side*0.023,contactY+0.002,0.0065),
  ],0.009,mat,1));
  return {group,front};
}

/** The card rests on the palm surface, leaving fingers and the wrist visible. */
export function makeOpenPalm(r: RNG): THREE.Group {
  const rigged = riggedPalm(r);
  if (rigged) return rigged;
  const hand = makeHand(r,{arm:true,bend:[-0.08,0.025],tilt:[-0.06,-0.015],spread:0.65});
  const {pt} = hand.userData.palm;
  hand.position.set(rr(r,-0.003,0.003),-0.020,-pt*0.55);
  return hand;
}
