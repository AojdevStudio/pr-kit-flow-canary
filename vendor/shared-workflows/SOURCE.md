# Vendored gate of record

Built with `bun scripts/pr-kit-release.ts build-public` from AojdevStudio/shared-workflows at
81d9c3a68a2afe0bdd96cbcdbe3184b6995c2b02 (pull request 17, branch `delivery/f2-gate`). This canary is public and
shared-workflows is private, so a workflow here cannot `uses:` that repo. `.github/workflows/pr-kit.yml` runs this
copy by its commit SHA instead. Each gate run logs `pr-kit-revision: {...,"digest":...,"verified":true}`; the digest
must equal `packages/pr-kit/RELEASE.json` at that shared-workflows commit:
`sha256:5f:78:be:8f:a7:5c:8d:4d:e5:3b:75:21:87:53:00:81:0d:5c:80:ea:62:eb:ff:9c:25:34:45:9b:d5:03:74:30`.
