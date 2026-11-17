#!/usr/bin/env python3
"""Train a card embedder for one game.

    recog/.venv/bin/python recog/train.py --game lorcana --hours 8

Data: the game's index (recog/index.py), the art on disk it points at, and any
recog renders (`bun run gen -- --scenario recog --game <game>`, default dir
recog/work/<game>/renders). Renders are optional: without them every view comes
from the art stream, which is a fine first run and a worse final one.

Output, in recog/work/<game>/runs/<run>/:
    config.json     every argument, the class -> group mapping size, the index hash
    metrics.jsonl   one line per validation (and a loss line every --log-every steps)
    last.pt         the latest state (model, ArcFace head, optimiser, step) -- resumable
    best.pt         the checkpoint with the best mean top-1 over the seen-card sets

Time: --hours fits the LR schedule to the clock (like ultralytics `time=`): after
a warm-up it measures steps/s and shrinks the planned step count so the cosine
schedule ends when the time does. Ctrl-C saves last.pt; --resume picks it up.
"""
from __future__ import annotations

import argparse
import json
import math
import signal
import sys
import time
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as F
from torch.utils.data import DataLoader

from bankio import correct, match
from common import GAMES, Index, build_art_cache, card_backs, pick_device, work_root
from data import NEG_BACK, PKSampler, TrainSet, load_renders, worker_init
from augment import Geometry
from gpu_augment import finish_batch, resize_only
from realcrops import RealCrops
from embedding import build_bank, embed, query_sets
from losses import ArcFace, clean_infonce, negative_hinge
from model import BACKBONES, Embedder


def parse() -> argparse.Namespace:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--game", required=True, choices=GAMES)
    ap.add_argument("--run", default=None, help="run name (default: <backbone>-<dim>-<date>)")
    ap.add_argument("--renders", nargs="*", default=None, help="render dirs (default: work/<game>/renders*)")
    ap.add_argument("--hours", type=float, default=0, help="stop and fit the schedule to this budget")
    ap.add_argument("--epochs", type=int, default=40)
    ap.add_argument("--steps-per-epoch", type=int, default=500)
    ap.add_argument("--p", type=int, default=48, help="identity groups per batch")
    ap.add_argument("--k", type=int, default=4, help="degraded views per group (plus one clean anchor)")
    ap.add_argument("--render-prob", type=float, default=0.6, help="share of views drawn from renders when a card has some")
    ap.add_argument("--backbone", default="mobilenet_v3_small", choices=sorted(BACKBONES))
    ap.add_argument("--dim", type=int, default=128)
    ap.add_argument("--no-pretrained", action="store_true", help="random init instead of ImageNet weights")
    ap.add_argument("--init", default=None,
                    help="start from this checkpoint's embedder (e.g. another game's best.pt) instead of ImageNet; "
                         "the ArcFace head is new, since the classes are this game's")
    ap.add_argument("--lr", type=float, default=1e-3)
    ap.add_argument("--wd", type=float, default=5e-4)
    ap.add_argument("--warmup", type=int, default=300, help="linear LR warm-up steps")
    ap.add_argument("--arc-s", type=float, default=32.0)
    ap.add_argument("--arc-m", type=float, default=0.2)
    ap.add_argument("--nce-weight", type=float, default=0.5)
    ap.add_argument("--nce-t", type=float, default=0.07)
    ap.add_argument("--neg-share", type=float, default=0.08, help="share of a batch that is negatives (0 = none)")
    ap.add_argument("--neg-weight", type=float, default=1.0)
    ap.add_argument("--neg-margin", type=float, default=0.55, help="a negative's best card similarity stays under this")
    ap.add_argument("--back-margin", type=float, default=0.5)
    ap.add_argument("--back-weight", type=float, default=4.0, help="weight of a card back among the negatives")
    ap.add_argument("--val-frac", type=float, default=0.05, help="share of renders kept for validation")
    ap.add_argument("--val-limit", type=int, default=1500, help="max queries per validation set")
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--device", default="auto", help="auto | cuda | mps | cpu")
    ap.add_argument("--gpu-aug", choices=("auto", "on", "off"), default="auto",
                    help="run augment.finish on the device (gpu_augment.py); auto = on CUDA")
    ap.add_argument("--no-art-cache", action="store_true",
                    help="decode every print's art each time instead of the 240x334 cache")
    ap.add_argument("--box-crop", type=float, default=0.0,
                    help="share of render / art views cut as the runtime's BOX crop (jittered, squashed, "
                         "upright quarter turn) instead of a quad warp; 0 = off")
    ap.add_argument("--corner-jitter", choices=("gauss", "pcft2"), default="gauss",
                    help="quad warps: the original Gaussian corner error + loosened box, or a real detector's measured, "
                         "heavy-tailed error (augment.PCFT2_*)")
    ap.add_argument("--real-crops", default=None,
                    help="a realcrops.py dataset (labels.jsonl + crops): its non-holdout faces become training views, "
                         "its non-holdout negatives join the negatives")
    ap.add_argument("--real-share", type=float, default=0.15,
                    help="with --real-crops: share of a batch's classes drawn from the real-crop classes "
                         "(3 in 4 of their views real)")
    ap.add_argument("--real-neg-share", type=float, default=0.3,
                    help="with --real-crops: share of the negatives that are real crops")
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--log-every", type=int, default=50)
    ap.add_argument("--resume", action="store_true", help="continue the run's last.pt")
    ap.add_argument("--max-steps", type=int, default=0, help="hard cap on steps (smoke tests)")
    return ap.parse_args()


