#!/usr/bin/env bun
/**
 * Gate of record. The caller runs it from the default branch on pull_request_target and never checks
 * out PR code. A pass means: for the exact base and head commits of the event, either no changed path is a
 * check definition (PROTECTED, plus the repo's own `gateProtected`), or the review bot's pinned verdict
 * (`pullfrog-approval` from app 1768019) passed that head. It does not guarantee that the code a check
 * executes was reviewed; see PROTECTED.
 *
 * Every read of the pull request names a commit: the changed files come from comparing the event's base and head,
 * and the tree, the workflow files, and the verdict are read at that head. A read keyed by the PR number would see
 * whatever the head is when it lands, so a push between two reads could hand the gate a later commit's files.
 *
 *   bun gate.ts --event "$GITHUB_EVENT_PATH"      (in Actions, on pull_request_target)
 *   bun gate.ts --regate --event "$GITHUB_EVENT_PATH"
 *                                                  (in Actions, after the bot's verdict check or its workflow finished)
 *   bun gate.ts --repo owner/name --pr 12          (read-only dry run, GITHUB_TOKEN or GH_TOKEN)
 */

import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { gateProtectedGlobs } from "./evidence";
import { revisionLine } from "./release";

/**
 * Check definitions: the closed set the gate guarantees in every repo. A PR that changes one passes only with the review
 * bot's pass on its exact head. Matched without case. A path above a protected one also counts (a gitlink or symlink there).
 *
 * Not on this list, on purpose: files a job executes (package scripts, tool and lint config, lockfiles, build scripts,
 * env files, tests, product code). Three review rounds each found another such file outside the list, and no list of
 * names holds them all, so the gate does not claim them. A repo that wants one reviewed adds it to its own `gateProtected`.
 */
export const PROTECTED: readonly string[] = [
  // Everything under .github: workflows, actions, the gate's and the kit's config, and any other file there.
  ".github/**",
  // Git hooks and the local review gate.
  ".githooks/**",
  ".husky/**",
  "lefthook.yml",
  ".pre-commit-config.yaml",
  ".review-gate",
  ".review-gate/**",
  // The delivery policy and the PR kit.
  ".pr-kit/**",
  "packages/pr-kit/**",
  "packages/delivery-doctor/policy.json",
  "packages/delivery-doctor/exceptions.json",
];
/** The kit's config file. Its `gateProtected` globs add to PROTECTED, read from the default branch so a PR cannot drop one. */
export const CONFIG_PATH = ".github/pr-kit.json";
export const VERDICT_CHECK = "pullfrog-approval";
export const VERDICT_APP_ID = 1_768_019;
/**
 * The gate's job name in every caller. A pull request can add a job of the same name in a workflow of its own, so
 * regate finds the gate only as a job of a pull_request_target run of the caller's own workflow file.
 */
export const GATE_JOB = "Gate of record";
/** GitHub lists at most 300 files of a comparison and cuts the rest without saying so. At the cap the gate fails closed. */
export const MAX_FILES = 300;
/** What clears a protected PR that has no verdict yet. */
const ASK_BOT = `Ask the review bot to review this head: mention @pullfrog in a PR comment. If this repo limits which PRs the bot reviews, that limit must cover the gate's list first, or no verdict comes. When the bot passes this head, the caller's regate job re-runs this check.`;
const BREAK_GLASS = `It can land only by break glass (shared-workflows README, "Break glass").`;

export interface CheckRun {
  readonly id: number;
  readonly name: string;
  readonly appId: number | undefined;
  readonly headSha: string;
  readonly status: string;
  readonly conclusion: string | null;
}

export type Decision = { readonly ok: true; readonly line: string } | { readonly ok: false; readonly line: string };

const escapeRe = (s: string): string => s.replaceAll(/[.+^${}()|[\]\\?*]/gu, String.raw`\$&`);

/** `**\/` is any run of directories (none included), a trailing `/**` is the directory and all in it, `*` stays in one segment. */
const WILD = new Map([
  ["**/", "(?:.*/)?"],
  ["/**", "(?:/.*)?"],
  ["**", ".*"],
  ["*", "[^/]*"],
]);
const globRe = (glob: string): RegExp => {
  const body = glob
    .split(/(\*\*\/|\/\*\*$|\*\*|\*)/u)
    .map((part) => WILD.get(part) ?? escapeRe(part))
    .join("");
  // "s": a wildcard also matches a newline, which git allows in a file name.
  return new RegExp(`^${body}$`, "su");
};

