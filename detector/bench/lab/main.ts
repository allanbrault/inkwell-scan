// The review lab: renders benchmark scenes in this tab with the real renderer
// (datagen/render/dist/page.js, the same code the CLI drives headless), so what
// is reviewed here is exactly what a benchmark run scores.
type Preset = { id: string; label: string; blurb: string };
type GameMeta = { id: string; label: string; prints?: number; missing?: number; landscape?: number; rows?: number; error?: string };
type Truth = { printId: string; cardId: string; name: string; set: string };
type Scene = { key: string; game: string; preset: string; index: number; spec: any; truth: Record<string, Truth> };
type Ann = { width: number; height: number; variant?: string; labelPolicy: string; cards: AnnCard[] };
type AnnCard = { cardId: string | null; faceDown: boolean; overlay?: boolean; poly: number[][]; quad: number[][]; visPx: number; wpx: number };
type Done = { scene: Scene; ann: Ann; img: HTMLImageElement; ms: number };

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const seedEl = $<HTMLInputElement>('seed'), gameEl = $<HTMLSelectElement>('game'), presetEl = $<HTMLSelectElement>('preset');
const perEl = $<HTMLSelectElement>('per'), labelsEl = $<HTMLInputElement>('labels'), statusEl = $('status');
const grid = $('grid'), dlg = $<HTMLDialogElement>('dlg');

let presets: Preset[] = [];
let games: GameMeta[] = [];
let generation = 0;
const rendered = new Map<HTMLCanvasElement, Done>();

function loadRenderer(): Promise<any> {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = '/page.js';
    s.onload = () => (window as any).CS ? resolve((window as any).CS) : reject(new Error('renderer did not start'));
    s.onerror = () => reject(new Error('page.js failed to load'));
    document.head.append(s);
  });
}

const quadArea = (q: number[][], W: number, H: number) => {
  let a = 0;
  for (let i = 0; i < q.length; i++) { const [x1, y1] = q[i], [x2, y2] = q[(i + 1) % q.length]; a += x1 * W * y2 * H - x2 * W * y1 * H; }
  return Math.abs(a) / 2;
};
export const visFrac = (c: AnnCard, W: number, H: number) => Math.min(1, c.visPx / Math.max(1, quadArea(c.quad, W, H)));

function draw(cv: HTMLCanvasElement, d: Done, highlight = -1, maxW = 0) {
  const { ann, img } = d;
  const s = maxW ? Math.min(1, maxW / ann.width) : 1;
  cv.width = Math.round(ann.width * s); cv.height = Math.round(ann.height * s);
  const g = cv.getContext('2d')!;
  g.drawImage(img, 0, 0, cv.width, cv.height);
  if (!labelsEl.checked && highlight < 0) return;
  const W = cv.width, H = cv.height;
  ann.cards.forEach((c, i) => {
    if (!labelsEl.checked && i !== highlight) return;
    const vf = visFrac(c, ann.width, ann.height);
    g.lineWidth = i === highlight ? 4 : Math.max(1.5, 2 * s);
    g.strokeStyle = c.overlay ? '#d36cff' : vf < 0.5 ? '#ffb020' : '#3ddc84';
    g.beginPath();
    c.poly.forEach(([x, y], k) => (k ? g.lineTo(x * W, y * H) : g.moveTo(x * W, y * H)));
    g.closePath(); g.stroke();
    if (i === highlight) {
      g.setLineDash([6, 5]); g.strokeStyle = '#fff'; g.lineWidth = 1.5;
      g.beginPath(); c.quad.forEach(([x, y], k) => (k ? g.lineTo(x * W, y * H) : g.moveTo(x * W, y * H)));
      g.closePath(); g.stroke(); g.setLineDash([]);
    }
  });
}

function readHash() {
  const h = new URLSearchParams(location.hash.slice(1));
  seedEl.value = h.get('seed') ?? '1';
  gameEl.value = h.get('game') ?? 'all';
  presetEl.value = h.get('preset') ?? 'all';
  perEl.value = h.get('n') ?? '1';
}
function writeHash() {
  location.hash = new URLSearchParams({ seed: seedEl.value, game: gameEl.value, preset: presetEl.value, n: perEl.value }).toString();
}

