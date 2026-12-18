#!/usr/bin/env bun
/**
 * Unified PR body, visual evidence, and Flow model checker.
 *
 *   bun check.ts <body.md> [--title "..."] [--draft] [--base <ref>] [--head <sha>] [--attach <file[#alt]>...] [--files <json>] [--ui-include <globs>] [--ui-exclude <globs>] [--require-caption]
 *   bun check.ts --event "$GITHUB_EVENT_PATH"
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import {
  checkPullRequest,
  FLOW_LIST,
  FLOW_LIST_BYTES,
  flowListTooLarge,
  flowListViolations,
  formatViolations,
  type PullRequest,
  type PullRequestEvidenceContext,
} from "./contract";
import {
  fileUiGlobOf,
  parseGlobs,
  parsePrKitConfig,
  parseRequireCaptionEnv,
  resolveEvidenceSettings,
  type ChangedFile,
  type CommitFiles,
  type LocalAttachment,
  type PrKitConfig,
} from "./evidence";
import { checkModel, installEverystate, LIMITS, readAtCommit, RunLimit, TooLarge, type Head, type RunBudget } from "./flow";
import { revisionLine } from "./release";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    title: { type: "string" },
    draft: { type: "boolean" },
    event: { type: "string" },
    base: { type: "string" },
    head: { type: "string" },
    files: { type: "string" },
    attach: { type: "string", multiple: true },
    "ui-include": { type: "string" },
    "ui-exclude": { type: "string" },
    "require-caption": { type: "boolean" },
  },
});

const MAX_PR_FILES = 3000;
const MAX_COMMIT_FILE_PAGES = 30;
const MISSING_GIT_PATH = /(?:Not a valid object name|does not exist in|exists on disk, but not in)/iu;

type Fields = Record<string, unknown>;
const fieldsOf = (x: unknown): Fields | undefined => (typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Fields) : undefined);

function pullRequestOf(fields: Fields, evidence?: PullRequestEvidenceContext): PullRequest {
  const { title, body, draft } = fields;
  return {
    title: typeof title === "string" ? title : "",
    body: typeof body === "string" ? body : "",
    draft: draft === true,
    evidence,
  };
}

function parseLocalAttachments(specs: readonly string[] | undefined): LocalAttachment[] {
  return (specs ?? []).map((spec) => {
    const hash = spec.indexOf("#");
    const path = hash >= 0 ? spec.slice(0, hash) : spec;
    const alt = hash >= 0 ? spec.slice(hash + 1) : undefined;
    const exists = existsSync(path);
    const sizeBytes = exists ? statSync(path).size : 0;
    return { path, alt, exists, sizeBytes };
  });
}

function parseGitDiffFiles(baseRef: string): ChangedFile[] {
  const names = Bun.spawnSync(["git", "diff", "--name-only", `${baseRef}...HEAD`], { stdout: "pipe", stderr: "pipe" });
  if (names.exitCode !== 0) {
    throw new Error(`git diff --name-only ${baseRef}...HEAD failed: ${names.stderr.toString().trim()}`);
  }
  const paths = names.stdout.toString().split(/\r?\n/u).map((p) => p.trim()).filter(Boolean);
  return paths.map((path) => {
    const patchRes = Bun.spawnSync(["git", "diff", `${baseRef}...HEAD`, "--", path], { stdout: "pipe", stderr: "pipe" });
    if (patchRes.exitCode !== 0) {
      throw new Error(`git diff ${baseRef}...HEAD -- ${path} failed: ${patchRes.stderr.toString().trim()}`);
    }
    return { path, patch: patchRes.stdout.toString() };
  });
}

/** A malformed gateProtected is a warning here, not a failure, so the pull request that fixes it can pass. */
function warnOf(config: PrKitConfig): PrKitConfig {
  if (config.gateProtectedWarning !== undefined) console.log(`pr-kit: warning. ${config.gateProtectedWarning}`);
  return config;
}

