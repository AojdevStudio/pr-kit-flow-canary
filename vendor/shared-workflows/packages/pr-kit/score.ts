#!/usr/bin/env bun
/**
 * Scores a pull request's merge danger with Jev (TypeSafe AI) and posts it as the
 * `merge-danger` commit status on the exact head.
 * Runs from the centrally released PR kit action on pull_request_target without checking out PR code.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { withoutSection } from "./contract";
import { revisionLine } from "./release";
import { combine, CONTROLS, DOORS, LIKELIHOODS, QUESTIONS, RADII, REACHES, type Axes, type Radius } from "./rubric";

export { combine, CONTROLS, DOORS, LIKELIHOODS, MATRIX, QUESTIONS, RADII, REACHES, type Axes, type Radius } from "./rubric";
export const STATUS_CONTEXT = "merge-danger";

const JEV_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
export const REQUEST_TIMEOUT_MS = 30_000;
const REQUEST_BYTE_BUDGET = 30_000;
const HIDDEN_LINE_FLOOR: Radius = "high";
const MAX_PARTS = 24;
export const SCORING_REQUEST_WINDOWS = 6;
const DESCRIPTION_MAX = 140;
export const KEY_FILE = "/etc/merge-danger/typesafe_api_key";

export interface PullEvent {
  number: number;
  title: string;
  body: string;
  headSha: string;
  baseSha: string;
}

const SHA = /^[0-9a-f]{40}$/u;
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const shaOf = (x: unknown, what: string): string => {
  const sha = isObj(x) ? x.sha : undefined;
  if (typeof sha !== "string" || !SHA.test(sha)) throw new Error(`the event's ${what}.sha is not a commit SHA`);
  return sha;
};

export function parseEvent(event: unknown): PullEvent {
  const pr = isObj(event) ? event.pull_request : undefined;
  if (!isObj(pr) || typeof pr.number !== "number") throw new Error("the event holds no pull_request payload");
  return {
    number: pr.number,
    title: typeof pr.title === "string" ? pr.title : "",
    body: typeof pr.body === "string" ? pr.body : "",
    headSha: shaOf(pr.head, "head"),
    baseSha: shaOf(pr.base, "base"),
  };
}

export type Rating = { [K in keyof Axes]: { value: Axes[K]; p: number } };
const radiusOf = (r: Rating): Radius => combine({ door: r.door.value, reach: r.reach.value, likelihood: r.likelihood.value, control: r.control.value });

const DOOR_DANGER = ["two_way", "unclear", "one_way"] as const satisfies readonly Axes["door"][];
const CONTROL_DANGER = ["no", "neutral", "weakens"] as const satisfies readonly Axes["control"][];

function worse<T extends string>(danger: readonly T[], a: { value: T; p: number }, b: { value: T; p: number }): { value: T; p: number } {
  const by = danger.indexOf(b.value) - danger.indexOf(a.value);
  return by > 0 || (by === 0 && b.p > a.p) ? b : a;
}

const worst = (a: Rating, b: Rating): Rating => ({
  door: worse(DOOR_DANGER, a.door, b.door),
  reach: worse(REACHES, a.reach, b.reach),
  likelihood: worse(LIKELIHOODS, a.likelihood, b.likelihood),
  control: worse(CONTROL_DANGER, a.control, b.control),
});

export type Rated = { state: "success"; radius: Radius; axes: Rating };
export type TooLarge = { state: "success"; radius: "high"; tooLarge: string };
type Failed = { state: "error"; why: string };
export type Outcome = Rated | TooLarge | Failed;

const shown = (value: string) => value.replace("_", "-");
export const describeRating = (r: Rated): string =>
  `Blast radius ${r.radius}. ${(Object.keys(r.axes) as (keyof Axes)[]).map((k) => `${k} ${shown(r.axes[k].value)} ${r.axes[k].p.toFixed(2)}`).join(", ")}.${r.radius === radiusOf(r.axes) ? "" : " Floor: a hidden line."}`;
export const RATING = /^Blast radius (none|low|medium|high)\b/u;
export const TOO_LARGE = "Too large to score";
export const describeOutcome = (r: Rated | TooLarge): string => ("tooLarge" in r ? `Blast radius ${r.radius}. ${TOO_LARGE}: ${r.tooLarge}. The owner decides.` : describeRating(r));

const SECRET_SHAPES: readonly (readonly [RegExp, string])[] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gu, "[REDACTED]"],
  [/\b([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASS)|KEY|TOKEN|SECRET|PASSWORD)=("[^"]*"|'[^']*'|\S+)/giu, "$1=[REDACTED]"],
  [/(Authorization:\s*Bearer\s+)\S+/giu, "$1[REDACTED]"],
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/gu, "[REDACTED]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/gu, "[REDACTED]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/gu, "[REDACTED]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/gu, "[REDACTED]"],
  [/\bAKIA[0-9A-Z]{16}\b/gu, "[REDACTED]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/gu, "[REDACTED]"],
];
const redact = (text: string) => SECRET_SHAPES.reduce((t, [re, to]) => t.replace(re, to), text);
export const PRIVATE_KEY_MARKER = /-----(?:BEGIN|END) [A-Z ]*PRIVATE KEY-----/u;

const PNG_URI = /data:image\/png;base64,([A-Za-z0-9+/]+={0,2})/gu;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function wholePng(bytes: Buffer): boolean {
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
  for (let at = 8; at + 12 <= bytes.length; ) {
    const type = bytes.toString("latin1", at + 4, at + 8);
    const end = at + 12 + bytes.readUInt32BE(at);
    if (end > bytes.length || (at === 8 && type !== "IHDR")) return false;
    if (type === "IEND") return end === bytes.length;
    at = end;
  }
  return false;
}

const opaqueRasters = (diff: string) =>
  diff.replace(PNG_URI, (uri, data: string) => {
    const bytes = Buffer.from(data, "base64");
    if (bytes.toString("base64") !== data || !wholePng(bytes)) return uri;
    return `data:image/png;base64,[opaque PNG: ${bytes.length} bytes, sha256 ${createHash("sha256").update(bytes).digest("hex")}]`;
  });

export const jevState = (pr: { title: string; body: string }, diff: string) => ({
  title: redact(pr.title),
  body: redact(withoutSection(pr.body, "Merge danger")),
  diff: redact(opaqueRasters(diff)),
});
type JevState = ReturnType<typeof jevState>;
const requestFor = (state: JevState) => ({ model: "jev-latest", state, questions: QUESTIONS });
const requestBytes = (state: JevState) => Buffer.byteLength(JSON.stringify(requestFor(state)), "utf8");

const unreadableLine = (line: string) => {
  const content = line.slice(1);
  return `${line.slice(0, 1)}[line too long to read: ${Buffer.byteLength(content, "utf8")} bytes, sha256 ${createHash("sha256").update(content).digest("hex")}]`;
};

type Parts = { states: JevState[]; hidden: boolean };

function statesFor(pr: { title: string; body: string }, diff: string): Parts | { tooLarge: string } {
  const whole = jevState(pr, diff);
  if (requestBytes(whole) <= REQUEST_BYTE_BUDGET) return { states: [whole], hidden: false };
  const lines = whole.diff.split("\n");
  const inventory = lines.filter((line) => line.startsWith("diff --git ")).map((line) => line.replace(/^diff --git a\/(.+) b\/\1$/u, "$1")).join("\n");
  const label = `[Scorer note: this is one part of a complete diff, not a patch to apply. Every text line appears in some part, as its text or, when it is too long for any part, as a marker with its byte length and SHA-256 that hides its text. File and hunk headers repeat at boundaries. Other parts contain the remaining source. The worst answer on each axis across all parts counts. Full file inventory follows.]\n${inventory}\n[Part source follows.]\n`;
  const part = (source: string[]): JevState => ({ ...whole, diff: label + source.join("\n") });
  const bound = `${REQUEST_BYTE_BUDGET} bytes`;
  if (requestBytes(part([])) > REQUEST_BYTE_BUDGET) return { tooLarge: `the title, body, and file inventory do not fit in ${bound}` };
  const parts: JevState[] = [];
  let source: string[] = [];
  let fileHeaders: string[] = [];
  let hunkHeader: string | undefined;
  let hidden = false;
  for (const raw of lines) {
    const startsFile = raw.startsWith("diff --git ");
    const startsHunk = raw.startsWith("@@");
    let line = raw;
    if (requestBytes(part([...source, line])) > REQUEST_BYTE_BUDGET) {
      const context = startsFile ? [] : [...fileHeaders, ...(startsHunk || hunkHeader === undefined ? [] : [hunkHeader])];
      if (requestBytes(part([...context, line])) > REQUEST_BYTE_BUDGET) {
        line = unreadableLine(raw);
        hidden = true;
      }
    }
    if (requestBytes(part([...source, line])) > REQUEST_BYTE_BUDGET) {
      if (source.length === 0) return { tooLarge: `a source line does not fit in ${bound}` };
      parts.push(part(source));
      if (parts.length >= MAX_PARTS) return { tooLarge: `it needs more than ${MAX_PARTS} parts of ${bound}` };
      source = startsFile ? [] : [...fileHeaders, ...(startsHunk || hunkHeader === undefined ? [] : [hunkHeader])];
      if (requestBytes(part([...source, line])) > REQUEST_BYTE_BUDGET) return { tooLarge: `a source line and its file context do not fit in ${bound}` };
    }
    source.push(line);
    if (startsFile) {
      fileHeaders = [line];
      hunkHeader = undefined;
    } else if (startsHunk) hunkHeader = line;
    else if (hunkHeader === undefined) fileHeaders.push(line);
  }
  if (source.length > 0) parts.push(part(source));
  return { states: parts, hidden };
}

export const inputFingerprint = (pr: PullEvent): string =>
  createHash("sha256").update(JSON.stringify([pr.number, pr.headSha, pr.baseSha, jevState(pr, "")])).digest("hex");

export type ScoreEvidence = { inputs: string; radius: Radius; tooLarge?: never } | { inputs: string; radius: "high"; tooLarge: true };
export const PROOF_PREFIX = "merge-danger-proof: ";

export const evidenceLine = (pr: PullEvent, rating: Radius | typeof TOO_LARGE): string =>
  `${PROOF_PREFIX}${JSON.stringify((rating === TOO_LARGE ? { inputs: inputFingerprint(pr), radius: "high", tooLarge: true } : { inputs: inputFingerprint(pr), radius: rating }) satisfies ScoreEvidence)}`;

const probability = (x: unknown): x is number => typeof x === "number" && x >= 0 && x <= 1;
type Answer<T extends string> = { value: T; p: number } | string;

function distribution(byOption: Record<string, unknown>, keys: readonly string[]): number[] | string {
  const ps = keys.map((k) => byOption[k]);
  if (!ps.every(probability)) return "unexpected shape";
  const total = ps.reduce((sum, p) => sum + p, 0);
  return Math.abs(total - 1) > 0.05 ? `probabilities that do not sum to 1 (they sum to ${total.toFixed(2)})` : ps;
}

function choiceOf<T extends string>(answer: unknown, options: readonly T[]): Answer<T> {
  if (!isObj(answer) || answer.type !== "choice" || !isObj(answer.probabilities)) return "unexpected shape";
  const value = options.find((o) => o === answer.choice);
  if (value === undefined) return `not one of ${options.join(", ")}`;
  const ps = distribution(answer.probabilities, options);
  return typeof ps === "string" ? ps : { value, p: ps[options.indexOf(value)] ?? 0 };
}

function levelOf<T extends string>(answer: unknown, levels: readonly T[]): Answer<T> {
  if (!isObj(answer) || answer.type !== "score" || !isObj(answer.probabilities)) return "unexpected shape";
  const ps = distribution(answer.probabilities, levels.map((_, i) => String(i)));
  if (typeof ps === "string") return ps;
  const top = ps.reduce((best, p, i) => (p > (ps[best] ?? 0) ? i : best), 0);
  return { value: levels[top] ?? levels[0]!, p: ps[top] ?? 0 };
}

export function rate(response: unknown): Rated | Failed {
  const answers = isObj(response) && isObj(response.answers) ? response.answers : {};
  const fail = (axis: string, why: string): Failed => ({ state: "error", why: `Jev answered ${axis} with ${why}.` });
  const door = choiceOf(answers.door, DOORS);
  if (typeof door === "string") return fail("door", door);
  const reach = levelOf(answers.reach, REACHES);
  if (typeof reach === "string") return fail("reach", reach);
  const likelihood = levelOf(answers.likelihood, LIKELIHOODS);
  if (typeof likelihood === "string") return fail("likelihood", likelihood);
  const control = choiceOf(answers.control, CONTROLS);
  if (typeof control === "string") return fail("control", control);
  const axes = { door, reach, likelihood, control };
  return { state: "success", radius: radiusOf(axes), axes };
}

export interface ScoreRun {
  event: PullEvent;
  repo: string;
  token: string;
  key: string | undefined;
  keyFile: string;
  api: string;
  runUrl: string;
  runAttempt: string;
  fetch: typeof fetch;
  timeoutMs?: number | undefined;
}

const firstLine = (text: string) => (text.trim().split("\n")[0] ?? "").slice(0, 80);

function readKeyFile(path: string): string | undefined {
  try {
    const key = readFileSync(path, "utf8").trim() || undefined;
    if (key) console.log(`::add-mask::${key.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`);
    return key;
  } catch (err) {
    if (isObj(err) && err.code === "ENOENT") return undefined;
    throw err;
  }
}

async function ask(run: ScoreRun, key: string, state: JevState): Promise<Rated | Failed> {
  const jevRes = await run.fetch(JEV_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify(requestFor(state)),
    signal: AbortSignal.timeout(run.timeoutMs ?? REQUEST_TIMEOUT_MS),
    redirect: "error",
  });
  const text = await jevRes.text();
  if (!jevRes.ok) return { state: "error", why: `Jev answered ${jevRes.status}: ${firstLine(text.split(key).join("[REDACTED]"))}` };
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    return { state: "error", why: "Jev answered in an unexpected shape (not JSON)." };
  }
  return rate(answer);
}

async function judge(run: ScoreRun): Promise<Outcome> {
  const key = run.key || readKeyFile(run.keyFile);
  if (!key) return { state: "error", why: "no Jev key on this runner" };
  const { event } = run;
  const diffRes = await run.fetch(`${run.api}/repos/${run.repo}/compare/${event.baseSha}...${event.headSha}`, {
    headers: { Accept: "application/vnd.github.diff", Authorization: `Bearer ${run.token}`, "X-GitHub-Api-Version": "2022-11-28" },
    signal: AbortSignal.timeout(run.timeoutMs ?? REQUEST_TIMEOUT_MS),
  });
  const diff = await diffRes.text();
  if (!diffRes.ok) return { state: "error", why: `GitHub answered ${diffRes.status} for the diff: ${firstLine(diff)}` };
  if (diff.trim() === "") return { state: "error", why: "the diff is empty, so there is nothing to rate." };
  if ([event.title, event.body, diff].some((text) => PRIVATE_KEY_MARKER.test(text))) {
    return { state: "error", why: "the inputs contain private-key markers. Remove the key or markers before scoring." };
  }
  const split = statesFor(event, diff);
  if ("tooLarge" in split) return { state: "success", radius: "high", tooLarge: split.tooLarge };
  const requestTimeout = run.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const expiresAt = performance.now() + SCORING_REQUEST_WINDOWS * requestTimeout;
  let axes: Rating | undefined;
  for (const state of split.states) {
    const remaining = expiresAt - performance.now();
    if (remaining <= 0) return { state: "error", why: "the combined scoring time budget expired. The owner decides." };
    // oxlint-disable-next-line eslint/no-await-in-loop
    const outcome = await ask({ ...run, timeoutMs: Math.min(requestTimeout, remaining) }, key, state);
    if (outcome.state === "error") return outcome;
    axes = axes === undefined ? outcome.axes : worst(axes, outcome.axes);
  }
  if (axes === undefined) return { state: "error", why: "the diff gave no part to rate." };
  const radius = radiusOf(axes);
  const finalRadius = split.hidden ? (RADII[Math.max(RADII.indexOf(radius), RADII.indexOf(HIDDEN_LINE_FLOOR))] ?? "high") : radius;
  return { state: "success", radius: finalRadius, axes };
}

async function livePr(run: Pick<ScoreRun, "api" | "repo" | "token" | "fetch" | "timeoutMs">, number: number): Promise<PullEvent> {
  const res = await run.fetch(`${run.api}/repos/${run.repo}/pulls/${number}`, {
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${run.token}`, "X-GitHub-Api-Version": "2022-11-28" },
    signal: AbortSignal.timeout(run.timeoutMs ?? REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`GitHub answered ${res.status} for PR #${number}: ${firstLine(await res.text())}`);
  return parseEvent({ pull_request: await res.json() });
}

async function post(run: ScoreRun, outcome: Outcome): Promise<Outcome> {
  const description = outcome.state === "success" ? describeOutcome(outcome) : `Not rated: ${outcome.why}`;
  const res = await run.fetch(`${run.api}/repos/${run.repo}/statuses/${run.event.headSha}`, {
    method: "POST",
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${run.token}`, "X-GitHub-Api-Version": "2022-11-28" },
    body: JSON.stringify({ state: outcome.state, context: STATUS_CONTEXT, description: description.slice(0, DESCRIPTION_MAX), target_url: `${run.runUrl}/attempts/${run.runAttempt}#inputs=${inputFingerprint(run.event)}` }),
    signal: AbortSignal.timeout(run.timeoutMs ?? REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`GitHub refused the ${STATUS_CONTEXT} status with ${res.status}: ${firstLine(await res.text())}`);
  return outcome;
}

export async function score(run: ScoreRun): Promise<Outcome> {
  return post(run, await judge(run).catch((err: unknown): Outcome => ({ state: "error", why: `the scorer failed: ${err instanceof Error ? err.message : String(err)}` })));
}

if (import.meta.main) {
  console.log(revisionLine(import.meta.dir));
  const { values } = parseArgs({ options: { event: { type: "string" } } });
  const env = (name: string) => {
    const value = process.env[name];
    if (!value) throw new Error(`${name} is not set. Run score.ts from the merge-danger workflow.`);
    return value;
  };
  if (!values.event) throw new Error("usage: bun score.ts --event <path>");
  const repo = env("GITHUB_REPOSITORY");
  const github = { repo, token: env("GITHUB_TOKEN"), api: process.env.GITHUB_API_URL ?? "https://api.github.com", fetch };
  const saved = parseEvent(JSON.parse(readFileSync(values.event, "utf8")));
  const run: ScoreRun = {
    ...github,
    event: saved,
    key: process.env.TYPESAFE_API_KEY || undefined,
    keyFile: KEY_FILE,
    runUrl: `${process.env.GITHUB_SERVER_URL ?? "https://github.com"}/${repo}/actions/runs/${env("GITHUB_RUN_ID")}`,
    runAttempt: env("GITHUB_RUN_ATTEMPT"),
  };
  const event = await livePr(github, saved.number).catch((err: unknown): Failed => ({ state: "error", why: `the scorer could not read the live PR: ${err instanceof Error ? err.message : String(err)}` }));
  if ("state" in event) {
    await post(run, event);
    console.error(`${STATUS_CONTEXT}: error. ${event.why}`);
    process.exit(1);
  }
  if (event.headSha !== saved.headSha) {
    console.log(`${STATUS_CONTEXT}: skipped. The head moved from ${saved.headSha.slice(0, 7)} to ${event.headSha.slice(0, 7)}, and the run for ${event.headSha.slice(0, 7)} scores it.`);
    process.exit(0);
  }
  const outcome = await score({ ...run, event });
  if (outcome.state === "success") {
    console.log(evidenceLine(event, "tooLarge" in outcome ? TOO_LARGE : outcome.radius));
    console.log(`${STATUS_CONTEXT}: ${describeOutcome(outcome)}`);
  } else {
    console.error(`${STATUS_CONTEXT}: ${outcome.state}. ${outcome.why}`);
    process.exit(1);
  }
}
