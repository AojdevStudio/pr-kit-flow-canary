# Vendored gate of record

Built with `bun scripts/pr-kit-release.ts build-public --out <dir> --repo .` from AojdevStudio/shared-workflows at
`cc477f4b3339add66f8d4726443cd4252e518f0a` (`main` after pull requests 24, 25 and 26). This is the whole public
bundle, copied unchanged; no file here is edited by hand. To refresh it, build the bundle again at a newer commit,
replace this folder, and update this file.

This canary is public and shared-workflows is private, so a workflow here cannot `uses:` that repo.
`.github/workflows/pr-kit.yml` runs this copy by this repo's commit SHA instead. Each gate run logs
`pr-kit-revision: {...,"version":"1.1.0","digest":...,"verified":true}`; the digest must equal
`packages/pr-kit/RELEASE.json` here and at the source commit:
`sha256:eb:a2:44:f1:c3:ee:ff:57:8d:b1:ff:94:14:64:fe:c3:9e:6c:3e:60:54:b0:fb:46:d9:c0:ff:f5:3f:ba:81:10`.

Files (14), paths relative to this folder:

- `.github/actions/merge-danger/action.yml`
- `.github/actions/pr-kit/action.yml`
- `.github/actions/pr-kit/gate/action.yml`
- `packages/pr-kit/RELEASE.json`
- `packages/pr-kit/check.ts`
- `packages/pr-kit/contract.ts`
- `packages/pr-kit/evidence.ts`
- `packages/pr-kit/flow.ts`
- `packages/pr-kit/gate.ts`
- `packages/pr-kit/release.ts`
- `packages/pr-kit/rubric.ts`
- `packages/pr-kit/score.ts`
- `templates/merge-danger-public-caller.yml`
- `templates/pr-kit-public-caller.yml`

This repo's workflows use only `.github/actions/pr-kit/gate`. The `PR body contract` job still runs this repo's own
checker in `.claude/skills/open-pr/`.