function readGitBaseConfig(baseRef: string): PrKitConfig | undefined {
  const verify = Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`], { stdout: "pipe", stderr: "pipe" });
  if (verify.exitCode !== 0) throw new Error(`Cannot verify base ref ${baseRef} for .github/pr-kit.json.`);
  const kind = Bun.spawnSync(["git", "cat-file", "-t", `${baseRef}:.github/pr-kit.json`], { stdout: "pipe", stderr: "pipe" });
  if (kind.exitCode !== 0) {
    const err = kind.stderr.toString().trim();
    if (MISSING_GIT_PATH.test(err)) return undefined;
    throw new Error(`Could not inspect .github/pr-kit.json on ${baseRef}: ${err || `exit ${kind.exitCode}`}`);
  }
  const type = kind.stdout.toString().trim();
  if (type !== "blob") throw new Error(`.github/pr-kit.json on ${baseRef} is a ${type}, not a regular file.`);
  const raw = Bun.spawnSync(["git", "show", `${baseRef}:.github/pr-kit.json`], { stdout: "pipe", stderr: "pipe" });
  if (raw.exitCode !== 0) throw new Error(`Could not read .github/pr-kit.json on ${baseRef}: ${raw.stderr.toString().trim()}`);
  return warnOf(parsePrKitConfig(raw.stdout.toString(), `${baseRef}:.github/pr-kit.json`));
}

function parseChangedFileEntries(entry: unknown, what: string): ChangedFile[] {
  const obj = fieldsOf(entry);
  if (!obj || typeof obj.filename !== "string") {
    throw new Error(`GitHub returned a malformed ${what} entry without a string "filename", so UI classification cannot be verified.`);
  }
  const patch = typeof obj.patch === "string" ? obj.patch : undefined;
  const out: ChangedFile[] = [{ path: obj.filename, patch }];
  if (typeof obj.previous_filename === "string" && obj.previous_filename !== obj.filename) {
    out.push({ path: obj.previous_filename, patch: undefined });
  }
  return out;
}

interface EventPr {
  pr: PullRequest;
  read: Head;
  base: Head;
  headReadable(): Promise<void>;
}

async function fetchPages(get: (endpoint: string) => Promise<unknown>, endpoint: string): Promise<unknown[]> {
  const out: unknown[] = [];
  for (let page = 1; ; page++) {
    const sep = endpoint.includes("?") ? "&" : "?";
    // oxlint-disable-next-line eslint/no-await-in-loop
    const batch = await get(`${endpoint}${sep}per_page=100&page=${page}`);
    if (!Array.isArray(batch)) throw new Error(`Expected array for ${endpoint}`);
    out.push(...batch);
    if (batch.length < 100) return out;
  }
}

async function fetchCommitFiles(get: (endpoint: string) => Promise<unknown>, sha: string): Promise<CommitFiles> {
  const files: ChangedFile[] = [];
  let parents = 1;
  for (let page = 1; page <= MAX_COMMIT_FILE_PAGES; page++) {
    // oxlint-disable-next-line eslint/no-await-in-loop
    const detail = fieldsOf(await get(`commits/${sha}?per_page=100&page=${page}`));
    if (!detail || !Array.isArray(detail.files) || !Array.isArray(detail.parents)) {
      throw new Error(`GitHub returned malformed commit details for ${sha} (page ${page}), so UI freshness cannot be verified.`);
    }
    parents = detail.parents.length;
    for (const entry of detail.files) {
      files.push(...parseChangedFileEntries(entry, `commit ${sha} file`));
    }
    if (detail.files.length < 100) return { files, parents, truncated: false };
  }
  return { files, parents, truncated: true };
}

async function readDefaultBranchConfig(
  api: string,
  repo: string,
  defaultBranch: string,
  token: string,
): Promise<PrKitConfig | undefined> {
  const headers = { Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" };
  const res = await fetch(`${api}/repos/${repo}/contents/.github/pr-kit.json?ref=${encodeURIComponent(defaultBranch)}`, {
    headers: { ...headers, Accept: "application/vnd.github.raw+json" },
  });
  if (res.status === 404) {
    // GitHub answers 404 both for an absent file and for an unreadable ref; confirm the default branch exists.
    const refRes = await fetch(`${api}/repos/${repo}/git/ref/heads/${encodeURIComponent(defaultBranch)}`, {
      headers: { ...headers, Accept: "application/vnd.github+json" },
    });
    if (!refRes.ok) {
      throw new Error(
        `GitHub answered 404 for .github/pr-kit.json on ${defaultBranch} and ${refRes.status} for default branch ref; refusing to fall back to default UI policy.`,
      );
    }
    return undefined;
  }
  if (!res.ok) {
    throw new Error(`GitHub answered ${res.status} for .github/pr-kit.json on ${defaultBranch}: ${(await res.text()).split("\n")[0] ?? ""}`);
  }
  return warnOf(parsePrKitConfig(await res.text(), `${repo}@${defaultBranch}:.github/pr-kit.json`));
}

async function fromEvent(path: string): Promise<EventPr> {
  const event = fieldsOf(JSON.parse(readFileSync(path, "utf8")));
  const pr = fieldsOf(event?.pull_request);
  const number = pr?.number;
  const head = fieldsOf(pr?.head)?.sha;
  const repoObj = fieldsOf(event?.repository);
  const repo = repoObj?.full_name;
  if (typeof number !== "number" || typeof head !== "string" || typeof repo !== "string") {
    throw new Error(`${path} names no pull request, head, and repository`);
  }
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN is not set, so the current PR cannot be read");
  const api = process.env.GITHUB_API_URL ?? "https://api.github.com";
  const get = async (endpoint: string): Promise<unknown> => {
    const res = await fetch(`${api}/repos/${repo}/${endpoint}`, {
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" },
    });
    if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${repo} ${endpoint}: ${(await res.text()).split("\n")[0] ?? ""}`);
    return res.json();
  };
  const current = fieldsOf(await get(`pulls/${number}`));
  if (!current) throw new Error(`GitHub returned no pull request for ${repo}#${number}`);
  const currentHead = fieldsOf(current.head)?.sha;
  if (currentHead !== head) throw new Error(`${repo}#${number} moved from ${head} to ${String(currentHead)}. The run for the new head decides.`);
  const baseObj = fieldsOf(current.base);
  const baseSha = baseObj?.sha;
  if (typeof baseSha !== "string") throw new Error(`GitHub returned ${repo}#${number} without its base commit`);
  const baseRepoDefault = fieldsOf(baseObj?.repo)?.default_branch;
  const defaultBranch = typeof baseRepoDefault === "string" ? baseRepoDefault : typeof repoObj?.default_branch === "string" ? repoObj.default_branch : "main";
  const mergeBase = fieldsOf(fieldsOf(await get(`compare/${baseSha}...${head}?per_page=1`))?.merge_base_commit)?.sha;
  if (typeof mergeBase !== "string") throw new Error(`GitHub compared ${baseSha}...${head} in ${repo} without a merge base commit`);

  const changedCount = current.changed_files;
  if (typeof changedCount !== "number" || !Number.isSafeInteger(changedCount) || changedCount < 0) {
    throw new Error(`GitHub returned ${repo}#${number} without a valid changed_files count, so UI classification cannot be verified.`);
  }
  if (changedCount > MAX_PR_FILES) {
    throw new Error(
      `${repo}#${number} has ${changedCount} changed files, exceeding GitHub's ${MAX_PR_FILES}-file API cap, so UI/visual classification cannot be verified reliably. Split the PR under ${MAX_PR_FILES} files.`,
    );
  }

  // Never swallow API or config failures into empty lists: unknown is never evidence that no UI changed.
  const [rawFiles, rawCommits, rawComments, repoConfig] = await Promise.all([
    fetchPages(get, `pulls/${number}/files`),
    fetchPages(get, `pulls/${number}/commits`),
    fetchPages(get, `issues/${number}/comments`),
    readDefaultBranchConfig(api, repo, defaultBranch, token),
  ]);

  if (rawFiles.length < changedCount || rawFiles.length >= MAX_PR_FILES) {
    throw new Error(
      `GitHub returned ${rawFiles.length} of ${changedCount} changed files for ${repo}#${number} (API cap ${MAX_PR_FILES}), so UI/visual classification is incomplete. Split the PR under ${MAX_PR_FILES} files.`,
    );
  }

  const files = rawFiles.flatMap((entry) => parseChangedFileEntries(entry, "PR file"));
  const commits = rawCommits.map((entry) => {
    const sha = fieldsOf(entry)?.sha;
    if (typeof sha !== "string") throw new Error(`GitHub returned a commit without a string sha for ${repo}#${number}.`);
    return sha;
  });
  const comments = rawComments.flatMap((entry) => {
    const obj = fieldsOf(entry);
    if (!obj) throw new Error(`GitHub returned a malformed comment for ${repo}#${number}.`);
    if (fieldsOf(obj.user)?.type === "Bot") return [];
    if (typeof obj.body !== "string") return [];
    return [obj.body];
  });

  const { uiTable, requireCaption } = resolveEvidenceSettings({
    config: repoConfig,
    uiInclude: parseGlobs(process.env.PR_KIT_UI_INCLUDE),
    uiExclude: parseGlobs(process.env.PR_KIT_UI_EXCLUDE),
    requireCaption: parseRequireCaptionEnv(process.env.PR_KIT_REQUIRE_CAPTION),
    defaultRequireCaption: true,
  });

  // Only fetch per-commit files when a UI file changed and there are earlier captioned commits to inspect for staleness.
  const commitFilesCache = new Map<string, CommitFiles>();
  const hasUi = files.some((f) => fileUiGlobOf(f, uiTable) !== undefined);
  if (hasUi && commits.length > 1 && commits.length < 250 && commits.at(-1) === head) {
    const bodyText = typeof current.body === "string" ? current.body : "";
    const allTexts = [bodyText, ...comments];
    const captionShas = allTexts.flatMap((t) => [...t.matchAll(/pr-evidence head ([0-9a-f]{40})(?![0-9A-Za-z])/gu)].map((m) => m[1] ?? ""));
    // Inspect commits after the earliest captioned non-head PR commit even when another item is captioned for head.
    const earlierIndices = captionShas.map((s) => commits.indexOf(s)).filter((idx) => idx >= 0 && idx < commits.length - 1);
    if (earlierIndices.length > 0) {
      const earliest = Math.min(...earlierIndices);
      for (const sha of commits.slice(earliest + 1)) {
        // oxlint-disable-next-line eslint/no-await-in-loop
        commitFilesCache.set(sha, await fetchCommitFiles(get, sha));
      }
    }
  }

  const evidence: PullRequestEvidenceContext = {
    files,
    comments,
    uiTable,
    head,
    commits: commits.length > 0 ? commits : undefined,
    commitFilesOf: (sha) => commitFilesCache.get(sha) ?? { files: [], parents: 1, truncated: true },
    requireCaption,
  };

  const budget: RunBudget = { held: 0 };
  return {
    pr: pullRequestOf(current, evidence),
    read: readAtCommit(api, repo, head, token, LIMITS, budget),
    base: readAtCommit(api, repo, mergeBase, token, LIMITS, budget),
    async headReadable() {
      await get(`git/commits/${head}`);
    },
  };
}