/** The directories above a glob's fixed part: a gitlink or symlink there replaces what the glob protects. */
const parentsOf = (glob: string): string[] => {
  const fixed = glob.split("*")[0] ?? "";
  const dirs = fixed.split("/").slice(0, -1);
  return dirs.map((_, i) => dirs.slice(0, i + 1).join("/"));
};

/** Whether a path is protected. Case folds because macOS and Windows checkouts fold case. */
export type Shield = (path: string) => boolean;

/**
 * A shield from globs plus exact paths (symlink targets and preload files, which may hold glob characters).
 * An exact path protects itself, all below it, and the directories above it.
 */
export function shield(globs: readonly string[], exact: readonly string[] = []): Shield {
  const lower = globs.map((g) => g.toLowerCase());
  const res = lower.map(globRe);
  const parents = new Set(lower.flatMap(parentsOf));
  const fixed = exact.map((e) => e.toLowerCase());
  return (path) => {
    const p = path.toLowerCase();
    return res.some((re) => re.test(p)) || parents.has(p) || fixed.some((e) => p === e || p.startsWith(`${e}/`) || e.startsWith(`${p}/`));
  };
}
export const DEFAULT_SHIELD = shield(PROTECTED);

/** Protected paths among the changed paths. */
export function protectedPaths(paths: readonly string[], isProtected: Shield = DEFAULT_SHIELD): string[] {
  return [...new Set(paths)].filter(isProtected);
}

/**
 * The verdict on a PR. `runs` are every check run named VERDICT_CHECK on the head. A run of that name from
 * another app makes the verdict ambiguous, so the gate refuses it. Among the bot's runs the newest decides,
 * as GitHub's own required-check rule does.
 */
export function decide(
  head: string,
  changed: readonly string[],
  runs: readonly CheckRun[],
  grants: readonly string[] = [],
  isProtected: Shield = DEFAULT_SHIELD,
): Decision {
  const hit = protectedPaths(changed, isProtected);
  if (hit.length === 0) return { ok: true, line: `Gate: pass. No protected path among ${changed.length} changed path(s).` };
  const shown = `${hit.slice(0, 10).join(", ")}${hit.length > 10 ? `, and ${hit.length - 10} more` : ""}`;
  if (grants.length > 0) {
    return { ok: false, line: `Gate: fail. A changed workflow grants a job an OIDC token (${grants.join("; ")}). That job can mint the review bot's token and post its verdict, so no bot pass clears this PR. ${BREAK_GLASS}` };
  }
  const named = runs.filter((r) => r.name === VERDICT_CHECK && r.headSha === head);
  const foreign = named.filter((r) => r.appId !== VERDICT_APP_ID);
  if (foreign.length > 0) {
    return { ok: false, line: `Gate: fail. ${foreign.length} ${VERDICT_CHECK} check run(s) on ${head} come from app(s) ${[...new Set(foreign.map((r) => r.appId))].join(", ")}, not ${VERDICT_APP_ID}. Protected: ${shown}.` };
  }
  const latest = named.toSorted((a, b) => b.id - a.id)[0];
  if (latest === undefined) {
    return { ok: false, line: `Gate: fail. This PR changes ${hit.length} protected path(s) (${shown}) and has no ${VERDICT_CHECK} from app ${VERDICT_APP_ID} on ${head}. The review bot must pass this exact head. ${ASK_BOT}` };
  }
  if (latest.status !== "completed" || latest.conclusion !== "success") {
    return { ok: false, line: `Gate: fail. The newest ${VERDICT_CHECK} on ${head} is ${latest.status}/${latest.conclusion ?? "none"} (check run ${latest.id}). Protected: ${shown}. ${latest.status === "completed" ? "Fix what the bot found, push, and ask it to review the new head." : "When the bot passes this head, the caller's regate job re-runs this check."}` };
  }
  return { ok: true, line: `Gate: pass. ${hit.length} protected path(s) (${shown}); ${VERDICT_CHECK} check run ${latest.id} from app ${VERDICT_APP_ID} passed ${head}.` };
}

