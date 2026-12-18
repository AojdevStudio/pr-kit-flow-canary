#!/usr/bin/env bun
/**
 * Gate of record. The caller runs it from the default branch on pull_request_target and never checks
 * out PR code. A PR that changes a protected path passes only when the review bot's pinned verdict
 * (`pullfrog-approval` from app 1768019) passed its exact head. Every other PR passes.
 *
 *   bun gate.ts --event "$GITHUB_EVENT_PATH"      (in Actions, on pull_request_target)
 *   bun gate.ts --regate                           (in Actions, after the review bot's workflow ran)
 *   bun gate.ts --repo owner/name --pr 12          (read-only dry run, GITHUB_TOKEN or GH_TOKEN)
 */

import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";

/** Files that define a required check, a gate, or a hook. Any workflow file can add a job that forges a check, so no workflow is left out. */
export const PROTECTED: readonly string[] = [
  ".github/workflows/**",
  ".github/actions/**",
  ".github/pr-kit.json",
  ".githooks/**",
  ".review-gate",
  ".review-gate/**",
  ".pr-kit/**",
  "packages/pr-kit/**",
  "packages/delivery-doctor/policy.json",
  "packages/delivery-doctor/exceptions.json",
];
export const VERDICT_CHECK = "pullfrog-approval";
export const VERDICT_APP_ID = 1_768_019;
/** The caller's job name. The ruleset requires this check from GitHub Actions (app 15368). */
export const GATE_CHECK = "Gate of record";
export const ACTIONS_APP_ID = 15_368;
/** GitHub lists at most 3,000 files of a pull request. At the cap the list may be cut, so the gate fails closed. */
export const MAX_FILES = 3000;

export interface CheckRun {
  readonly id: number;
  readonly name: string;
  readonly appId: number | undefined;
  readonly headSha: string;
  readonly status: string;
  readonly conclusion: string | null;
}

export type Decision = { readonly ok: true; readonly line: string } | { readonly ok: false; readonly line: string };

const globRe = (glob: string): RegExp =>
  new RegExp(
    `^${glob
      .split("**")
      .map((part) => part.replaceAll(/[.+^${}()|[\]\\?]/gu, String.raw`\$&`).replaceAll("*", "[^/]*"))
      .join(".*")}$`,
    "u",
  );
const PROTECTED_RE = PROTECTED.map(globRe);

/** Protected paths among the changed paths, matched case-insensitively because macOS and Windows checkouts fold case. */
export function protectedPaths(paths: readonly string[]): string[] {
  return [...new Set(paths)].filter((p) => PROTECTED_RE.some((re) => re.test(p.toLowerCase())));
}

/**
 * The verdict on a PR. `runs` are every check run named VERDICT_CHECK on the head. A run of that name from
 * another app makes the verdict ambiguous, so the gate refuses it. Among the bot's runs the newest decides,
 * as GitHub's own required-check rule does.
 */
