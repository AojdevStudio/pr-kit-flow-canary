/**
 * The PR body contract: the shape every pull request must have before it opens or merges.
 * Pure functions only, so the local hook, the CLI, and hosted CI all run the exact same rules.
 *
 * The body has six fixed sections in order, with nothing above the first one:
 *   Problem, Change, Flow, Proof, Review, Merge danger
 * and its last line names the model and harness: `Changes made by <model> via <harness>`.
 */

import {
  evaluateEvidence,
  fencedMask,
  type ChangedFile,
  type CommitFiles,
  type EvidenceVerdict,
  type LocalAttachment,
  type UiTable,
} from "./evidence";

export const SECTIONS = ["Problem", "Change", "Flow", "Proof", "Review", "Merge danger"] as const;
export type Section = (typeof SECTIONS)[number];

export type Door = "one-way" | "two-way";

/** Repo-relative paths: a TLA+ spec, the config it must pass, and the mutation configs it must fail. */
export type FlowModel = { spec: string; passes: string; fails: string[] };
export type Flow = { kind: "none"; reason: string } | { kind: "models"; models: FlowModel[] };

/** The committed list of every model CI runs, in the same Model, Passes, and Fails lines a Flow section uses. */
export const FLOW_LIST = ".github/flow-models.txt";
/**
 * The pr-kit.yml step that runs check.ts. Only kit v118 and later (and the central caller) name it,
 * and only their checker runs the committed list, so the gate trusts a green run only from a job that has it.
 */
export const FLOW_STEP = "Check the PR body and run the listed Flow models";

export interface PullRequestEvidenceContext {
  readonly files?: readonly ChangedFile[] | undefined;
  readonly comments?: readonly string[] | undefined;
  readonly localAttachments?: readonly LocalAttachment[] | undefined;
  readonly uiTable?: UiTable | undefined;
  readonly head?: string | undefined;
  readonly commits?: readonly string[] | undefined;
  readonly commitFilesOf?: ((sha: string) => CommitFiles) | undefined;
  readonly requireCaption?: boolean | undefined;
}

export interface PullRequest {
  title?: string | undefined;
  body: string;
  draft?: boolean | undefined;
  evidence?: PullRequestEvidenceContext | undefined;
}

export type Rule =
  | "draft"
  | "title"
  | "preamble"
  | "section"
  | "proof"
  | "review"
  | "door"
  | "blast-radius"
  | "flow"
  | "style"
  | "blurb";

export interface Violation {
  rule: Rule;
  message: string;
}

export type Verdict =
  /** `proven`: the Proof section has a `Red before` line and a `Green after` line outside code blocks. */
  | { ok: true; door: Door; blastRadius: string; flow: Flow; proven: boolean; evidence: EvidenceVerdict }
  | { ok: false; violations: Violation[] };

/** What the merge gate reads from a body that passes the contract, when no review bot gates the merge. */
export type BodyFacts = Pick<Extract<Verdict, { ok: true }>, "blastRadius" | "door" | "proven">;

function indentedCode(line: string): boolean {
  let column = 0;
  for (const ch of line) {
    if (ch === " ") column++;
    else if (ch === "\t") column += 4 - (column % 4);
    else break;
    if (column >= 4) return true;
  }
  return false;
}

const TITLE = /^(?:\p{Extended_Pictographic}\uFE0F?\s+)?(feat|fix|docs|test|chore|refactor|perf|ci|build|style|revert)(\([A-Za-z0-9][A-Za-z0-9/._-]*\))?!?: \S.*$/u;
const BLURB = /^Changes made by [^<\s].* via [^<\s].*$/u;
const ASSET = String.raw`https:\/\/github\.com\/user-attachments\/assets\/[\w-]+`;
const ATTACHMENT = new RegExp(String.raw`^(?:${ASSET}|!\[(?:\\[\\[\]]|[^\\[\]])*\]\(${ASSET}\))$`, "u");
const DOOR = /^Door:\s*(one-way|two-way)\b/iu;
const BLAST = /^Blast radius:\s*([^\s.,]+)/iu;
const RED_BEFORE = /^Red before\b/iu;
const GREEN_AFTER = /^Green after\b/iu;
const DISPOSITION = /^(?:Fix|Decline)\b|^Defer #\d+\b/u;
const MAX_WORDS = 25;
const MAX_PROBLEM_SENTENCES = 4;