type Fields = Record<string, unknown>;
const fieldsOf = (x: unknown): Fields | undefined => (typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Fields) : undefined);

const WORKFLOW_FILE = /^\.github\/workflows\/[^/]+\.ya?ml$/iu;
const grantsToken = (permissions: unknown): boolean =>
  permissions === "write-all" || fieldsOf(permissions)?.["id-token"] === "write";

/**
 * Where a workflow file gives a job an OIDC token: `id-token: write` or `write-all`, at workflow or job level.
 * A file that does not parse counts as a grant, since the gate cannot prove it holds none.
 */
export function tokenGrants(path: string, text: string): string[] {
  let doc: Fields | undefined;
  try {
    doc = fieldsOf(Bun.YAML.parse(text));
  } catch {
    return [`${path} does not parse`];
  }
  if (doc === undefined) return [`${path} is not a workflow mapping`];
  const out = grantsToken(doc.permissions) ? [`${path} workflow permissions`] : [];
  for (const [id, job] of Object.entries(fieldsOf(doc.jobs) ?? {})) {
    if (grantsToken(fieldsOf(job)?.permissions)) out.push(`${path} job ${id}`);
  }
  return out;
}

export interface TreeEntry {
  readonly path: string;
  readonly mode: string;
  readonly sha: string;
}
const SYMLINK = "120000";

/**
 * Symlinks at or above a protected path, followed to what they point at. The target then counts as protected, so a
 * later PR that edits only the target still needs the bot. `read` returns a symlink's target text. A target outside
 * the repository cannot be followed, so it throws and the gate fails closed.
 */
export async function linkedTargets(entries: readonly TreeEntry[], globs: readonly string[], exact: readonly string[], read: (sha: string) => Promise<string>): Promise<string[]> {
  const links = entries.filter((e) => e.mode === SYMLINK);
  const targets: string[] = [];
  const seen = new Set<string>();
  for (;;) {
    const isProtected = shield(globs, [...exact, ...targets]);
    const next = links.filter((e) => !seen.has(e.path) && isProtected(e.path));
    if (next.length === 0) return targets;
    for (const link of next) {
      seen.add(link.path);
      // oxlint-disable-next-line eslint/no-await-in-loop
      const raw = await read(link.sha);
      const target = posix.normalize(posix.join(posix.dirname(link.path), raw));
      if (raw.startsWith("/") || target === "." || target === ".." || target.startsWith("../")) {
        throw new Error(`Protected path ${link.path} is a symlink to ${raw}, the repository root or outside it, so the gate cannot follow it. Make it a regular file.`);
      }
      targets.push(target.replace(/\/+$/u, ""));
    }
  }
}

export function parseCheckRun(x: unknown): CheckRun {
  const f = fieldsOf(x);
  const { id, name, head_sha: headSha, status, conclusion } = f ?? {};
  const appId = fieldsOf(f?.app)?.id;
  if (typeof id !== "number" || typeof name !== "string" || typeof headSha !== "string" || typeof status !== "string") {
    throw new Error("GitHub returned a malformed check run, so the verdict cannot be read.");
  }
  return { id, name, headSha, status, conclusion: typeof conclusion === "string" ? conclusion : null, appId: typeof appId === "number" ? appId : undefined };
}

const RERUN = new Set(["failure", "cancelled", "timed_out"]);

/** Whether the bot's newest verdict on the head passed it, by the same rule the gate uses for a protected path. */
const botPassed = (head: string, verdicts: readonly CheckRun[]): boolean => decide(head, [".github/workflows/x"], verdicts).ok;

/** A workflow run as regate reads it. `pr` names the pull request it ran for. */
export interface WorkflowRun {
  readonly id: number;
  readonly path: string;
  readonly event: string;
  readonly headSha: string;
  readonly status: string;
  readonly pr: string;
}

/** A job of a run's latest attempt. A job's id is also its check run's id. */
export interface Job {
  readonly id: number;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
}

/**
 * The caller's runs on a head that hold its gate: pull_request_target runs of the caller's own workflow file, the
 * newest per pull request. A pull request's own workflow can run on the same head with a job of the gate's name, and
 * an older run of the same pull request (one an edit or a base change replaced) no longer decides, so both are left out.
 */
