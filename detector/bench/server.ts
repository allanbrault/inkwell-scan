// The benchmark's local server: scene specs over HTTP, the card art they name,
// the renderer page, and the review lab. `bun run bench:lab` serves the lab;
// bench/render.ts starts the same server on a free port and drives /render.
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DATA_DIR, GAME_LABELS, POOLS, ROOT, imageRoot, isPool, loadGame } from './catalog';
import { PRESETS } from './presets';
import { buildScene, catalogFingerprint, type AssetUrl } from './suite';

const PAGE_JS = join(ROOT, 'datagen/render/dist/page.js');
const LAB = join(ROOT, 'bench/lab');
const NOTES = join(ROOT, 'bench/review/notes.jsonl');

async function buildLab() {
  const r = await Bun.build({ entrypoints: [join(LAB, 'main.ts')], target: 'browser', format: 'esm', minify: false });
  if (!r.success) { for (const l of r.logs) console.error(l); throw new Error('lab build failed'); }
  return r.outputs[0].text();
}

export async function startServer(port = 0, opts: { lab?: boolean } = {}) {
  if (!existsSync(PAGE_JS)) throw new Error(`no ${PAGE_JS} -- run: bun run build:page`);
  const labJs = opts.lab ? await buildLab() : '';
  // The server hands out exactly the files a scene names: asset() registers
  // each one, and /asset serves nothing else.
  const served = new Set<string>();
  let base = '';
  const asset: AssetUrl = (p, kind) => {
    if (!p || !existsSync(p)) return kind === 'card' || kind === 'photo' ? `${base}/stand-in/${kind}.svg` : `${base}/stand-in/none`;
    const abs = resolve(p);
    served.add(abs);
    return `${base}/asset?p=${encodeURIComponent(abs)}`;
  };

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port,
    async fetch(req) {
      const u = new URL(req.url);
      const q = u.searchParams;
      switch (u.pathname) {
        case '/':
          return new Response(Bun.file(join(LAB, 'index.html')), { headers: { 'content-type': 'text/html; charset=utf-8' } });
        case '/lab.js':
          return new Response(labJs, { headers: { 'content-type': 'text/javascript' } });
        case '/render':
          return new Response('<!doctype html><meta charset="utf-8"><body style="margin:0;background:#111"><script src="/page.js"></script></body>',
            { headers: { 'content-type': 'text/html' } });
        case '/page.js':
          return new Response(Bun.file(PAGE_JS), { headers: { 'content-type': 'text/javascript', 'cache-control': 'no-cache' } });
        case '/favicon.ico':
          return new Response(null, { status: 204 });
        case '/asset': {
          const p = resolve(q.get('p') ?? '');
          if (!served.has(p)) return new Response('denied', { status: 403 });
          return new Response(Bun.file(p), { headers: { 'cache-control': 'max-age=86400' } });
        }
        // What a scene gets for a file this machine does not have: a blank
        // card (ignored by the scorer) or a plain photo, so the layout holds.
        case '/stand-in/card.svg':
          return new Response(STAND_IN_CARD, { headers: { 'content-type': 'image/svg+xml' } });
        case '/stand-in/photo.svg':
          return new Response(STAND_IN_PHOTO, { headers: { 'content-type': 'image/svg+xml' } });
        case '/api/meta':
          return Response.json({
            presets: PRESETS,
            games: POOLS.map((g) => {
              try {
                const c = loadGame(g);
                return { id: g, label: GAME_LABELS[g], prints: c.prints.length, indexed: c.indexed, missing: c.missing,
                  landscape: c.landscape.length, rows: c.rows.length, back: c.back ? asset(c.back, 'back') : null,
                  fingerprint: catalogFingerprint(c) };
              } catch (e) {
                return { id: g, label: GAME_LABELS[g], error: (e as Error).message };
              }
            }),
          });
        case '/api/scene': {
          const game = q.get('game');
          if (!isPool(game)) return new Response('unknown game', { status: 400 });
          try {
            const scene = buildScene(loadGame(game), Number(q.get('seed') ?? 1) >>> 0, q.get('preset') ?? '',
              Number(q.get('i') ?? 0), asset);
            return Response.json(scene);
          } catch (e) {
            return new Response((e as Error).message, { status: 400 });
          }
        }
        case '/api/note': {
          if (req.method !== 'POST') return new Response('POST only', { status: 405 });
          const note = await req.json();
          mkdirSync(join(ROOT, 'bench/review'), { recursive: true });
          appendFileSync(NOTES, JSON.stringify({ at: new Date().toISOString(), ...note }) + '\n');
          return Response.json({ ok: true });
        }
      }
      return new Response('not found', { status: 404 });
    },
  });
  base = `http://127.0.0.1:${server.port}`;
  return { server, base, asset };
}

const STAND_IN_CARD = '<svg xmlns="http://www.w3.org/2000/svg" width="630" height="880" viewBox="0 0 630 880">'
  + '<rect width="630" height="880" fill="#8a8f98"/><rect x="30" y="30" width="570" height="820" fill="none" stroke="#5c6068" stroke-width="12"/></svg>';
const STAND_IN_PHOTO = '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480" viewBox="0 0 640 480">'
  + '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#6b5f52"/><stop offset="1" stop-color="#3f4a55"/></linearGradient></defs>'
  + '<rect width="640" height="480" fill="url(#g)"/></svg>';

if (import.meta.main) {
  const port = Number(process.env.PORT ?? 4180);
  const { base } = await startServer(port, { lab: true });
  console.log(`benchmark lab: ${base}`);
  console.log(`cards from ${DATA_DIR} (print indexes) and ${imageRoot()} (art)`);
}
