# Contributing

Thanks for your interest. A few things work differently here than in most repositories.

## How this repository works

This repository is **exported** from Inkwell's main (private) repository, where the scan engine is developed alongside the apps that use it. In practice:

- Open issues and pull requests here as usual. CI (`.github/workflows/ci.yml`) runs `bun install --frozen-lockfile`, `bun run typecheck` and `bun run test` (every workspace), the parts' offline checks (`catalogs`, `recognition` and `lorcana --help`, `models list`, the recognizer's build, the detector's `check` and `test:unit`), and `bun run --cwd demo build`.
- Accepted pull requests are **squash-merged** here, then imported into the main repository with your authorship kept.
- Changes made upstream arrive here as periodic **"Sync from upstream"** commits. If one lands while your PR is open, rebase onto `main`.
- `package.json` is generated from the upstream manifest. If your change needs a dependency, say so in the PR and it will be applied by hand.

## Sign-off (DCO)

Every commit must be signed off, certifying the [Developer Certificate of Origin](https://developercertificate.org/):

```bash
git commit -s -m "fix: ..."
```

## Guidelines

- Keep a pull request to one change, with a test where one fits (`bun run test` from the root, or `bun test` in a workspace).
- Never commit card images, card databases or model weights. See the README's Assets section. Released models are attached to GitHub releases and listed in `models.json`.