export function callerRuns(runs: readonly WorkflowRun[], callerPath: string, head: string): WorkflowRun[] {
  const newest = new Map<string, WorkflowRun>();
  for (const run of runs) {
    if (run.path !== callerPath || run.event !== "pull_request_target" || run.headSha !== head) continue;
    const seen = newest.get(run.pr);
    if (seen === undefined || run.id > seen.id) newest.set(run.pr, run);
  }
  return [...newest.values()];
}

/**
 * The gate job of one caller run to act on, once the bot's newest verdict passed the head, or undefined. A gate that
 * ended in failure, cancelled, or timed out is re-run. A gate still queued or running may have read the checks before
 * the verdict landed, so regate waits for it to end and then decides.
 */
export function regateTarget(head: string, verdicts: readonly CheckRun[], jobs: readonly Job[]): Job | undefined {
  if (!botPassed(head, verdicts)) return undefined;
  const gate = jobs.filter((j) => j.name === GATE_JOB).toSorted((a, b) => b.id - a.id)[0];
  if (gate === undefined) return undefined;
  return gate.status !== "completed" || RERUN.has(gate.conclusion ?? "") ? gate : undefined;
}

export function parseWorkflowRun(x: unknown): WorkflowRun {
  const f = fieldsOf(x);
  const { id, path, event, head_sha: headSha, status, head_branch: branch } = f ?? {};
  if (typeof id !== "number" || typeof path !== "string" || typeof event !== "string" || typeof headSha !== "string" || typeof status !== "string") {
    throw new Error("GitHub returned a malformed workflow run, so regate cannot tell which gate is the caller's.");
  }
  const listed = Array.isArray(f?.pull_requests) ? f.pull_requests : [];
  const numbers = listed.map((p) => fieldsOf(p)?.number).filter((n): n is number => typeof n === "number");
  // A fork's run lists no pull request. Its head repository and branch name it instead.
  const pr = numbers.length > 0 ? numbers.toSorted((a, b) => a - b).map((n) => `#${n}`).join(", ") : `${String(fieldsOf(f?.head_repository)?.full_name)}:${String(branch)}`;
  return { id, path, event, headSha, status, pr };
}

function parseJob(x: unknown): Job {
  const { id, name, status, conclusion } = fieldsOf(x) ?? {};
  if (typeof id !== "number" || typeof name !== "string" || typeof status !== "string") throw new Error("GitHub returned a malformed job");
  return { id, name, status, conclusion: typeof conclusion === "string" ? conclusion : null };
}

/**
 * The repo's own globs from its default-branch `.github/pr-kit.json`. Throws when the file is not a JSON object or
 * its `gateProtected` is not a list of non-empty strings, so the caller can count every path instead.
 */
export function ownGlobs(raw: string, source: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${source} is not valid JSON.`);
  }
  const doc = fieldsOf(parsed);
  if (doc === undefined) throw new Error(`${source} is not a JSON object.`);
  return gateProtectedGlobs(doc.gateProtected, source) ?? [];
}

type Get = (endpoint: string) => Promise<unknown>;

class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** GitHub's own reason for a refusal (for example, a run older than 30 days cannot be re-run): one line, at most 300 characters. */
function githubSaid(body: string): string {
  let said = body;
  try {
    const message = fieldsOf(JSON.parse(body))?.message;
    if (typeof message === "string") said = message;
  } catch {
    // Not JSON: the body is the reason.
  }
  return said.replaceAll(/\s+/gu, " ").trim().slice(0, 300);
}

function client(repo: string, accept = "application/vnd.github+json", method = "GET"): Get {
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN is not set, so the pull request cannot be read");
  const api = process.env.GITHUB_API_URL ?? "https://api.github.com";
  return async (endpoint) => {
    const res = await fetch(`${api}/repos/${repo}/${endpoint}`, {
      method,
      headers: { Accept: accept, Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" },
    });
    if (!res.ok) {
      const hint = res.status === 403 || res.status === 429 ? ": rate limit or missing permission; re-run the job" : "";
      const said = githubSaid(await res.text());
      throw new ApiError(res.status, `GitHub answered ${res.status} for ${method} ${repo} ${endpoint}${hint}${said === "" ? "" : `. GitHub said: ${JSON.stringify(said)}`}`);
    }
    if (method !== "GET") return {};
    return accept.endsWith(".raw") ? res.text() : res.json();
  };
}

/** Every page of a list. `key` names the list inside an object answer; without it the answer is the list. */
async function pages(get: Get, endpoint: string, key?: string): Promise<unknown[]> {
  const out: unknown[] = [];
  for (let page = 1; ; page++) {
    // oxlint-disable-next-line eslint/no-await-in-loop
    const body = await get(`${endpoint}${endpoint.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    const batch = key === undefined ? body : fieldsOf(body)?.[key];
    if (!Array.isArray(batch)) throw new Error(`Expected a list from ${endpoint}`);
    out.push(...batch);
    if (batch.length < 100) return out;
  }
}

