// The benchmark's scene presets: the situations a scanner, a stream overlay or
// Inkwell Peek actually meets, each one a renderer scenario with some of its
// coin flips pinned (SampleSpec.force). The ids are part of a suite's identity
// -- a scene is addressed by (seed, game, preset, index) -- so never rename one;
// add a new preset instead.
import type { Scenario, SceneKnob } from '../datagen/render/src/scenarios';

export interface Preset {
  id: string;
  label: string;
  scenario: Scenario;
  force?: Partial<Record<SceneKnob, boolean>>;
  /** What it stands for, shown in the lab. */
  blurb: string;
}

export const PRESETS: Preset[] = [
  { id: 'single-desk', label: 'Single on a desk', scenario: 'single', force: { held: false, neighbour: false },
    blurb: 'One card lying on a desk or a playmat, phone held over it.' },
  { id: 'single-held', label: 'Single picked up', scenario: 'single', force: { held: true },
    blurb: 'One card lifted off the desk in a thumb grip, tilted towards the lens.' },
  { id: 'single-webcam', label: 'Single held to a webcam', scenario: 'webcam',
    blurb: 'One card held up to a webcam, on an open palm or pinched, a room behind it.' },
  { id: 'binder-closeup', label: 'Binder close-up', scenario: 'binder', force: { closeup: true },
    blurb: 'A binder page framed on one pocket; only fully framed cards count.' },
  { id: 'binder-page', label: 'Binder from afar', scenario: 'binder', force: { closeup: false },
    blurb: 'A whole nine-pocket binder page, some pockets empty or face down.' },
  { id: 'table-casual', label: 'Casual table', scenario: 'table', force: { handFan: false },
    blurb: 'A game in progress on a kitchen table, filmed from a phone or a webcam.' },
  { id: 'table-hand', label: 'Hand fanned over a table', scenario: 'table', force: { handFan: true },
    blurb: 'A game in progress with one player holding a fanned hand face up.' },
  { id: 'competition', label: 'Competition table (stream)', scenario: 'broadcast',
    blurb: 'A tournament table under a fixed stream camera, broadcast graphics and featured cards around it.' },
  { id: 'overlap', label: 'Piles and overlaps', scenario: 'stack',
    blurb: 'Piles of cards on top of each other, partly hidden faces, some face down.' },
  { id: 'hard', label: 'Hard conditions', scenario: 'hardtail',
    blurb: 'Low light, dark sleeves, steep angles, cards half out of frame, heavy blur and noise.' },
];

export const presetById = new Map(PRESETS.map((p) => [p.id, p]));
