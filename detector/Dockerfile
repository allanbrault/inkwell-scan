# CUDA training image: ultralytics' own GPU image (torch + CUDA + ultralytics
# already resolved against each other), plus bun for the renderer and the
# pipeline, uv for the python venv, and the chromium the renderer drives.
#
#   docker compose build
#   docker compose run --rm card-detector bun run doctor
#   docker compose run --rm card-detector bun run cards --per-game 1500
#   docker compose run --rm card-detector bun run pipeline configs/gpu-24gb.yaml
#
# Pin a different ultralytics release with --build-arg ULTRALYTICS_TAG=8.4.146;
# `latest` tracks their newest CUDA build.
ARG ULTRALYTICS_TAG=latest
FROM ultralytics/ultralytics:${ULTRALYTICS_TAG}

ENV DEBIAN_FRONTEND=noninteractive \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    BUN_INSTALL=/usr/local \
    PYTHONUNBUFFERED=1

# ffmpeg for datagen/extract-frames.sh; the rest is what headless chromium
# needs before it will start (playwright's own `install-deps` list, trimmed).
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl unzip git ffmpeg \
      fonts-liberation fonts-noto-color-emoji libnss3 libnspr4 libatk1.0-0 \
      libatk-bridge2.0-0 libcups2 libdrm2 libxkbcommon0 libxcomposite1 \
      libxdamage1 libxfixes3 libxrandr2 libgbm1 libpango-1.0-0 libcairo2 \
      libasound2t64 libatspi2.0-0 xvfb \
    && rm -rf /var/lib/apt/lists/*

# bun (TypeScript: renderer, pipeline, label tool) and uv (python envs)
RUN curl -fsSL https://bun.sh/install | bash
COPY --from=ghcr.io/astral-sh/uv:latest /uv /usr/local/bin/uv

WORKDIR /app

# Only the manifests, so a source edit does not invalidate the dependency
# layer. Nothing here runs project code: no package.json script may be named
# `prepare`/`install`/`postinstall`, because bun would run it during this step,
# with no arguments, before `COPY . .` has put the repo in place. (The dataset
# builder is `bun run dataset` for exactly that reason.)
# The lockfile is optional: a checkout where this directory is one workspace of
# a bigger repo has its lockfile at that repo's root, outside this context.
COPY package.json bun.lock* ./
RUN if [ -f bun.lock ]; then bun install --frozen-lockfile; else bun install; fi

# Chromium for the renderer. On a GPU-less container it falls back to
# SwiftShader on its own; SOFTWARE_GL=1 forces it (see render/src/chromium.ts).
RUN bunx playwright-core install chromium

COPY . .

# The image already carries CUDA torch + ultralytics + cv2, so the venv the
# scripts expect is a thin overlay on the system packages: only the bits the
# image lacks are installed, and torch is never re-resolved (which is what
# would silently swap the CUDA build for a CPU one).
# `yolo` must be a VENV-bound entry point, not a symlink to the system one:
# the system script's shebang names the system interpreter, which cannot see
# train/.venv/lib, so `bun run export` would fail on `import onnx` deep inside
# ultralytics rather than at install time. This is ultralytics' own console
# script with the venv's python in the shebang.
RUN uv venv --python "$(command -v python3)" --system-site-packages train/.venv \
    && VIRTUAL_ENV=/app/train/.venv uv pip install --no-deps onnx onnxslim onnxruntime-gpu pyyaml \
    && printf '%s\n' \
        '#!/app/train/.venv/bin/python' \
        'import sys' \
        'from ultralytics.cfg import entrypoint' \
        'sys.exit(entrypoint())' > /app/train/.venv/bin/yolo \
    && chmod +x /app/train/.venv/bin/yolo \
    && /app/train/.venv/bin/yolo version \
    && /app/train/.venv/bin/python -c "import torch, ultralytics, cv2, onnx; print('torch', torch.__version__, 'cuda', torch.cuda.is_available())"

# Not installed here: the litert extra (model.tflite export). It would pull its
# own torch next to the image's CUDA build. The pipeline's litert stage reports
# that and carries on; export the .tflite outside the container with
# `bun run export:litert <best.pt> --imgsz 640`.

# assets/ data/ runs/ dist/ are mounted at run time (see docker-compose.yml).
VOLUME ["/app/assets", "/app/data", "/app/runs", "/app/dist"]

CMD ["bun", "run", "doctor"]