export function decide(head: string, changed: readonly string[], runs: readonly CheckRun[], grants: readonly string[] = []): Decision {
  const hit = protectedPaths(changed);
  if (hit.length === 0) return { ok: true, line: `Gate: pass. No protected path among ${changed.length} changed path(s).` };
  const shown = `${hit.slice(0, 10).join(", ")}${hit.length > 10 ? `, and ${hit.length - 10} more` : ""}`;
  if (grants.length > 0) {
    return { ok: false, line: `Gate: fail. A changed workflow grants a job an OIDC token (${grants.join("; ")}). That job can mint the review bot's token and post its verdict, so no bot pass clears this PR. The owner lands it.` };
  }
  const named = runs.filter((r) => r.name === VERDICT_CHECK && r.headSha === head);
  const foreign = named.filter((r) => r.appId !== VERDICT_APP_ID);
  if (foreign.length > 0) {
    return { ok: false, line: `Gate: fail. ${foreign.length} ${VERDICT_CHECK} check run(s) on ${head} come from app(s) ${[...new Set(foreign.map((r) => r.appId))].join(", ")}, not ${VERDICT_APP_ID}. Protected: ${shown}.` };
  }
  const latest = named.toSorted((a, b) => b.id - a.id)[0];
  if (latest === undefined) {
    return { ok: false, line: `Gate: fail. This PR changes ${hit.length} protected path(s) (${shown}) and has no ${VERDICT_CHECK} from app ${VERDICT_APP_ID} on ${head}. The review bot must pass this exact head.` };
  }
  if (latest.status !== "completed" || latest.conclusion !== "success") {
    return { ok: false, line: `Gate: fail. The newest ${VERDICT_CHECK} on ${head} is ${latest.status}/${latest.conclusion ?? "none"} (check run ${latest.id}). Protected: ${shown}.` };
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

export function parseCheckRun(x: unknown): CheckRun {
  const f = fieldsOf(x);
  const { id, name, head_sha: headSha, status, conclusion } = f ?? {};
  const appId = fieldsOf(f?.app)?.id;
  if (typeof id !== "number" || typeof name !== "string" || typeof headSha !== "string" || typeof status !== "string") {
    throw new Error("GitHub returned a malformed check run, so the verdict cannot be read.");
  }
  return { id, name, headSha, status, conclusion: typeof conclusion === "string" ? conclusion : null, appId: typeof appId === "number" ? appId : undefined };
}

/**
 * The gate check run to re-run once the bot passed a head, or undefined. Only a failed gate re-runs,
 * and only when the newest bot verdict on that head passed. An Actions check run id is its job id.
 */
export function regateTarget(head: string, verdicts: readonly CheckRun[], gates: readonly CheckRun[]): CheckRun | undefined {
  const verdict = decide(head, [".github/workflows/x"], verdicts);
  if (!verdict.ok) return undefined;
  const gate = gates.filter((r) => r.name === GATE_CHECK && r.appId === ACTIONS_APP_ID && r.headSha === head).toSorted((a, b) => b.id - a.id)[0];
  return gate?.status === "completed" && gate.conclusion === "failure" ? gate : undefined;
}

type Get = (endpoint: string) => Promise<unknown>;

function client(repo: string, method = "GET", accept = "application/vnd.github+json"): (endpoint: string) => Promise<unknown> {
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN is not set, so the pull request cannot be read");
  const api = process.env.GITHUB_API_URL ?? "https://api.github.com";
  return async (endpoint) => {
    const res = await fetch(`${api}/repos/${repo}/${endpoint}`, {
      method,
      headers: { Accept: accept, Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" },
    });
    if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${method} ${repo} ${endpoint}`);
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

/** After the bot's workflow ran: re-run each open PR's failed gate whose head the bot has since passed. */
async function regate(): Promise<number> {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) throw new Error("GITHUB_REPOSITORY is not set");
  const get = client(repo);
  const post = client(repo, "POST");
  const open = await get("pulls?state=open&per_page=100");
  if (!Array.isArray(open)) throw new Error("Expected a list of open pull requests");
  let reran = 0;
  for (const entry of open) {
    const pr = fieldsOf(entry);
    const head = fieldsOf(pr?.head)?.sha;
    if (typeof head !== "string") continue;
    // oxlint-disable-next-line eslint/no-await-in-loop
    const [verdicts, gates] = await Promise.all([checkRuns(get, head, VERDICT_CHECK), checkRuns(get, head, GATE_CHECK)]);
    const target = regateTarget(head, verdicts, gates);
    if (target === undefined) continue;
    // oxlint-disable-next-line eslint/no-await-in-loop
    await post(`actions/jobs/${target.id}/rerun`);
    console.log(`Gate: re-ran job ${target.id} for #${String(pr?.number)} at ${head}.`);
    reran++;
  }
  console.log(`Gate: ${reran} gate job(s) re-ran across ${open.length} open PR(s).`);
  return 0;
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
  if (typeof head !== "string" || typeof count !== "number") throw new Error(`GitHub returned ${repo}#${number} without its head or changed_files`);
  if (eventHead !== undefined && head !== eventHead) throw new Error(`${repo}#${number} moved from ${eventHead} to ${head}. The run for the new head decides.`);
  if (count >= MAX_FILES) throw new Error(`${repo}#${number} changes ${count} files. GitHub lists at most ${MAX_FILES}, so the gate cannot see every path. Split the PR.`);
  const files = await pages(get, `pulls/${number}/files`);
  if (files.length !== count) throw new Error(`GitHub listed ${files.length} of ${count} changed files for ${repo}#${number}, so the gate cannot see every path.`);
  const changed = files.flatMap((entry) => {
    const f = fieldsOf(entry);
    if (typeof f?.filename !== "string") throw new Error(`GitHub returned a changed file without a name for ${repo}#${number}`);
    return typeof f.previous_filename === "string" ? [f.filename, f.previous_filename] : [f.filename];
  });
  const touched = protectedPaths(changed).length > 0;
  // Each workflow file the PR adds or changes, read at the head as text. It is data here, never run.
  const workflows = touched
    ? files.flatMap((entry) => {
        const f = fieldsOf(entry);
        return typeof f?.filename === "string" && f.status !== "removed" && WORKFLOW_FILE.test(f.filename) ? [f.filename] : [];
      })
    : [];
  const raw = client(repo, "GET", "application/vnd.github.raw");
  // A file name is PR data: encode each segment so `?` or `#` in it cannot change the ref or path read.
  const grantsOf = async (path: string): Promise<string[]> => {
    const encoded = path.split("/").map((segment) => encodeURIComponent(segment)).join("/");
    return tokenGrants(path, String(await raw(`contents/${encoded}?ref=${head}`)));
  };
  const grants = (await Promise.all(workflows.map(grantsOf))).flat();
  const runs = touched ? await checkRuns(get, head, VERDICT_CHECK) : [];
  const decision = decide(head, changed, runs, grants);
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
