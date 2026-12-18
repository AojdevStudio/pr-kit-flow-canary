#!/usr/bin/env bun
/**
 * Gate of record. The caller runs it from the default branch on pull_request_target and never checks
 * out PR code. It guarantees one thing: a PR that changes a check definition (PROTECTED, plus the repo's
 * own `gateProtected`) passes only when the review bot's pinned verdict (`pullfrog-approval` from app
 * 1768019) passed its exact head. Every other PR passes. It does not guarantee that the code a check
 * executes was reviewed; see PROTECTED.
 *
 *   bun gate.ts --event "$GITHUB_EVENT_PATH"      (in Actions, on pull_request_target)
 *   bun gate.ts --regate                           (in Actions, after the review bot's workflow or verdict finished)
 *   bun gate.ts --repo owner/name --pr 12          (read-only dry run, GITHUB_TOKEN or GH_TOKEN)
 */

import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { parsePrKitConfig } from "./evidence";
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
/** The caller's job name. The ruleset requires this check from GitHub Actions (app 15368). */
export const GATE_CHECK = "Gate of record";
export const ACTIONS_APP_ID = 15_368;
/** GitHub lists at most 3,000 files of a pull request. At the cap the list may be cut, so the gate fails closed. */
export const MAX_FILES = 3000;
/** The one way to land a PR the gate will not pass. The ruleset keeps no bypass actor, so nobody can merge past it otherwise. */
const BREAK_GLASS = `Break glass: the repo owner sets the ruleset's enforcement to disabled, merges, and sets it back to active (shared-workflows README, "Break glass").`;
/** What clears a protected PR that has no verdict yet. */
const ASK_BOT = `Ask the review bot to review this head: mention @pullfrog in a PR comment. If this repo limits which PRs the bot reviews, that limit must cover the gate's list first, or no verdict comes. When the bot passes this head, regate re-runs this check.`;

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
  return new RegExp(`^${body}$`, "u");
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
    return { ok: false, line: `Gate: fail. The newest ${VERDICT_CHECK} on ${head} is ${latest.status}/${latest.conclusion ?? "none"} (check run ${latest.id}). Protected: ${shown}. ${latest.status === "completed" ? "Fix what the bot found, push, and ask it to review the new head." : "When the bot passes this head, regate re-runs this check."}` };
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

/**
 * The newest gate check run on a head whose newest bot verdict passed, when regate must act on it, or undefined.
 * A gate that ended in failure, cancelled, or timed out is re-run. A gate still queued or running may have read the
 * checks before the verdict landed, so regate waits for it to end and then decides. An Actions check run id is its job id.
 */
export function regateTarget(head: string, verdicts: readonly CheckRun[], gates: readonly CheckRun[]): CheckRun | undefined {
  const verdict = decide(head, [".github/workflows/x"], verdicts);
  if (!verdict.ok) return undefined;
  const gate = gates.filter((r) => r.name === GATE_CHECK && r.appId === ACTIONS_APP_ID && r.headSha === head).toSorted((a, b) => b.id - a.id)[0];
  if (gate === undefined) return undefined;
  return gate.status !== "completed" || RERUN.has(gate.conclusion ?? "") ? gate : undefined;
}

type Get = (endpoint: string) => Promise<unknown>;

class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function client(repo: string, method = "GET", accept = "application/vnd.github+json"): (endpoint: string) => Promise<unknown> {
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
      throw new ApiError(res.status, `GitHub answered ${res.status} for ${method} ${repo} ${endpoint}${hint}`);
    }
    if (accept.endsWith(".raw")) return res.text();
    return res.status === 204 || res.status === 201 ? {} : res.json();
  };
}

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

/** How long regate waits for a gate whose run has not ended. The gate job's own limit is 10 minutes. */
const WAIT_MS = 6 * 60_000;
const POLL_MS = Number(process.env.GATE_POLL_MS ?? "15000");

/**
 * After the bot's workflow or verdict finished: re-run each open PR's gate that ended without a pass on a head the bot
 * has since passed. A job re-runs only after its whole workflow run ended, and a gate still running may have read the
 * checks before the verdict landed, so regate waits for those. One PR's error does not stop the others.
 */
