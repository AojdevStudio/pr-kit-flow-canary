#!/usr/bin/env bun
/**
 * Checks a PR body against the contract. The same rules as the gate and CI.
 *
 *   bun check.ts body.md [--title "fix(x): y"] [--draft]   # before opening a PR
 *   bun check.ts --event "$GITHUB_EVENT_PATH"              # in the pr-kit workflow
 *
 * With --event, the payload only names the PR. Its title, body, and draft state come from the API
 * at run time, so a run that starts after a later edit checks that edit, not its own event's snapshot.
 * A run whose event head is no longer the PR's head fails, because its verdict would land on an old
 * commit while describing the new one. That mode needs GITHUB_TOKEN with pull-requests: read.
 *
 * With --event, it also runs every model in the repo's committed list (FLOW_LIST) at the event's head,
 * whatever the body says, so a body edit cannot change which models ran on a commit. Each spec and the
 * .tla files in its folder are read from the API at the head, never a checkout, and checked with the
 * pinned everystate (flow.ts). That needs contents: read. A repo with no list has no models to run. The
 * body's Flow section is intent. It is checked against the list at the PR's merge base and at its head
 * (flowListViolations in contract.ts), the same rule the merge gate runs, and never against the PR's file
 * list, which GitHub cuts off at 3,000 files. A body file is checked for shape only.
 *
 * With --event, the PR's title, body, and model output all print with workflow commands suspended under a
 * random token, so no PR text can add an annotation, mask a value, or end a group. All output goes to
 * stdout then, so the suspend line always comes before PR text.
 *
 * Exit 0 passes, exit 1 lists every violation with its fix.
 */

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { checkPullRequest, FLOW_LIST, FLOW_LIST_BYTES, flowListTooLarge, flowListViolations, formatViolations, type PullRequest } from "./contract";
import { checkModel, installEverystate, LIMITS, readAtCommit, RunLimit, TooLarge, type Head, type RunBudget } from "./flow";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { title: { type: "string" }, draft: { type: "boolean" }, event: { type: "string" } },
});

type Fields = Record<string, unknown>;
const fieldsOf = (x: unknown): Fields | undefined => (typeof x === "object" && x !== null ? Object.fromEntries(Object.entries(x)) : undefined);

function pullRequestOf(fields: Fields): PullRequest {
  const { title, body, draft } = fields;
  return { title: typeof title === "string" ? title : "", body: typeof body === "string" ? body : "", draft: draft === true };
}

interface EventPr {
  pr: PullRequest;
  read: Head;
  /** The commit the PR's diff starts from, read at the PR's current base. */
  base: Head;
  /** Throws unless GitHub can read the head commit, so a 404 for the list means the list is absent. */
  headReadable(): Promise<void>;
}

async function fromEvent(path: string): Promise<EventPr> {
  const event = fieldsOf(JSON.parse(readFileSync(path, "utf8")));
  const pr = fieldsOf(event?.pull_request);
  const number = pr?.number;
  const head = fieldsOf(pr?.head)?.sha;
  const repo = fieldsOf(event?.repository)?.full_name;
  if (typeof number !== "number" || typeof head !== "string" || typeof repo !== "string") throw new Error(`${path} names no pull request, head, and repository`);
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN is not set, so the current PR cannot be read");
  const api = process.env.GITHUB_API_URL ?? "https://api.github.com";
  const get = async (endpoint: string): Promise<unknown> => {
    const res = await fetch(`${api}/repos/${repo}/${endpoint}`, {
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" },
    });
    if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${repo} ${endpoint}: ${(await res.text()).split("\n")[0]}`);
    return res.json();
  };
  const current = fieldsOf(await get(`pulls/${number}`));
  if (!current) throw new Error(`GitHub returned no pull request for ${repo}#${number}`);
  const currentHead = fieldsOf(current.head)?.sha;
  if (currentHead !== head) throw new Error(`${repo}#${number} moved from ${head} to ${String(currentHead)}. The run for the new head decides.`);
  const baseSha = fieldsOf(current.base)?.sha;
  if (typeof baseSha !== "string") throw new Error(`GitHub returned ${repo}#${number} without its base commit`);
  // The merge base is where the PR's diff starts. per_page=1 keeps the commit list short. The answer still names it.
  const mergeBase = fieldsOf(fieldsOf(await get(`compare/${baseSha}...${head}?per_page=1`))?.merge_base_commit)?.sha;
  if (typeof mergeBase !== "string") throw new Error(`GitHub compared ${baseSha}...${head} in ${repo} without a merge base commit`);
  const budget: RunBudget = { held: 0 };
  return {
    pr: pullRequestOf(current),
    // One run budget covers the head and the merge base, so the base's list counts toward the run limit.
    read: readAtCommit(api, repo, head, token, LIMITS, budget),
    base: readAtCommit(api, repo, mergeBase, token, LIMITS, budget),
    async headReadable() {
      await get(`git/commits/${head}`);
    },
  };
}

// The token is unguessable, so nothing a PR prints can resume commands. Commands resume at exit, so the
// job's later steps, such as setup-bun's cache save, can still annotate.
const token = values.event ? randomUUID() : undefined;
if (token) {
  console.log(`::stop-commands::${token}`);
  process.on("exit", () => console.log(`::${token}::`));
}
const fail = token ? console.log : console.error;

let pr: PullRequest;
let event: EventPr | undefined;
if (values.event) {
  event = await fromEvent(values.event);
  pr = event.pr;
} else if (positionals[0]) {
  pr = { title: values.title, body: readFileSync(positionals[0], "utf8"), draft: values.draft };
} else {
  console.error('usage: bun check.ts <body.md> [--title "..."] [--draft] | --event <path>');
  process.exit(1);
}

const verdict = checkPullRequest(pr);
if (!verdict.ok) {
  fail(`PR body contract: ${verdict.violations.length} violation(s).\n${formatViolations(verdict.violations)}`);
  process.exit(1);
}
console.log(`PR body contract: pass. Door ${verdict.door}, blast radius ${verdict.blastRadius}.`);

const { flow } = verdict;
if (!event) {
  console.log(flow.kind === "none" ? `Flow: none. ${flow.reason}` : `Flow: ${flow.models.length} entry(s) named. CI checks them against ${FLOW_LIST} and runs every listed model.`);
  process.exit(0);
}

/**
 * The list's text at one commit. A head list over the cap is refused with the message the merge gate gives. A
 * merge-base list over the cap counts as empty, as in flowListViolations, so a PR can still shrink or delete it.
 */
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
// GitHub answers 404 for a missing file and for a commit it cannot read, so the commit must read first.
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
  // Once the run's read budget is spent, no later model can read its files, so the run stops here.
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