const checkRuns = async (get: Get, head: string, name: string): Promise<CheckRun[]> =>
  (await pages(get, `commits/${head}/check-runs?check_name=${encodeURIComponent(name)}&filter=all`, "check_runs")).map(parseCheckRun);

/** What the gate decides on: the repo, its default branch, and the exact base and head commits of the pull request. */
interface Target {
  readonly repo: string;
  readonly number: number;
  readonly defaultBranch: string;
  readonly base: string;
  readonly head: string;
}

const FULL_SHA = /^[0-9a-f]{40}$/u;

function target(repo: unknown, number: unknown, defaultBranch: unknown, base: unknown, head: unknown, source: string): Target {
  if (typeof repo !== "string" || typeof number !== "number" || typeof defaultBranch !== "string" || typeof base !== "string" || typeof head !== "string") {
    throw new Error(`${source} names no repository, pull request, default branch, base, and head`);
  }
  if (!FULL_SHA.test(base) || !FULL_SHA.test(head)) {
    throw new Error(`${source} names base ${base} and head ${head}, not two full commit SHAs, so the gate cannot read them by commit.`);
  }
  return { repo, number, defaultBranch, base, head };
}

/** The pull_request_target event. GitHub wrote it when the run started, so its two commits are what this run decides on. */
function fromEvent(path: string): Target {
  const event = fieldsOf(JSON.parse(readFileSync(path, "utf8")));
  const pr = fieldsOf(event?.pull_request);
  const repository = fieldsOf(event?.repository);
  return target(repository?.full_name, pr?.number, repository?.default_branch, fieldsOf(pr?.base)?.sha, fieldsOf(pr?.head)?.sha, path);
}

/** A dry run reads the pull request once. Every later read names the commits from this one answer. */
async function fromApi(repo: string, number: number): Promise<Target> {
  const pr = fieldsOf(await client(repo)(`pulls/${number}`));
  const base = fieldsOf(pr?.base);
  return target(repo, number, fieldsOf(base?.repo)?.default_branch, base?.sha, fieldsOf(pr?.head)?.sha, `GitHub's answer for ${repo}#${number}`);
}

interface ChangedFile {
  readonly path: string;
  readonly previous: string | undefined;
  readonly removed: boolean;
}

/**
 * The files that change between the two commits, as GitHub's three-dot comparison lists them: the list a pull request
 * shows, but fixed to these commits. GitHub lists at most MAX_FILES and cuts the rest, so at that count the gate fails closed.
 */
async function changedFiles(get: Get, { repo, number, base, head }: Target): Promise<ChangedFile[]> {
  // per_page keeps the commit list to one entry. The files of the whole comparison come on the first page.
  const files = fieldsOf(await get(`compare/${base}...${head}?per_page=1`))?.files;
  if (!Array.isArray(files)) throw new Error(`GitHub compared ${base}...${head} without its files`);
  if (files.length >= MAX_FILES) {
    throw new Error(`${repo}#${number} changes ${files.length} or more files between ${base} and ${head}. GitHub lists at most ${MAX_FILES}, so the gate cannot see every path. Split the PR.`);
  }
  return files.map((entry) => {
    const f = fieldsOf(entry);
    if (typeof f?.filename !== "string") throw new Error(`GitHub returned a changed file without a name for ${repo}#${number}`);
    return { path: f.filename, previous: typeof f.previous_filename === "string" ? f.previous_filename : undefined, removed: f.status === "removed" };
  });
}

/**
 * How long regate waits for a gate whose run has not ended. It covers the gate job's own 10-minute limit, and the
 * caller gives regate 15. A gate that is still queued after this ends regate red, naming the head.
 */
const WAIT_MS = 11 * 60_000;
const POLL_MS = Number(process.env.GATE_POLL_MS ?? "15000");

