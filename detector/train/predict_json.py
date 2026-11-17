#!/usr/bin/env python3
"""Run a pose detector over real frames and write one JSON of quads for the labelling tool.

    train/.venv/bin/python train/predict_json.py <weights.pt> <frames-root> --out assets/real/pred.json [--imgsz 640] [--conf 0.25]

Output: { "<set>/<frame>.jpg": {"w": W, "h": H, "cards": [{"corners": [[x,y]x4], "conf": c}]} }
Corners are pixel coordinates in the model's keypoint order (TL,TR,BR,BL as trained).
"""
import argparse, json, sys
from pathlib import Path

from paths import auto_device
from ultralytics import YOLO

IMG_EXT = {'.jpg', '.jpeg', '.png'}

ap = argparse.ArgumentParser()
ap.add_argument('weights'); ap.add_argument('root')
ap.add_argument('--out', required=True); ap.add_argument('--imgsz', type=int, default=640)
ap.add_argument('--conf', type=float, default=0.25); ap.add_argument('--device', default='auto')
a = ap.parse_args()
a.device = auto_device(a.device)

root = Path(a.root)
frames = sorted(p for p in root.rglob('*') if p.suffix.lower() in IMG_EXT)
model = YOLO(a.weights)
out = {}
for i in range(0, len(frames), 16):
    batch = frames[i:i + 16]
    for p, r in zip(batch, model.predict([str(b) for b in batch], imgsz=a.imgsz, conf=a.conf, device=a.device, verbose=False)):
        key = str(p.relative_to(root))
        h, w = r.orig_shape
        cards = []
        if r.keypoints is not None and r.boxes is not None:
            kp = r.keypoints.xy.cpu().numpy()
            confs = r.boxes.conf.cpu().numpy()
            for q, c in zip(kp, confs):
                if q.shape[0] < 4:
                    continue
                cards.append({'corners': [[float(x), float(y)] for x, y in q[:4]], 'conf': float(c)})
        out[key] = {'w': int(w), 'h': int(h), 'cards': cards}
    print(f'{min(i + 16, len(frames))}/{len(frames)}', file=sys.stderr)
Path(a.out).write_text(json.dumps(out))
print(f'{len(out)} frames -> {a.out}')
