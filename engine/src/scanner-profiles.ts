/**
 * Scanner profiles — the registry of detection configurations the scanner can
 * run, and the allowlist that turns a requested id into one of them.
 *
 * The unit of selection is a profile, not a model: a detector head decides
 * what a detection carries (`mask` or `quad`) and therefore which
 * rectification the recognition worker runs. Those two move together, so they
 * are one record.
 *
 * This module lives in the package (not an app) because every host app
 * consumes `useDetector`, and the detector worker itself resolves the id it is handed
 * before building a URL. Workers cannot import app code, and this file must
 * stay free of side effects and browser globals so a worker can import it.
 *
 * `resolveScannerProfile` is the whole allowlist: whatever a page script or a
 * stale localStorage value asks for, the only URLs that can ever be fetched
 * are `modelBasePath()` of a profile listed below.
 */

export interface ScannerProfile {
  id: string
  label: string
  /** `/models/<modelName>/` — a directory under assets/models. */
  modelName: string
  /** detectorWorker decode branch. */
  head: 'seg' | 'pose'
  /** What the detector emits, hence which recognizer path runs. */
  rectify: 'opencv-mask' | 'quad-warp'
  /**
   * Documented input size. The worker derives the real input size from
   * model.json and only warns when the two disagree; this is never applied.
   */
  imgsz: number
  /** Worker-side confidence filter. */
  conf: number
  /**
   * Pose head only: the keypoint confidence a corner needs before a quad is
   * built from it (default `POSE_KEYPOINT_MIN_CONFIDENCE`, 0.5). A model whose
   * corner confidences are miscalibrated while their positions are right (a
   * fine-tune on box-only labels) runs with a lower cut instead of building
   * no quad at all.
   */
  cornerMinConfidence?: number
  /** Opt-in only: resolved only with `allowExperimental`. */
  experimental?: boolean
  /** Never listed by a picker (the room profile). */
  hidden?: boolean
}

/**
 * The profile every surface runs unless something says otherwise — a camera
 * scanner, a room, and anything a bad stored id falls back to.
 *
 * It was `scan-default` (the v8-era seg model) from the day profiles existed
 * until set-f measurably beat it on real captures: the pose head puts the
 * card's four corners in the detection, so recognition warps the real quad
 * instead of fitting a contour to a mask, and a top-down capture with several
 * cards at once stopped being the hard case. `scan-default` and `room-manager`
 * stay in the registry as the comparison baselines they now are.
 *
 * It then moved to a10-e75: the same architecture and decode as set-f,
 * retrained on far more data. It is now pc-ft2: a10-e75 fine-tuned further
 * (landscape cards, stacks, rows of runes). a10-e75 and set-f stay
 * registered, opt-in only, as the baselines to switch back to.
 */
export const DEFAULT_SCANNER_PROFILE_ID = 'pc-ft2-last-pose-640'
export const ROOM_MANAGER_PROFILE_ID = 'room-manager'