/** Removes fenced code blocks, so prose rules never fire on code. */
function stripFences(text: string): string {
  const lines = text.split(/\r?\n/u);
  const mask = fencedMask(lines);
  return lines.filter((_, i) => !mask[i]).join("\n");
}

function plain(line: string): string {
  return line.replaceAll(/[*_`]/gu, "").trim();
}

interface Parsed {
  preamble: string;
  sections: Array<{ heading: string; line: string; text: string }>;
}

function parse(body: string): Parsed {
  const out: Parsed = { preamble: "", sections: [] };
  const lines = body.split(/\r?\n/u);
  const mask = fencedMask(lines);
  for (const [i, line] of lines.entries()) {
    const heading = !mask[i] && /^ {0,3}##\s+(.+?)\s*#*\s*$/u.exec(line);
    if (heading) {
      out.sections.push({ heading: heading[1] ?? "", line, text: "" });
      continue;
    }
    const last = out.sections.at(-1);
    if (last) last.text += `${line}\n`;
    else out.preamble += `${line}\n`;
  }
  return out;
}

/** The author's body without every section named `name`, read the way the contract reads sections. */
export function withoutSection(body: string, name: Section): string {
  const { preamble, sections } = parse(authorBodyWithAttachments(body).body);
  return (
    preamble +
    sections
      .filter((s) => s.heading.toLowerCase() !== name.toLowerCase())
      .map((s) => `${s.line}\n${s.text}`)
      .join("")
  );
}

function sentences(text: string): string[] {
  return stripFences(text)
    .split("\n")
    .filter((l) => l.trim() && !/^\s*([|>#-]|\d+\.|!\[|<)/u.test(l))
    .join(" ")
    .replaceAll(/\b(e\.g|i\.e|etc|vs)\./giu, "$1")
    .split(/(?<=[.!?])\s+/u)
    .map((s) => s.trim())
    .filter(Boolean);
}

function words(sentence: string): number {
  return sentence.replaceAll(/`[^`]*`/gu, "x").split(/\s+/u).filter(Boolean).length;
}

function checkReview(text: string): Violation | null {
  if (text.trim() === "No findings.") return null;
  const rows = text.split("\n").filter((l) => l.trim().startsWith("|"));
  const header = rows[0]?.split("|").map((c) => c.trim().toLowerCase());
  const col = header?.indexOf("disposition") ?? -1;
  if (col < 0) {
    return {
      rule: "review",
      message: 'Review needs a table with a "Disposition" column, or "No findings." alone as the whole section after a real self-review.',
    };
  }
  const data = rows.slice(1).filter((r) => !/^\|?[\s:|-]+\|?$/u.test(r.trim()));
  if (data.length === 0) return { rule: "review", message: 'the Review table has no rows. Write "No findings." when the review found nothing.' };
  const bad = data.filter((r) => !DISPOSITION.test(r.split("|")[col]?.trim() ?? ""));
  if (bad.length > 0) {
    return { rule: "review", message: `each Review row starts its disposition with Fix, Decline, or Defer #<issue>. Bad row: ${(bad[0] ?? "").trim()}` };
  }
  return null;
}

const NONE_LINE = /^\*{0,2}None:\*{0,2}(?:\s+(.*))?$/u;
const MODEL_LINE = /^\*{0,2}(Model|Passes|Fails):\*{0,2}(?:\s+(.*))?$/u;
const MIN_NONE_WORDS = 4;
const REPO_PATH = /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[\w.@+-]+(?:\/[\w.@+-]+)*$/u;
const ENTRY_FORM = '"Model: <path>.tla", "Passes: <path>.cfg", then one or more "Fails: <path>.cfg" lines';
const FLOW_FORM = `Write either "None: <why no step of this change can run out of order>" alone, or the ${FLOW_LIST} entries this PR adds, changes, or removes, each as ${ENTRY_FORM}.`;

function parseModels(lines: string[]): FlowModel[] | string {
  const models: FlowModel[] = [];
  for (const line of lines) {
    const m = MODEL_LINE.exec(line);
    if (!m) return `a line is not Model, Passes, or Fails: ${JSON.stringify(line.slice(0, 80))}.`;
    const label = m[1] ?? "";
    const raw = m[2] ?? "";
    const value = raw.trim().replace(/^`(.*)`$/u, "$1").trim();
    const ext = label === "Model" ? ".tla" : ".cfg";
    if (!REPO_PATH.test(value) || !value.endsWith(ext)) return `${label} needs a repo-relative path ending in ${ext}, not ${JSON.stringify(value)}.`;
    const last = models.at(-1);
    if (label === "Model") {
      if (last && last.fails.length === 0) return `Model ${last.spec} has no Fails line before the next Model.`;
      models.push({ spec: value, passes: "", fails: [] });
    } else if (!last) {
      return `${label} comes before any Model line.`;
    } else if (label === "Passes") {
      if (last.passes || last.fails.length > 0) return `Model ${last.spec} needs exactly one Passes line, before its Fails lines.`;
      last.passes = value;
    } else {
      if (!last.passes) return `Model ${last.spec} needs its Passes line before its Fails lines.`;
      last.fails.push(value);
    }
  }
  const open = models.at(-1);
  if (open && (!open.passes || open.fails.length === 0)) return `Model ${open.spec} needs one Passes line and at least one Fails line.`;
  return models;
}

function parseFlow(text: string): Flow | Violation {
  const refuse = (why: string): Violation => ({ rule: "flow", message: `${why} ${FLOW_FORM}` });
  const lines = stripFences(text).split("\n").map((l) => l.trim()).filter(Boolean);
  const none = lines.map((l) => NONE_LINE.exec(l)).find((m) => m !== null);
  if (none) {
    if (lines.length > 1) return refuse("Flow mixes None with other lines.");
    const value = (none[1] ?? "").trim().replace(/^`(.*)`$/u, "$1").trim();
    const count = value.split(/\s+/u).filter(Boolean).length;
    if (count < MIN_NONE_WORDS) return refuse(`the None reason has ${count} word(s). Give at least ${MIN_NONE_WORDS}.`);
    return { kind: "none", reason: value };
  }
  const models = parseModels(lines);
  if (typeof models === "string") return refuse(`Flow: ${models}`);
  if (models.length === 0) return refuse("Flow names no model and no None reason.");
  return { kind: "models", models };
}

export function parseFlowList(text: string): FlowModel[] | string {
  const lines = text.split(/\r?\n/u).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  const models = parseModels(lines);
  return typeof models === "string" ? `${FLOW_LIST}: ${models} Each entry is ${ENTRY_FORM}.` : models;
}

export const modelKey = ({ spec, passes, fails }: FlowModel): string => JSON.stringify([spec, passes, [...fails].toSorted()]);

export const FLOW_LIST_BYTES = 1024 ** 2;
export const flowListTooLarge = (): Violation => ({
  rule: "flow",
  message: `${FLOW_LIST} at the PR head is over the ${FLOW_LIST_BYTES / 1024} KB limit for one file. Nothing ran.`,
});

const entryText = (m: FlowModel) => `Model ${m.spec} with Passes ${m.passes} and Fails ${m.fails.join(", ")}`;

export function flowListViolations(flow: Flow, base: string | undefined, head: string | undefined): { listed: FlowModel[]; violations: Violation[] } {
  const v: Violation[] = [];
  const read = (text: string | undefined): FlowModel[] | Violation => {
    if (text === undefined) return [];
    if (new TextEncoder().encode(text).length > FLOW_LIST_BYTES) return flowListTooLarge();
    const parsed = parseFlowList(text);
    return typeof parsed === "string" ? { rule: "flow", message: parsed } : [...new Map(parsed.map((m) => [modelKey(m), m])).values()];
  };
  const atHead = read(head);
  if (!Array.isArray(atHead)) return { listed: [], violations: [atHead] };
  const atBase = read(base);
  const before = Array.isArray(atBase) ? atBase : [];
  const headKeys = new Set(atHead.map(modelKey));
  const baseKeys = new Set(before.map(modelKey));
  const added = atHead.filter((m) => !baseKeys.has(modelKey(m)));
  const named = new Set(flow.kind === "models" ? flow.models.map(modelKey) : []);
  const unpaired = added.map((m) => m.spec);
  const removed = before.filter((m) => {
    if (headKeys.has(modelKey(m))) return false;
    if (named.has(modelKey(m))) return true;
    const at = unpaired.indexOf(m.spec);
    if (at < 0) return true;
    unpaired.splice(at, 1);
    return false;
  });
  if (flow.kind === "models") {
    for (const m of flow.models.filter((item) => !headKeys.has(modelKey(item)) && !baseKeys.has(modelKey(item)))) {
      v.push({ rule: "flow", message: `Flow names ${entryText(m)}, but ${FLOW_LIST} has no such entry at the PR head or at its merge base. Copy the entry from the list as it stands.` });
    }
  } else if (added.length + removed.length > 0) {
    v.push({ rule: "flow", message: `the PR adds, changes, or removes ${FLOW_LIST} entries, so Flow names each of them instead of None.` });
  }
  for (const m of added.filter((item) => !named.has(modelKey(item)))) {
    v.push({ rule: "flow", message: `the PR adds or changes the ${FLOW_LIST} entry ${entryText(m)}, but Flow does not name it. Copy it from the list at the head.` });
  }
  for (const m of removed.filter((item) => !named.has(modelKey(item)))) {
    v.push({ rule: "flow", message: `the PR removes the ${FLOW_LIST} entry ${entryText(m)}, but Flow does not name it. Copy it from the list at the merge base.` });
  }
  return { listed: atHead, violations: v };
}

export function titleViolation(title: string): Violation | null {
  if (TITLE.test(title.trim())) return null;
  return { rule: "title", message: `title ${JSON.stringify(title)} is not conventional-commit shaped, for example "fix(web): threads no longer spike CPU".` };
}

const PR_LENS_OPEN = "<!-- pr-lens:description -->";
const PR_LENS_CLOSE = "<!-- /pr-lens:description -->";

function stripPrLens(body: string): string {
  const lines = body.split(/\r?\n/u);
  const mask = fencedMask(lines);
  let opening = -1;
  for (const [i, line] of lines.entries()) {
    if (mask[i]) continue;
    const text = line.trim();
    if (opening < 0 && !text.startsWith(PR_LENS_OPEN)) continue;
    const close = text.indexOf(PR_LENS_CLOSE, opening < 0 ? PR_LENS_OPEN.length : 0);
    if (opening < 0) opening = i;
    if (close < 0) continue;
    lines.fill("", opening, i);
    lines[i] = text.slice(close + PR_LENS_CLOSE.length);
    opening = -1;
  }
  return lines.join("\n");
}

const CODERABBIT_SUMMARY =
  /\n*<!-- This is an auto-generated comment: release notes by coderabbit\.ai -->[\s\S]*?<!-- end of auto-generated comment: release notes by coderabbit\.ai -->\n*/gu;

const CURSOR_AGENT_BEGIN = "<!-- CURSOR_AGENT_PR_BODY_BEGIN -->";
const CURSOR_AGENT_END = "<!-- CURSOR_AGENT_PR_BODY_END -->";

function stripCursorAgent(body: string): string {
  const lines = body.split(/\r?\n/u);
  const mask = fencedMask(lines);
  const begin = lines.findIndex((line, i) => !mask[i] && line.trim() === CURSOR_AGENT_BEGIN);
  const end = lines.findIndex((line, i) => !mask[i] && line.trim() === CURSOR_AGENT_END);
  if (begin < 0 || end < begin) return body;
  return lines.slice(begin + 1, end).join("\n");
}

const PULLFROG_DIVIDER = "<!-- PULLFROG_DIVIDER_DO_NOT_REMOVE_PLZ -->";
const PULLFROG_FOOTER = /^<sup>.*<\/sup>$/u;

function stripPullfrog(body: string): string {
  const lines = body.split(/\r?\n/u);
  const filled = lines.flatMap((line, i) => (line.trim() ? [i] : []));
  const [divider, footer] = filled.slice(-2);
  if (
    divider === undefined ||
    footer === undefined ||
    fencedMask(lines)[divider] ||
    (lines[divider] ?? "").trim() !== PULLFROG_DIVIDER ||
    !PULLFROG_FOOTER.test((lines[footer] ?? "").trim())
  ) {
    return body;
  }
  return lines.slice(0, divider).join("\n");
}

const MARK = "\u0000gh-attachment:";
// oxlint-disable-next-line eslint/no-control-regex
const MARKED = /\u0000gh-attachment:(\d+)/gu;

function stripAttachments(body: string, captured: number[]): string {
  const lines = body.split(/\r?\n/u);
  const mask = fencedMask(lines);
  let end = lines.length;
  for (;;) {
    let at = end - 1;
    while (at >= 0 && !(lines[at] ?? "").trim()) at--;
    const line = lines[at] ?? "";
    if (at < 0 || mask[at] || !line.startsWith(MARK)) break;
    const idx = Number(line.slice(MARK.length));
    if (Number.isInteger(idx)) captured.push(idx);
    end = at;
  }
  return lines.slice(0, end).join("\n");
}

/**
 * Splits a PR body into the author's body (with bot footers and trailing `gh --attach` lines removed)
 * and the exact trailing `gh --attach` media lines that were stripped, so visual evidence checks
 * count appended media while the blurb check still sees the author's last line.
 */
export function authorBodyWithAttachments(body: string): { body: string; appendedAttachments: string[] } {
  const lines = body.split(/\r?\n/u);
  const mask = fencedMask(lines);
  const marked = lines
    .map((line, i) => (i > 0 && !mask[i] && !(lines[i - 1] ?? "").trim() && ATTACHMENT.test(line.trimEnd()) ? `${MARK}${i}` : line))
    .join("\n");
  const capturedIndices: number[] = [];
  const step1 = stripCursorAgent(stripPrLens(marked.replace(CODERABBIT_SUMMARY, "\n")));
  const step2 = stripAttachments(step1, capturedIndices);
  const step3 = stripPullfrog(step2);
  const stripped = stripAttachments(step3, capturedIndices);
  const restored = stripped.replace(MARKED, (_, i: string) => lines[Number(i)] ?? "");
  const appendedAttachments = [...new Set(capturedIndices)]
    .toSorted((a, b) => a - b)
    .map((i) => (lines[i] ?? "").trimEnd())
    .filter(Boolean);
  return { body: restored, appendedAttachments };
}

/** Checks one pull request against the contract. Every violation carries the fix in its message. */
export function checkPullRequest(input: PullRequest): Verdict {
  const { body: cleanBody, appendedAttachments } = authorBodyWithAttachments(input.body);
  const pr = { ...input, body: cleanBody };
  const v: Violation[] = [];
  if (pr.draft) v.push({ rule: "draft", message: "drafts get no review-bot coverage. Open the PR ready for review." });
  const title = pr.title === undefined ? null : titleViolation(pr.title);
  if (title) v.push(title);

  const { preamble, sections } = parse(pr.body);
  if (preamble.trim() || (sections[0] && sections[0].heading.toLowerCase() !== "problem")) {
    v.push({ rule: "preamble", message: 'the body starts with "## Problem". Delete the text and headings above it.' });
  }

  const found = new Map<Section, string>();
  let cursor = -1;
  const repeated = new Set<Section>();
  for (const name of SECTIONS) {
    const count = sections.filter((s) => s.heading.toLowerCase() === name.toLowerCase()).length;
    if (count > 1) {
      repeated.add(name);
      v.push({ rule: "section", message: `"## ${name}" appears ${count} times. Put all of its content under one "## ${name}" heading.` });
    }
    const at = sections.findIndex((s, i) => i > cursor && s.heading.toLowerCase() === name.toLowerCase());
    if (at < 0) {
      const exists = sections.some((s) => s.heading.toLowerCase() === name.toLowerCase());
      v.push({ rule: "section", message: exists ? `"## ${name}" is out of order. The order is ${SECTIONS.join(", ")}.` : `"## ${name}" is missing.` });
      continue;
    }
    cursor = at;
    const text = sections[at]?.text ?? "";
    if (!text.trim()) v.push({ rule: "section", message: `"## ${name}" is empty.` });
    found.set(name, text);
  }

  const proof = found.get("Proof") ?? "";
  const evidence = evaluateEvidence({
    title: pr.title,
    proofText: proof,
    bodyText: pr.body,
    appendedAttachments,
    ...(pr.evidence ?? {}),
  });
  if (proof.trim()) {
    for (const ev of evidence.violations) {
      v.push({ rule: "proof", message: ev.message });
    }
  }

  let flow: Flow | undefined;
  const flowText = found.get("Flow");
  if (!repeated.has("Flow") && flowText?.trim()) {
    const f = parseFlow(flowText);
    if ("rule" in f) v.push(f);
    else flow = f;
  }

  const review = found.get("Review");
  if (review?.trim()) {
    const r = checkReview(review);
    if (r) v.push(r);
  }

  let door: Door | undefined;
  let blastRadius: string | undefined;
  const danger = found.get("Merge danger");
  if (danger !== undefined) {
    for (const line of stripFences(danger).split("\n").map(plain)) {
      const d = DOOR.exec(line)?.[1]?.toLowerCase();
      if (d === "one-way") door = d;
      else if (d === "two-way") door ??= d;
      blastRadius ??= BLAST.exec(line)?.[1];
    }
    if (!door) v.push({ rule: "door", message: 'Merge danger needs a line "Door: one-way" or "Door: two-way".' });
    if (!blastRadius) v.push({ rule: "blast-radius", message: 'Merge danger needs a line "Blast radius: <one word>." followed by what outside the diff could break.' });
  }

  if (stripFences(pr.body).includes("—")) v.push({ rule: "style", message: "the body has an em dash. Use a period or a comma." });
  for (const name of ["Problem", "Merge danger"] as const) {
    const text = found.get(name);
    if (!text) continue;
    const s = sentences(text);
    const long = s.find((x) => words(x) > MAX_WORDS);
    if (long) v.push({ rule: "style", message: `a ${name} sentence has ${words(long)} words. The limit is ${MAX_WORDS}: "${long.slice(0, 80)}..."` });
    if (name === "Problem" && s.length > MAX_PROBLEM_SENTENCES) {
      v.push({ rule: "style", message: `Problem has ${s.length} sentences. State it in at most ${MAX_PROBLEM_SENTENCES}.` });
    }
  }

  const last = pr.body.split(/\r?\n/u).map((l) => l.trim()).filter(Boolean).at(-1) ?? "";
  if (last.startsWith("🤖 Generated with")) {
    v.push({ rule: "blurb", message: 'the last line is the "🤖 Generated with" line. End the body with "Changes made by <model> via <harness>" after it, so the blurb is last.' });
  } else if (!BLURB.test(last)) {
    v.push({ rule: "blurb", message: 'the last line is exactly "Changes made by <model> via <harness>", for example "Changes made by Claude Opus 5.5 via Claude Code".' });
  }

  if (v.length > 0 || !door || !blastRadius || !flow) return { ok: false, violations: v };
  const proofLines = stripFences(proof).split("\n").filter((l) => !indentedCode(l)).map(plain);
  const proven = proofLines.some((l) => RED_BEFORE.test(l)) && proofLines.some((l) => GREEN_AFTER.test(l));
  return { ok: true, door, blastRadius, flow, proven, evidence };
}

/** One message block for a refused PR, used by the hook and the CLI alike. */
export function formatViolations(violations: readonly Violation[]): string {
  return violations.map((x) => `- [${x.rule}] ${x.message}`).join("\n");
}