def default_render_dirs(game: str) -> list[Path]:
    return sorted(p for p in (work_root() / game).glob("renders*") if p.is_dir())


@torch.no_grad()
def validate(model, index, renders, args, device) -> dict:
    """Clean-art bank (one view per print, cheap) against the query sets."""
    bank = build_bank(model, index, device, views=1)
    out = {}
    for qs in query_sets(index, renders, args.val_frac, limit=args.val_limit):
        q = embed(model, qs.loaders, device)
        m = match(bank, q)
        if qs.name == "negative":       # no right answer: how card-like do non-cards look?
            out[qs.name] = {"n": len(qs), "score_median": round(float(np.median(m.score)), 4),
                            "over_0.6": round(float((m.score >= 0.6).mean()), 4)}
            continue
        ok = correct(bank, m.best, qs.rows)
        out[qs.name] = {"top1": round(float(ok.mean()), 4), "n": len(qs),
                        "margin_right": round(float(m.margin[ok].mean()) if ok.any() else 0.0, 4),
                        "score_wrong": round(float(m.score[~ok].mean()) if (~ok).any() else 0.0, 4)}
    model.train()
    return out


def main() -> None:
    args = parse()
    torch.manual_seed(args.seed)
    device = pick_device(args.device)
    index = Index.load(args.game)
    dirs = [Path(d) for d in args.renders] if args.renders is not None else default_render_dirs(args.game)
    renders = load_renders(dirs, index)
    gpu_aug = args.gpu_aug == "on" or (args.gpu_aug == "auto" and device.type == "cuda")
    if not args.no_art_cache:
        t = time.time()
        new = build_art_cache(args.game, [p["image"] for p in index.prints] + [str(b) for b in card_backs(args.game)],
                              workers=max(1, args.workers))
        print(f"art cache: {new} new in {time.time() - t:.0f}s")
    geometry = None
    if args.box_crop > 0 or args.corner_jitter != "gauss":
        geometry = Geometry(box_prob=args.box_crop, heavy_corners=args.corner_jitter == "pcft2")
    real = RealCrops.load(args.real_crops) if args.real_crops else None
    ds = TrainSet(index, renders, args.val_frac, gpu_finish=gpu_aug, geometry=geometry, real=real,
                  real_neg_share=args.real_neg_share if real else 0.0)
    if real is not None:
        print(f"real crops: {sum(map(len, ds.real_by_class))} faces in {sum(1 for r in ds.real_by_class if r)} classes, "
              f"{len(ds.real_negs)} negatives (holdout groups left out) from {args.real_crops}")
    with_renders = sum(1 for r in ds.renders_by_class if r)
    print(f"{args.game}: {len(index.prints)} prints, {ds.classes} trainable groups "
          f"({with_renders} with renders), {len(renders)} renders from {[str(d) for d in dirs] or 'nowhere'}")
    print(f"device {device}, backbone {args.backbone}{' (random init)' if args.no_pretrained else ' (ImageNet)'}, "
          f"batch {min(args.p, ds.classes)} x ({args.k}+1), finish on {'the device' if gpu_aug else 'the loader'}")
    if ds.classes < 2:
        sys.exit("need at least two trainable identity groups")

    run = args.run or f"{args.backbone}-{args.dim}-{time.strftime('%Y%m%d-%H%M')}"
    out = work_root() / args.game / "runs" / run
    out.mkdir(parents=True, exist_ok=True)

    model = Embedder(args.dim, args.backbone, pretrained=not args.no_pretrained and not args.init).to(device)
    if args.init and not (args.resume and (out / "last.pt").exists()):
        start = torch.load(args.init, map_location=device, weights_only=False)
        if start["config"]["backbone"] != args.backbone or start["config"]["dim"] != args.dim:
            sys.exit(f"--init {args.init} is a {start['config']['backbone']}-{start['config']['dim']}, "
                     f"not a {args.backbone}-{args.dim}")
        model.load_state_dict(start["model"])
        print(f"embedder initialised from {args.init} (step {start['step']}, game {start['config'].get('game')})")
    head = ArcFace(args.dim, ds.classes, args.arc_s, args.arc_m).to(device)
    opt = torch.optim.AdamW([
        {"params": model.parameters(), "lr": args.lr},
        {"params": head.parameters(), "lr": args.lr * 10},     # the class centres start random
    ], weight_decay=args.wd)
    planned = args.epochs * args.steps_per_epoch
    step, best_score = 0, -1.0

    last = out / "last.pt"
    if args.resume and last.exists():
        ck = torch.load(last, map_location=device, weights_only=False)
        model.load_state_dict(ck["model"]); head.load_state_dict(ck["head"]); opt.load_state_dict(ck["opt"])
        step, planned, best_score = ck["step"], ck["planned"], ck.get("best_score", -1.0)
        print(f"resumed {last} at step {step}/{planned}")
    elif args.resume:
        print(f"nothing to resume at {last}, starting fresh")

    config = {k: v for k, v in vars(args).items()}
    config.update(run=run, classes=ds.classes, prints=len(index.prints), renders=len(renders),
                  render_dirs=[str(d) for d in dirs], input="RGB [0,1] NCHW 3x224x160, upright 240x334 warp resized INTER_AREA")
    (out / "config.json").write_text(json.dumps(config, indent=2))
    log = open(out / "metrics.jsonl", "a")

    def lr_factor(s: int) -> float:
        if s < args.warmup:
            return (s + 1) / args.warmup
        t = min(1.0, (s - args.warmup) / max(1, planned - args.warmup))
        return 0.02 + 0.98 * 0.5 * (1 + math.cos(math.pi * t))

    def save(path: Path) -> None:
        torch.save({"model": model.state_dict(), "head": head.state_dict(), "opt": opt.state_dict(),
                    "step": step, "planned": planned, "best_score": best_score,
                    "config": {"dim": args.dim, "backbone": args.backbone, "game": args.game, "run": run}}, path)

    stop = {"now": False}

    def on_signal(*_):
        print("\ninterrupted -- saving last.pt after this step")
        stop["now"] = True
    signal.signal(signal.SIGINT, on_signal)

    if args.max_steps:
        planned = min(planned, args.max_steps)
    sampler = PKSampler(ds, args.p, args.k, args.render_prob, steps=10**9, seed=args.seed, start_step=step,
                        neg_share=args.neg_share, real_share=args.real_share if real else 0.0)
    loader = DataLoader(ds, batch_sampler=sampler, num_workers=args.workers, worker_init_fn=worker_init,
                        persistent_workers=args.workers > 0, prefetch_factor=4 if args.workers else None,
                        pin_memory=device.type == "cuda")
    use_amp = device.type == "cuda"
    scaler = torch.amp.GradScaler("cuda", enabled=use_amp)
    model.train(); head.train()
    t0, step0, refit = time.time(), step, False
    val_time = 0.0      # validations are left out of the refit's steps/s (a resume can land one in its first 100 steps)
    running = {"loss": 0.0, "arc": 0.0, "nce": 0.0, "neg": 0.0, "n": 0}

    for x, y, is_clean, strength in loader:
        if step >= planned or stop["now"]:
            break
        for g in opt.param_groups:
            g["lr"] = g.setdefault("initial_lr", g["lr"]) * lr_factor(step)
        x, y, is_clean = x.to(device, non_blocking=True), y.to(device), is_clean.to(device)
        x = (finish_batch(x, strength.numpy(), np.random.default_rng((args.seed, step, 7))) if gpu_aug
             else resize_only(x))
        with torch.autocast("cuda", dtype=torch.float16, enabled=use_amp):
            e = model(x)
        e = e.float()
        pos = y >= 0
        view, anchor = pos & ~is_clean, pos & is_clean
        arc = head(e[pos], y[pos])
        nce = clean_infonce(e[view], y[view], e[anchor], y[anchor], args.nce_t)
        loss = arc + args.nce_weight * nce
        if (~pos).any():
            cards = torch.cat([e[anchor], F.normalize(head.weight, dim=1).detach()])
            neg = negative_hinge(e[~pos], y[~pos] == NEG_BACK, cards, args.neg_margin, args.back_margin, args.back_weight)
            loss = loss + args.neg_weight * neg
        else:
            neg = torch.zeros((), device=device)
        opt.zero_grad(set_to_none=True)
        scaler.scale(loss).backward()
        scaler.step(opt); scaler.update()
        step += 1
        running["loss"] += loss.item(); running["arc"] += arc.item(); running["nce"] += nce.item()
        running["neg"] += neg.item(); running["n"] += 1

        # fit the schedule to the clock once the speed is known
        if args.hours and not refit and step - step0 == 100:
            rate = (step - step0) / max(1e-6, time.time() - t0 - val_time)
            budget = int(rate * args.hours * 3600 * 0.93) + step0     # headroom for validations
            planned = max(step + 1, min(planned, budget))
            refit = True
            print(f"{rate:.2f} steps/s -> schedule fitted to {planned} steps ({args.hours} h)")

        if step % args.log_every == 0:
            n = running["n"]
            line = {"step": step, "lr": round(opt.param_groups[0]["lr"], 7), **{k: round(running[k] / n, 4) for k in ("loss", "arc", "nce", "neg")},
                    "steps_per_s": round((step - step0) / (time.time() - t0), 3)}
            print(json.dumps(line)); log.write(json.dumps(line) + "\n"); log.flush()
            running = {"loss": 0.0, "arc": 0.0, "nce": 0.0, "neg": 0.0, "n": 0}

        if step % args.steps_per_epoch == 0 or step >= planned or stop["now"]:
            tv = time.time()
            v = validate(model, index, renders, args, device)
            val_time += time.time() - tv
            # model selection uses trained cards only: picking on the unseen sets
            # would make their numbers optimistic
            seen = [v[k]["top1"] for k in ("render-seen", "scene-seen", "art-seen") if k in v]
            score = float(np.mean(seen))
            line = {"step": step, "epoch": step / args.steps_per_epoch, "val": v}
            print(json.dumps(line)); log.write(json.dumps(line) + "\n"); log.flush()
            if score > best_score:
                best_score = score
                save(out / "best.pt")
                print(f"  new best seen top-1 {score:.4f} -> best.pt")
            save(last)
    save(last)
    print(f"done at step {step}. run: {out}")


if __name__ == "__main__":
    main()