interface Head {
  readonly label: string;
  readonly head: string;
}

/** What the bot's real review runs have: dispatched by the Pullfrog app, titled "Review ...". The caller's if: holds the same rule. */
const botReviewRun = (run: Fields): boolean =>
  run.event === "workflow_dispatch" && fieldsOf(run.actor)?.login === "pullfrog[bot]" && typeof run.display_title === "string" && run.display_title.startsWith("Review ");

/**
 * The heads a regate looks at, or why there is none. A verdict's check run names its commit, so that event looks at
 * that head only, and its cost does not grow with the open pull requests. The bot's review run names no pull request
 * head of its own, so that event looks at every open pull request's head.
 */
async function regateHeads(get: Get, eventPath: string | undefined): Promise<{ heads: Head[]; scope: string } | string> {
  const event = fieldsOf(eventPath === undefined ? undefined : JSON.parse(readFileSync(eventPath, "utf8")));
  const check = fieldsOf(event?.check_run);
  if (check !== undefined) {
    const appId = fieldsOf(check.app)?.id;
    if (check.name !== VERDICT_CHECK || appId !== VERDICT_APP_ID) {
      return `Gate: check run ${String(check.name)} from app ${String(appId)} is not the bot's verdict, so there is nothing to re-gate.`;
    }
    const head = check.head_sha;
    if (typeof head !== "string" || !FULL_SHA.test(head)) throw new Error(`${eventPath} names check run head ${String(head)}, not a full commit SHA`);
    // Same-repo pull requests on that commit, for the log only. A fork's is not listed, and its gate is still found by commit.
    const listed = Array.isArray(check.pull_requests) ? check.pull_requests.map(fieldsOf) : [];
    const prs = listed.filter((p) => fieldsOf(p?.head)?.sha === head).map((p) => `#${String(p?.number)}`);
    return { heads: [{ label: prs.length > 0 ? prs.join(", ") : "the verdict's commit", head }], scope: "1 verdict head" };
  }
  const run = fieldsOf(event?.workflow_run);
  if (run !== undefined && !botReviewRun(run)) {
    return `Gate: workflow run ${String(run.name)} (${String(run.event)}) is not the bot's review run, so there is nothing to re-gate.`;
  }
  const open = await pages(get, "pulls?state=open");
  const byHead = new Map<string, string[]>();
  for (const entry of open) {
    const pr = fieldsOf(entry);
    const head = fieldsOf(pr?.head)?.sha;
    if (typeof head === "string" && FULL_SHA.test(head)) byHead.set(head, [...(byHead.get(head) ?? []), `#${String(pr?.number)}`]);
  }
  return { heads: [...byHead].map(([head, labels]) => ({ label: labels.join(", "), head })), scope: `${open.length} open PR(s)` };
}

/** The caller's workflow file, from the ref GitHub sets for the running workflow (`owner/repo/<path>@<ref>`). */
function callerPath(repo: string): string {
  const ref = process.env.GITHUB_WORKFLOW_REF ?? "";
  const path = ref.startsWith(`${repo}/`) ? ref.slice(repo.length + 1).split("@")[0] : undefined;
  if (path === undefined || !WORKFLOW_FILE.test(path)) {
    throw new Error(`GITHUB_WORKFLOW_REF "${ref}" names no workflow file of ${repo}, so regate cannot tell the caller's gate from another job of that name`);
  }
  return path;
}

/**
 * After the bot's verdict check or its review run finished: re-run each caller gate that ended without a pass on a
 * head the bot has since passed. The gate is a job of the caller's own pull_request_target run, never a check found by
 * name. A job re-runs only after its whole workflow run ended, and a gate still running may have read the checks before
 * the verdict landed, so regate waits for those. One head's error does not stop the others.
 */