/** Rows of tiles: per preset when every game or one game is shown, per game when one preset is. */
function layout(): { title: string; blurb: string; cells: { game: string; preset: string; index: number; cap: string }[] }[] {
  const per = Number(perEl.value);
  const gs = gameEl.value === 'all' ? games.filter((g) => !g.error).map((g) => g.id) : [gameEl.value];
  const ps = presetEl.value === 'all' ? presets : presets.filter((p) => p.id === presetEl.value);
  const label = (g: string) => games.find((x) => x.id === g)?.label ?? g;
  if (ps.length === 1 && gs.length > 1) {
    return gs.map((g) => ({ title: label(g), blurb: ps[0].label,
      cells: Array.from({ length: per }, (_, i) => ({ game: g, preset: ps[0].id, index: i, cap: `#${i}` })) }));
  }
  return ps.map((p) => ({ title: p.label, blurb: p.blurb,
    cells: gs.flatMap((g) => Array.from({ length: per }, (_, i) => ({ game: g, preset: p.id, index: i,
      cap: gs.length > 1 ? `${label(g)}${per > 1 ? ` #${i}` : ''}` : `#${i}` }))) }));
}

async function run() {
  writeHash();
  const gen = ++generation;
  const seed = Number(seedEl.value) >>> 0;
  grid.replaceChildren(); rendered.clear();
  const jobs: { cell: { game: string; preset: string; index: number; cap: string }; tile: HTMLElement; cv: HTMLCanvasElement }[] = [];
  for (const row of layout()) {
    const sec = document.createElement('section'); sec.className = 'row';
    sec.innerHTML = `<h2></h2><p></p><div class="tiles"></div>`;
    sec.querySelector('h2')!.textContent = row.title;
    sec.querySelector('p')!.textContent = row.blurb;
    const tiles = sec.querySelector('.tiles')!;
    for (const cell of row.cells) {
      const tile = document.createElement('div'); tile.className = 'tile';
      const cv = document.createElement('canvas'); cv.width = 320; cv.height = 180;
      const cap = document.createElement('div'); cap.className = 'cap';
      cap.innerHTML = `<b></b><span>queued</span>`;
      cap.querySelector('b')!.textContent = cell.cap;
      tile.append(cv, cap); tiles.append(tile);
      tile.addEventListener('click', () => { const d = rendered.get(cv); if (d) openDetail(d); });
      jobs.push({ cell, tile, cv });
    }
    grid.append(sec);
  }
  const CS = (window as any).CS;
  let n = 0;
  for (const { cell, tile, cv } of jobs) {
    if (gen !== generation) return;
    statusEl.textContent = `rendering ${++n} / ${jobs.length}`;
    const span = tile.querySelector('.cap span')!;
    try {
      const res = await fetch(`/api/scene?seed=${seed}&game=${cell.game}&preset=${cell.preset}&i=${cell.index}`);
      if (!res.ok) throw new Error(await res.text());
      const scene = (await res.json()) as Scene;
      const t0 = performance.now();
      const out = await CS.renderSample(scene.spec);
      const ms = performance.now() - t0;
      if (gen !== generation) return;
      const img = new Image(); img.src = 'data:image/jpeg;base64,' + out.jpeg; await img.decode();
      const d: Done = { scene, ann: out.ann, img, ms };
      rendered.set(cv, d);
      draw(cv, d, -1, 640);
      const faces = d.ann.cards.length;
      const minPx = faces ? Math.min(...d.ann.cards.map((c) => c.wpx)) : 0;
      span.textContent = `${faces} face${faces === 1 ? '' : 's'}${faces ? ` · min ${Math.round(minPx)} px` : ''}`;
    } catch (e) {
      tile.classList.add('err'); span.textContent = (e as Error).message.slice(0, 80);
      console.error(cell, e);
    }
  }
  if (gen === generation) statusEl.textContent = `${jobs.length} scenes · seed ${seed}`;
}

let current: Done | null = null;
function openDetail(d: Done) {
  current = d;
  const big = $<HTMLCanvasElement>('big');
  draw(big, d);
  const p = presets.find((x) => x.id === d.scene.preset);
  const g = games.find((x) => x.id === d.scene.game);
  $('d-title').textContent = `${g?.label ?? d.scene.game} · ${p?.label ?? d.scene.preset}`;
  $('d-addr').textContent = `${d.scene.key} · ${d.ann.width}x${d.ann.height}${d.ann.variant ? ` · ${d.ann.variant}` : ''} · ${d.ann.labelPolicy} · ${Math.round(d.ms)} ms`;
  const tbody = $('d-rows'); tbody.replaceChildren();
  const order = d.ann.cards.map((c, i) => i).sort((a, b) => d.ann.cards[b].wpx - d.ann.cards[a].wpx);
  for (const i of order) {
    const c = d.ann.cards[i];
    const t = c.cardId ? d.scene.truth[c.cardId] : undefined;
    const vf = visFrac(c, d.ann.width, d.ann.height);
    const tr = document.createElement('tr');
    tr.innerHTML = `<td></td><td class="addr"></td><td class="n">${Math.round(c.wpx)}</td><td class="n">${Math.round(vf * 100)}%</td>`;
    const name = tr.children[0] as HTMLElement;
    name.textContent = t?.name ?? c.cardId ?? '(no id)';
    if (c.overlay) name.insertAdjacentHTML('beforeend', '<span class="tag ov">overlay</span>');
    if (vf < 0.5) name.insertAdjacentHTML('beforeend', '<span class="tag low">covered</span>');
    if (c.wpx < 40) name.insertAdjacentHTML('beforeend', '<span class="tag tiny">tiny</span>');
    (tr.children[1] as HTMLElement).textContent = `${t?.set ?? ''} ${t?.printId ?? ''}`;
    tr.addEventListener('mouseenter', () => draw(big, d, i));
    tr.addEventListener('mouseleave', () => draw(big, d));
    tbody.append(tr);
  }
  if (!d.ann.cards.length) tbody.innerHTML = '<tr><td colspan="4" style="color:var(--dim)">No labelled face in this scene.</td></tr>';
  $<HTMLTextAreaElement>('d-note').value = '';
  $('d-saved').textContent = '';
  dlg.showModal();
}

$('d-save').addEventListener('click', async () => {
  if (!current) return;
  const text = $<HTMLTextAreaElement>('d-note').value.trim();
  if (!text) return;
  const res = await fetch('/api/note', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: current.scene.key, game: current.scene.game, preset: current.scene.preset, variant: current.ann.variant, note: text }) });
  $('d-saved').textContent = res.ok ? 'Saved to bench/review/notes.jsonl' : 'Could not save';
});
$('d-close').addEventListener('click', () => dlg.close());
dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
labelsEl.addEventListener('change', () => { for (const [cv, d] of rendered) draw(cv, d, -1, 640); });
$('go').addEventListener('click', run);
$('random').addEventListener('click', () => { seedEl.value = String(crypto.getRandomValues(new Uint32Array(1))[0]); run(); });
for (const el of [gameEl, presetEl, perEl]) el.addEventListener('change', run);
seedEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });

async function start() {
  try {
    const [meta] = await Promise.all([fetch('/api/meta').then((r) => r.json()), loadRenderer()]);
    presets = meta.presets; games = meta.games;
    gameEl.innerHTML = '<option value="all">All games</option>' + games.map((g) =>
      `<option value="${g.id}"${g.error ? ' disabled' : ''}>${g.label}</option>`).join('');
    presetEl.innerHTML = '<option value="all">All presets</option>' + presets.map((p) => `<option value="${p.id}">${p.label}</option>`).join('');
    $('games').innerHTML = games.map((g) => g.error ? `<span class="bad">${g.label}: unavailable</span>`
      : `<span>${g.label}: ${g.prints!.toLocaleString()} prints${g.missing ? ` (${g.missing} without art)` : ''}${g.landscape ? `, ${g.landscape} landscape` : ''}</span>`).join('');
    readHash();
    run();
  } catch (e) {
    statusEl.textContent = 'The renderer could not start: ' + (e as Error).message;
  }
}
start();