export const SCANNER_PROFILES: readonly ScannerProfile[] = [
  {
    id: 'scan-default',
    label: 'Legacy seg 640 (previous default)',
    modelName: 'card-detection-model-scan',
    head: 'seg',
    rectify: 'opencv-mask',
    imgsz: 640,
    conf: 0.6,
  },
  {
    id: ROOM_MANAGER_PROFILE_ID,
    label: 'Room model (seg 640)',
    modelName: 'card-detection-model',
    head: 'seg',
    rectify: 'opencv-mask',
    imgsz: 640,
    conf: 0.6,
    hidden: true,
  },
  {
    id: 'seg-rooms-640',
    label: 'Rooms model (seg)',
    modelName: 'card-detection-model',
    head: 'seg',
    rectify: 'opencv-mask',
    imgsz: 640,
    conf: 0.6,
    experimental: true,
  },
  // The set-e pair, trained on the same data, one per head, so the live
  // comparison isolates decode + rectification from the training set. Both
  // experimental; the default is untouched.
  {
    id: 'set-e-seg-640',
    label: 'Set E seg 640 (mask contour)',
    modelName: 'set-e-seg-640',
    head: 'seg',
    rectify: 'opencv-mask',
    imgsz: 640,
    conf: 0.6,
    experimental: true,
  },
  {
    id: 'set-e-pose-640',
    label: 'Set E pose 640 (corner quad warp)',
    modelName: 'set-e-pose-640',
    head: 'pose',
    rectify: 'quad-warp',
    imgsz: 640,
    conf: 0.6,
    experimental: true,
  },
  // set-e's own weights resumed for 36 further epochs. Measured against set-e
  // on synthetic frames through this exact chain, it identifies more cards
  // with lower corner error, while its detection F1 on real frames is
  // slightly *lower* because it detects looser; identification is what the
  // scanner is for.
  //
  // conf stays 0.6, the same as set-e-pose-640, so switching between the two in
  // the settings sheet compares weights and nothing else. Raise it to 0.7 if
  // false positives are the thing that bites in live use: that trades some
  // recall for precision.
  {
    id: 'set-f-pose-640',
    label: 'Set F pose 640 (previous default)',
    modelName: 'set-f-pose-640',
    head: 'pose',
    rectify: 'quad-warp',
    imgsz: 640,
    conf: 0.6,
    experimental: true,
  },
  // set-f's architecture retrained on ten times as many synthetic renders, with
  // a full cosine schedule; epoch 75, picked on real frames against set-f
  // (more cards found, lower corner error). A 960 input scored worse than 640
  // for every checkpoint.
  //
  // conf stays 0.6, the same as set-f, so switching between the two compares
  // weights and nothing else. At 0.6 it trades a little precision for recall.
  {
    id: 'a10-e75-pose-640',
    label: 'Pose 640 e75 (previous default)',
    modelName: 'a10-e75-pose-640',
    head: 'pose',
    rectify: 'quad-warp',
    imgsz: 640,
    conf: 0.6,
    experimental: true,
  },
  // a10-e75 fine-tuned twice, last of 12 epochs of the second pass: first on
  // renders with landscape cards and stacks, then on renders with rows of runes
  // plus real frames, every real label with four corners (an intermediate
  // fine-tune on box-only labels lost its corner confidence and named nothing).
  // Against a10-e75 it names more cards with fewer wrong names, finds more
  // covered cards, and keeps 99% of its corners usable at the 0.5 cut.
  {
    id: DEFAULT_SCANNER_PROFILE_ID,
    label: 'Default (pose 640)',
    modelName: 'pc-ft2-last-pose-640',
    head: 'pose',
    rectify: 'quad-warp',
    imgsz: 640,
    conf: 0.6,
    // Not experimental: this is what everyone runs.
  },
]

const byId = (id: string): ScannerProfile => {
  const profile = SCANNER_PROFILES.find((candidate) => candidate.id === id)
  if (!profile) throw new Error(`Scanner profile registry is missing '${id}'`)
  return profile
}

/** The profile every ordinary user runs; also what every bad id resolves to. */
export const DEFAULT_SCANNER_PROFILE: ScannerProfile = byId(DEFAULT_SCANNER_PROFILE_ID)

/** The rooms' own seg model, hidden from the scan picker. */
export const ROOM_MANAGER_PROFILE: ScannerProfile = byId(ROOM_MANAGER_PROFILE_ID)

/**
 * Resolve a requested id to a registered profile. Never throws: an unknown id,
 * a non-string, or an experimental id without `allowExperimental` all return
 * the default profile object (the same reference every time).
 */
export function resolveScannerProfile(
  id: unknown,
  opts: { allowExperimental: boolean } = { allowExperimental: false },
): ScannerProfile {
  if (typeof id !== 'string') return DEFAULT_SCANNER_PROFILE
  const profile = SCANNER_PROFILES.find((candidate) => candidate.id === id)
  if (!profile) return DEFAULT_SCANNER_PROFILE
  if (profile.experimental && !opts.allowExperimental) return DEFAULT_SCANNER_PROFILE
  return profile
}

/** The URL prefix the detector worker fetches model files from. */
export function modelBasePath(profile: ScannerProfile): string {
  return `/models/${profile.modelName}`
}

/** The profiles a picker may list: everything that is not `hidden`. */
export function listScannerProfiles(): ScannerProfile[] {
  return SCANNER_PROFILES.filter((profile) => !profile.hidden)
}

/**
 * The profiles a ROOM's picker may list, the room's own first.
 *
 * `hidden` means "not offered by the scan picker", and the room's own
 * profile is hidden for exactly that reason — but it is the room's default, so
 * it has to be listed here or the picker cannot show what is running.
 * `seg-rooms-640` is dropped instead: it is the same model under another name,
 * and it exists only to put the rooms model on a camera scanner.
 */
export function listRoomScannerProfiles(): ScannerProfile[] {
  const rest = SCANNER_PROFILES.filter(
    (profile) =>
      profile.id !== DEFAULT_SCANNER_PROFILE_ID &&
      profile.id !== ROOM_MANAGER_PROFILE_ID &&
      profile.id !== 'seg-rooms-640',
  )
  return [DEFAULT_SCANNER_PROFILE, ROOM_MANAGER_PROFILE, ...rest]
}