async function regate(): Promise<number> {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) throw new Error("GITHUB_REPOSITORY is not set");
  const get = client(repo);
  const post = client(repo, "POST");
  const open = await pages(get, "pulls?state=open");
  let reran = 0;
  const failed: string[] = [];
  const step = async (pr: string, head: string): Promise<"done" | "wait"> => {
    try {
      const [verdicts, gates] = await Promise.all([checkRuns(get, head, VERDICT_CHECK), checkRuns(get, head, GATE_CHECK)]);
      const target = regateTarget(head, verdicts, gates);
      if (target === undefined) return "done";
      const job = fieldsOf(await get(`actions/jobs/${target.id}`));
      const runId = job?.run_id;
      if (typeof runId !== "number") throw new Error(`GitHub returned job ${target.id} without its run`);
      if (job?.status !== "completed") return "wait";
      if (fieldsOf(await get(`actions/runs/${runId}`))?.status !== "completed") return "wait";
      if (!RERUN.has(String(job.conclusion))) return "done";
      await post(`actions/jobs/${target.id}/rerun`);
      console.log(`Gate: re-ran job ${target.id} for ${pr} at ${head}.`);
      reran++;
    } catch (error) {
      failed.push(pr);
      console.log(`Gate: could not re-gate ${pr} at ${head}. ${error instanceof Error ? error.message : String(error)}`);
    }
    return "done";
  };
  let waiting: Array<{ pr: string; head: string }> = [];
  for (const entry of open) {
    const pr = fieldsOf(entry);
    const head = fieldsOf(pr?.head)?.sha;
    if (typeof head !== "string") continue;
    const label = `#${String(pr?.number)}`;
    // oxlint-disable-next-line eslint/no-await-in-loop
    if ((await step(label, head)) === "wait") waiting.push({ pr: label, head });
  }
  const deadline = Date.now() + WAIT_MS;
  while (waiting.length > 0 && Date.now() < deadline) {
    console.log(`Gate: waiting for the gate run of ${waiting.map((w) => w.pr).join(", ")} to end.`);
    // oxlint-disable-next-line eslint/no-await-in-loop
    await Bun.sleep(POLL_MS);
    const still: typeof waiting = [];
    for (const w of waiting) {
      // oxlint-disable-next-line eslint/no-await-in-loop
      if ((await step(w.pr, w.head)) === "wait") still.push(w);
    }
    waiting = still;
  }
  for (const w of waiting) {
    failed.push(w.pr);
    console.log(`Gate: the gate run of ${w.pr} at ${w.head} did not end in ${WAIT_MS / 60_000} minutes; re-run this job.`);
  }
  console.log(`Gate: ${reran} gate job(s) re-ran across ${open.length} open PR(s)${failed.length > 0 ? `; could not re-gate ${failed.join(", ")}` : ""}.`);
  return failed.length === 0 ? 0 : 1;
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { event: { type: "string" }, regate: { type: "boolean" }, repo: { type: "string" }, pr: { type: "string" } } });
  if (values.regate) return regate();
  let repo: string | undefined = values.repo;
  let number: number | undefined = values.pr === undefined ? undefined : Number(values.pr);
  let eventHead: string | undefined;
  if (values.event) {
    const event = fieldsOf(JSON.parse(readFileSync(values.event, "utf8")));
    const pr = fieldsOf(event?.pull_request);
    const n = pr?.number;
    const sha = fieldsOf(pr?.head)?.sha;
    const name = fieldsOf(event?.repository)?.full_name;
    if (typeof n !== "number" || typeof sha !== "string" || typeof name !== "string") throw new Error(`${values.event} names no pull request, head, and repository`);
    [repo, number, eventHead] = [name, n, sha];
  }
  if (repo === undefined || number === undefined || !Number.isSafeInteger(number)) {
    console.error("usage: bun gate.ts --event <path> | --repo owner/name --pr <number>");
    return 2;
  }
  const get = client(repo);

  const current = fieldsOf(await get(`pulls/${number}`));
  const head = fieldsOf(current?.head)?.sha;
  const count = current?.changed_files;
  const base = fieldsOf(fieldsOf(current?.base)?.repo)?.default_branch;
  if (typeof head !== "string" || typeof count !== "number" || typeof base !== "string") {
    throw new Error(`GitHub returned ${repo}#${number} without its head, changed_files, or default branch`);
  }
  if (eventHead !== undefined && head !== eventHead) throw new Error(`${repo}#${number} moved from ${eventHead} to ${head}. The run for the new head decides.`);
  if (count >= MAX_FILES) throw new Error(`${repo}#${number} changes ${count} files. GitHub lists at most ${MAX_FILES}, so the gate cannot see every path. Split the PR.`);
  const files = await pages(get, `pulls/${number}/files`);
  if (files.length !== count) throw new Error(`GitHub listed ${files.length} of ${count} changed files for ${repo}#${number}, so the gate cannot see every path.`);
  const changed = files.flatMap((entry) => {
    const f = fieldsOf(entry);
    if (typeof f?.filename !== "string") throw new Error(`GitHub returned a changed file without a name for ${repo}#${number}`);
    return typeof f.previous_filename === "string" ? [f.filename, f.previous_filename] : [f.filename];
  });

  // The head tree, to follow symlinks. Read before the optional files: it proves the token reads contents, so a 404 there means absent.
  const tree = fieldsOf(await get(`git/trees/${head}?recursive=1`));
  if (tree?.truncated !== false || !Array.isArray(tree.tree)) throw new Error(`GitHub cut the file tree of ${head}, so the gate cannot see every symlink.`);
  const entries = tree.tree.map((entry): TreeEntry => {
    const e = fieldsOf(entry);
    if (typeof e?.path !== "string" || typeof e.mode !== "string" || typeof e.sha !== "string") throw new Error(`GitHub returned a malformed tree entry for ${head}`);
    return { path: e.path, mode: e.mode, sha: e.sha };
  });
  const raw = client(repo, "GET", "application/vnd.github.raw");
  // A file name is PR data: encode each segment so `?` or `#` in it cannot change the ref or path read.
  const at = (path: string, ref: string): string => `contents/${path.split("/").map((segment) => encodeURIComponent(segment)).join("/")}?ref=${encodeURIComponent(ref)}`;
  const optional = async (path: string): Promise<string | undefined> => {
    try {
      return String(await raw(at(path, base)));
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
    own = config === undefined ? [] : (parsePrKitConfig(config, `${repo}@${base}:${CONFIG_PATH}`).gateProtected ?? []);
  } catch (error) {
    everything = true;
    console.log(`Gate: note. ${error instanceof Error ? error.message : String(error)} Until it is fixed on ${base}, every changed path counts, so every PR needs the review bot's pass.`);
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
  const workflows = touched
    ? files.flatMap((entry) => {
        const f = fieldsOf(entry);
        return typeof f?.filename === "string" && f.status !== "removed" && WORKFLOW_FILE.test(f.filename) ? [f.filename] : [];
      })
    : [];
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
  if (process.env.GITHUB_ACTIONS === "true") console.log(revisionLine(import.meta.dir));
  const code = await main().catch((e: unknown) => {
    console.log(`Gate: fail closed. ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  });
  if (stop) console.log(`::${stop}::`);
  process.exit(code);
}