if (values.event) {
  console.log(revisionLine(import.meta.dir));
}

const stopToken = values.event ? randomUUID() : undefined;
if (stopToken) {
  console.log(`::stop-commands::${stopToken}`);
  process.on("exit", () => console.log(`::${stopToken}::`));
}
const fail = stopToken ? console.log : console.error;

let pr: PullRequest;
let event: EventPr | undefined;
if (values.event) {
  event = await fromEvent(values.event);
  pr = event.pr;
} else if (positionals[0]) {
  const files: ChangedFile[] | undefined = values.files
    ? (JSON.parse(readFileSync(values.files, "utf8")) as ChangedFile[])
    : values.base
      ? parseGitDiffFiles(values.base)
      : undefined;
  const repoConfig = values.base ? readGitBaseConfig(values.base) : undefined;
  const { uiTable, requireCaption } = resolveEvidenceSettings({
    config: repoConfig,
    uiInclude: parseGlobs(values["ui-include"]),
    uiExclude: parseGlobs(values["ui-exclude"]),
    requireCaption: values["require-caption"],
    defaultRequireCaption: false,
  });
  const localAttachments = parseLocalAttachments(values.attach);
  pr = {
    title: values.title,
    body: readFileSync(positionals[0], "utf8"),
    draft: values.draft,
    evidence: {
      files,
      localAttachments,
      uiTable,
      head: values.head,
      requireCaption,
    },
  };
} else {
  console.error('usage: bun check.ts <body.md> [--title "..."] [--draft] [--base <ref>] [--head <sha>] [--attach <file[#alt]>...] | --event <path>');
  process.exit(1);
}

