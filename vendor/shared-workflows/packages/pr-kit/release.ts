/**
 * Release metadata, SHA-256 integrity verification, and auditable resolved-revision logging
 * for the centrally released PR kit.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const RELEASE_FILES = [
  "check.ts",
  "contract.ts",
  "evidence.ts",
  "flow.ts",
  "gate.ts",
  "release.ts",
  "rubric.ts",
  "score.ts",
] as const;

export const REVISION_PREFIX = "pr-kit-revision: ";
export const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
export const CHANNEL_RE = /^v\d+$/u;
export const DIGEST_RE = /^sha256:(?:[0-9a-f]{2}:){31}[0-9a-f]{2}$/u;

export interface ReleaseManifest {
  readonly version: string;
  readonly channel: string;
  readonly digest: string;
}

export interface RevisionRecord {
  readonly repo: string;
  readonly ref: string;
  readonly version: string;
  readonly channel: string;
  readonly digest: string;
  readonly verified: boolean;
}

const sha256Hex = (data: string | Uint8Array): string => new Bun.CryptoHasher("sha256").update(data).digest("hex");
export const formatFingerprint = (hex: string): string => `sha256:${hex.replaceAll(/(..)(?=.)/gu, "$1:")}`;

/** Deterministic SHA-256 digest of the canonical PR kit rule modules in `dir`. */
export function computePackageDigest(dir: string): string {
  const payload = [...RELEASE_FILES]
    .toSorted()
    .map((file) => `${file}\n${sha256Hex(readFileSync(join(dir, file)))}\n`)
    .join("");
  return formatFingerprint(sha256Hex(payload));
}

export function readReleaseManifest(dir: string): ReleaseManifest {
  const path = join(dir, "RELEASE.json");
  if (!existsSync(path)) throw new Error(`Missing release manifest at ${path}`);
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Invalid RELEASE.json at ${path}`);
  }
  const obj = parsed as Record<string, unknown>;
  const version = typeof obj.version === "string" ? obj.version : "";
  const channel = typeof obj.channel === "string" ? obj.channel : "";
  const digest = typeof obj.digest === "string" ? obj.digest : "";
  if (!SEMVER_RE.test(version) || !CHANNEL_RE.test(channel) || !DIGEST_RE.test(digest)) {
    throw new Error(`Malformed RELEASE.json at ${path}: version=${version}, channel=${channel}`);
  }
  return { version, channel, digest };
}

export function verifyPackageIntegrity(dir: string): { ok: true; manifest: ReleaseManifest } | { ok: false; expected: string; actual: string; manifest: ReleaseManifest } {
  const manifest = readReleaseManifest(dir);
  const actual = computePackageDigest(dir);
  if (actual !== manifest.digest) return { ok: false, expected: manifest.digest, actual, manifest };
  return { ok: true, manifest };
}

/** Structured, auditable revision record emitted by every hosted pr-kit / merge-danger run. */
export function revisionLine(dir: string, env: Readonly<Record<string, string | undefined>> = process.env): string {
  const check = verifyPackageIntegrity(dir);
  const record: RevisionRecord = {
    repo: env.GITHUB_ACTION_REPOSITORY ?? "local",
    ref: env.GITHUB_ACTION_REF ?? "local",
    version: check.manifest.version,
    channel: check.manifest.channel,
    digest: check.ok ? check.manifest.digest : check.actual,
    verified: check.ok,
  };
  return `${REVISION_PREFIX}${JSON.stringify(record)}`;
}