async function regate(eventPath: string | undefined): Promise<number> {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) throw new Error("GITHUB_REPOSITORY is not set");
  const caller = callerPath(repo);
  const runsOf = `actions/workflows/${encodeURIComponent(posix.basename(caller))}/runs`;
  const get = client(repo);
  const post = client(repo, undefined, "POST");
  const found = await regateHeads(get, eventPath);
  if (typeof found === "string") {
    console.log(found);
    return 0;
  }
  let reran = 0;
  const failed: string[] = [];
  /** Runs this regate re-ran, found re-running, or reported without a gate job. It does not read them again. */
  const acted = new Set<number>();
  const rerun = async (job: Job, run: WorkflowRun, head: string): Promise<void> => {
    try {
      await post(`actions/jobs/${job.id}/rerun`);
      console.log(`Gate: re-ran job ${job.id} of ${caller} for ${run.pr} at ${head}.`);
      reran++;
    } catch (error) {
      // GitHub refuses a re-run of a job that is already re-running. Its run then is no longer completed: that is done.
      if (fieldsOf(await get(`actions/runs/${run.id}`))?.status === "completed") throw error;
      console.log(`Gate: job ${job.id} of ${caller} for ${run.pr} at ${head} is already re-running.`);
    }
    acted.add(run.id);
  };
  const step = async ({ label, head }: Head): Promise<"done" | "wait"> => {
    let wait = false;
    let missing = false;
    try {
      const verdicts = await checkRuns(get, head, VERDICT_CHECK);
      if (!botPassed(head, verdicts)) return "done";
      const listed = await pages(get, `${runsOf}?head_sha=${head}&event=pull_request_target`, "workflow_runs");
      const mine = callerRuns(listed.map(parseWorkflowRun), caller, head);
      if (mine.length === 0) console.log(`Gate: ${caller} has no pull_request_target run on ${head} (${label}), so there is no gate to re-run.`);
      for (const run of mine.filter((r) => !acted.has(r.id))) {
        // oxlint-disable-next-line eslint/no-await-in-loop
        const jobs = (await pages(get, `actions/runs/${run.id}/jobs?filter=latest`, "jobs")).map(parseJob);
        // A run lists its jobs as it starts them, so wait for one still going. A finished run with no gate job (the
        // caller names the job otherwise, or the run failed at startup) is a gate that can never be re-run: say so.
        if (!jobs.some((j) => j.name === GATE_JOB)) {
          if (run.status !== "completed") wait = true;
          else {
            missing = true;
            acted.add(run.id);
            console.log(`Gate: run ${run.id} of ${caller} for ${run.pr} at ${head} has no job named "${GATE_JOB}", so regate can never re-run its gate.`);
          }
          continue;
        }
        const target = regateTarget(head, verdicts, jobs);
        if (target === undefined) continue;
        if (target.status !== "completed" || run.status !== "completed") wait = true;
        // oxlint-disable-next-line eslint/no-await-in-loop
        else await rerun(target, run, head);
      }
    } catch (error) {
      failed.push(label);
      console.log(`Gate: could not re-gate ${label} at ${head}. ${error instanceof Error ? error.message : String(error)}`);
      return "done";
    }
    if (missing && !failed.includes(label)) failed.push(label);
    return wait ? "wait" : "done";
  };
  let waiting: Head[] = [];
  for (const h of found.heads) {
    // oxlint-disable-next-line eslint/no-await-in-loop
    if ((await step(h)) === "wait") waiting.push(h);
  }
  const deadline = Date.now() + WAIT_MS;
  while (waiting.length > 0 && Date.now() < deadline) {
    console.log(`Gate: waiting for the gate run of ${waiting.map((w) => w.label).join(", ")} to end.`);
    // oxlint-disable-next-line eslint/no-await-in-loop
    await Bun.sleep(POLL_MS);
    const still: Head[] = [];
    for (const w of waiting) {
      // oxlint-disable-next-line eslint/no-await-in-loop
      if ((await step(w)) === "wait") still.push(w);
    }
    waiting = still;
  }
  for (const w of waiting) {
    failed.push(w.label);
    console.log(`Gate: the gate run of ${w.label} at ${w.head} did not end in ${WAIT_MS / 60_000} minutes; re-run this job.`);
  }
  console.log(`Gate: ${reran} gate job(s) re-ran across ${found.scope}${failed.length > 0 ? `; could not re-gate ${failed.join(", ")}` : ""}.`);
  return failed.length === 0 ? 0 : 1;
}

