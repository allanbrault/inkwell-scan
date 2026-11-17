import { readdir, mkdir, readFile, writeFile, stat } from "node:fs/promises";
import { join, dirname } from "node:path";

const ROOT = join(import.meta.dir, "../..");
const ASSETS = process.env.CARD_DETECTOR_ASSETS ?? join(ROOT, "assets");
const REAL = join(ASSETS, "real", "frames");
const LABELS = join(ASSETS, "real", "labels");
const PRED_PATH = join(ASSETS, "real", "pred.json");
const PORT = Number(process.env.LABEL_PORT ?? 3190);

type Quad = { corners: [number, number][]; conf?: number };
type Pred = Record<string, { w: number; h: number; cards: Quad[] }>;

let pred: Pred = {};
try { pred = JSON.parse(await readFile(PRED_PATH, "utf8")); } catch { console.warn(`no ${PRED_PATH}; starting with no pre-filled quads`); }

async function listFrames(): Promise<string[]> {
  const sets = (await readdir(REAL, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  const buckets: string[][] = [];
  for (const s of sets) {
    const files = (await readdir(join(REAL, s))).filter((f) => /\.jpe?g$/i.test(f)).sort();
    buckets.push(files.map((f) => `${s}/${f}`));
  }
  const out: string[] = [];
  for (let i = 0; ; i++) {
    let any = false;
    for (const b of buckets) if (i < b.length) { out.push(b[i]); any = true; }
    if (!any) break;
  }
  return out;
}
const FRAMES = await listFrames();

const labelPath = (key: string, ext: string) => join(LABELS, key.replace(/\.jpe?g$/i, ext));

async function readLabel(key: string) {
  try { return JSON.parse(await readFile(labelPath(key, ".json"), "utf8")); } catch { return null; }
}

function toTxt(cards: Quad[], w: number, h: number) {
  return cards.map(({ corners }) => {
    const xs = corners.map((c) => c[0]), ys = corners.map((c) => c[1]);
    const x0 = Math.max(0, Math.min(...xs)), x1 = Math.min(w, Math.max(...xs));
    const y0 = Math.max(0, Math.min(...ys)), y1 = Math.min(h, Math.max(...ys));
    const n = (v: number) => Math.min(1, Math.max(0, v)).toFixed(6);
    const bb = [n((x0 + x1) / 2 / w), n((y0 + y1) / 2 / h), n((x1 - x0) / w), n((y1 - y0) / h)];
    const kp = corners.flatMap(([x, y]) => [n(x / w), n(y / h), "2"]);
    return ["0", ...bb, ...kp].join(" ");
  }).join("\n") + (cards.length ? "\n" : "");
}

const json = (d: unknown) => new Response(JSON.stringify(d), { headers: { "content-type": "application/json" } });

Bun.serve({
  port: PORT,
  idleTimeout: 60,
  async fetch(req) {
    const url = new URL(req.url);
    const key = url.searchParams.get("key") ?? "";
    if (url.pathname === "/") return new Response(Bun.file(join(import.meta.dir, "index.html")));
    if (url.pathname === "/api/frames") {
      const items = await Promise.all(FRAMES.map(async (k) => {
        const l = await readLabel(k);
        return { key: k, status: l?.status ?? null };
      }));
      return json({ frames: items });
    }
    if (url.pathname === "/api/frame") {
      return json({ key, pred: pred[key] ?? null, label: await readLabel(key) });
    }
    if (url.pathname === "/img") {
      const f = Bun.file(join(REAL, key));
      return (await f.exists()) ? new Response(f) : new Response("404", { status: 404 });
    }
    if (url.pathname === "/api/save" && req.method === "POST") {
      const b = (await req.json()) as { key: string; status: string; cards: Quad[]; w?: number; h?: number };
      const w = b.w || pred[b.key]?.w, h = b.h || pred[b.key]?.h;
      if (b.status === "skipped") return json({ ok: true, skipped: true });
      const cards = b.status === "empty" ? [] : b.cards ?? [];
      await mkdir(dirname(labelPath(b.key, ".json")), { recursive: true });
      await writeFile(labelPath(b.key, ".json"), JSON.stringify({ status: b.status, cards }, null, 1));
      if (!w || !h) return json({ ok: false, error: "unknown image size; txt not written" });
      await writeFile(labelPath(b.key, ".txt"), toTxt(cards, w, h));
      return json({ ok: true });
    }
    return new Response("not found", { status: 404 });
  },
});
console.log(`labelling ${FRAMES.length} frames -> http://localhost:${PORT}/`);