const verdict = checkPullRequest(pr);
if (!verdict.ok) {
  fail(`PR body contract: ${verdict.violations.length} violation(s).\n${formatViolations(verdict.violations)}`);
  process.exit(1);
}
console.log(
  `PR body contract: pass. Door ${verdict.door}, blast radius ${verdict.blastRadius}, evidence ${verdict.evidence.classification} (${verdict.evidence.media.length} media).`,
);

const { flow } = verdict;
if (!event) {
  console.log(
    flow.kind === "none"
      ? `Flow: none. ${flow.reason}`
      : `Flow: ${flow.models.length} entry(s) named. CI checks them against ${FLOW_LIST} and runs every listed model.`,
  );
  process.exit(0);
}

async function listAt(at: Head, side: "head" | "merge base"): Promise<string | undefined> {
  try {
    return await at.read(FLOW_LIST, FLOW_LIST_BYTES);
  } catch (e) {
    if (!(e instanceof TooLarge)) throw e;
    if (side === "merge base") return undefined;
    fail(`Flow: 1 violation(s).\n${formatViolations([flowListTooLarge()])}`);
    process.exit(1);
  }
}

const listText = await listAt(event.read, "head");
if (listText === undefined) await event.headReadable();
const { listed, violations } = flowListViolations(flow, await listAt(event.base, "merge base"), listText);
if (violations.length > 0) {
  fail(`Flow: ${violations.length} violation(s).\n${formatViolations(violations)}`);
  process.exit(1);
}
console.log(flow.kind === "none" ? `Flow: none. ${flow.reason}` : `Flow: the ${flow.models.length} entry(s) named match ${FLOW_LIST}.`);
if (listed.length === 0) {
  console.log(`Flow: no models are listed${listText === undefined ? `, since the head has no ${FLOW_LIST}` : ` in ${FLOW_LIST}`}. Nothing to run.`);
  process.exit(0);
}

const binary = await installEverystate(process.env.RUNNER_TEMP ?? tmpdir());
let failed = 0;
for (const model of listed) {
  // oxlint-disable-next-line eslint/no-await-in-loop
  const v = await checkModel(model, event.read, binary).catch((e: unknown) => {
    if (!(e instanceof RunLimit)) throw e;
    fail(`Flow: ${e.message}`);
    return process.exit(1);
  });
  if (v.ok) console.log(v.line);
  else {
    failed++;
    fail(v.detail ? `${v.line}\n${v.detail}` : v.line);
  }
}
if (failed > 0) {
  fail(`Flow: ${failed} of ${listed.length} listed model(s) failed.`);
  process.exit(1);
}
console.log(`Flow: ${listed.length} listed model(s) pass.`);