async function main(): Promise<number> {
  // Which kit revision ran, verified against RELEASE.json. A kit whose files do not match the stamp logs verified:false.
  if (process.env.GITHUB_ACTIONS === "true") console.log(revisionLine(import.meta.dir));
  const { values } = parseArgs({ options: { event: { type: "string" }, regate: { type: "boolean" }, repo: { type: "string" }, pr: { type: "string" } } });
  if (values.regate === true) return regate(values.event);
  const number = Number(values.pr);
  let pr: Target;
  if (values.event !== undefined) pr = fromEvent(values.event);
  else if (values.repo !== undefined && Number.isSafeInteger(number)) pr = await fromApi(values.repo, number);
  else {
    console.error("usage: bun gate.ts --event <path> | --regate [--event <path>] | --repo owner/name --pr <number>");
    return 2;
  }
  const { repo, head, defaultBranch } = pr;
  const get = client(repo);
  const files = await changedFiles(get, pr);
  const changed = files.flatMap((f) => (f.previous === undefined ? [f.path] : [f.path, f.previous]));

  // The head tree, to follow symlinks. Read before the optional files: it proves the token reads contents, so a 404 there means absent.
  const tree = fieldsOf(await get(`git/trees/${head}?recursive=1`));
  if (tree?.truncated !== false || !Array.isArray(tree.tree)) throw new Error(`GitHub cut the file tree of ${head}, so the gate cannot see every symlink.`);
  const entries = tree.tree.map((entry): TreeEntry => {
    const e = fieldsOf(entry);
    if (typeof e?.path !== "string" || typeof e.mode !== "string" || typeof e.sha !== "string") throw new Error(`GitHub returned a malformed tree entry for ${head}`);
    return { path: e.path, mode: e.mode, sha: e.sha };
  });
  const raw = client(repo, "application/vnd.github.raw");
  // A file name is PR data: encode each segment so `?` or `#` in it cannot change the ref or path read.
  const at = (path: string, ref: string): string => `contents/${path.split("/").map((segment) => encodeURIComponent(segment)).join("/")}?ref=${encodeURIComponent(ref)}`;
  const optional = async (path: string): Promise<string | undefined> => {
    try {
      return String(await raw(at(path, defaultBranch)));
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return undefined;
      throw error;
    }
  };
  // The repo's own list comes from the default branch, so the PR under review cannot narrow it. If that file does
  // not parse, every changed path counts: every PR then needs the bot's pass, and the PR that fixes the file can land.
  const config = await optional(CONFIG_PATH);
  let own: readonly string[] = [];
  let everything = false;
  try {
    own = config === undefined ? [] : ownGlobs(config, `${repo}@${defaultBranch}:${CONFIG_PATH}`);
  } catch (error) {
    everything = true;
    console.log(`Gate: note. ${error instanceof Error ? error.message : String(error)} Until it is fixed on ${defaultBranch}, every changed path counts, so every PR needs the review bot's pass.`);
  }
  const globs = [...PROTECTED, ...own];
  const blob = async (sha: string): Promise<string> => {
    const content = fieldsOf(await get(`git/blobs/${sha}`))?.content;
    if (typeof content !== "string") throw new Error(`GitHub returned blob ${sha} without content`);
    return Buffer.from(content, "base64").toString("utf8");
  };
  const isProtected: Shield = everything ? () => true : shield(globs, await linkedTargets(entries, globs, [], blob));

  const touched = protectedPaths(changed, isProtected).length > 0;
  // Each workflow file the PR adds or changes, read at the head as text. It is data here, never run.
  const workflows = touched ? files.filter((f) => !f.removed && WORKFLOW_FILE.test(f.path)).map((f) => f.path) : [];
  const grantsOf = async (path: string): Promise<string[]> => {
    const text = String(await raw(at(path, head)));
    return tokenGrants(path, text);
  };
  const grants = (await Promise.all(workflows.map(grantsOf))).flat();
  const runs = touched ? await checkRuns(get, head, VERDICT_CHECK) : [];
  const decision = decide(head, changed, runs, grants, isProtected);
  console.log(decision.line);
  return decision.ok ? 0 : 1;
}

if (import.meta.main) {
  // Paths are PR data. Stop workflow commands so a file name cannot write one into the log.
  const stop = process.env.GITHUB_ACTIONS === "true" ? randomUUID() : undefined;
  if (stop) console.log(`::stop-commands::${stop}`);
  const code = await main().catch((e: unknown) => {
    console.log(`Gate: fail closed. ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  });
  if (stop) console.log(`::${stop}::`);
  process.exit(code);
}
