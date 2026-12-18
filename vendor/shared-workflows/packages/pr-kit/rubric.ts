#!/usr/bin/env bun
/**
 * The merge-danger rubric: four questions and the code that combines their answers into a blast
 * radius. The scorer (score.ts) asks Jev these questions, and the author answers the same ones in
 * open-pr step 5. One rubric means a disagreement between the two is about the diff, not about
 * what the question meant.
 */

import { parseArgs } from "node:util";

export const RADII = ["none", "low", "medium", "high"] as const;
export type Radius = (typeof RADII)[number];

export const DOORS = ["two_way", "one_way", "unclear"] as const;
export const REACHES = ["none", "local", "repo", "external"] as const;
export const LIKELIHOODS = ["low", "elevated", "high"] as const;
export const CONTROLS = ["weakens", "neutral", "no"] as const;

export interface Axes {
  door: (typeof DOORS)[number];
  reach: (typeof REACHES)[number];
  likelihood: (typeof LIKELIHOODS)[number];
  control: (typeof CONTROLS)[number];
}

const EVIDENCE =
  "Judge by what the changed lines in `diff` do, not by which files or paths they are in. Pick an answer above the lowest only when a changed line shows it. When no changed line shows it, pick the lower answer.";

export const QUESTIONS = {
  door: {
    type: "choice",
    instructions: `After a plain revert of the pull request in \`diff\` (described by \`title\` and \`body\`), does anything it did stay changed? ${EVIDENCE}`,
    criteria: {
      two_way: "No. Every effect of the changed lines ends when they are reverted: code, tests, docs, config, or CI that a revert puts back, or removing entries that nothing reads",
      one_way: "Yes. A changed line does something a revert cannot undo: it deletes or rewrites stored data, migrates a schema, publishes a package or release, sends a message, deploys to users when merged, spends money, puts a secret where others can read it, or changes an interface that another repo or person already uses",
      unclear: "A changed line starts a deploy, publish, migration, or job, and `diff` does not show whether that happens when the pull request merges",
    },
  },
  reach: {
    type: "score",
    instructions: `If the changed lines in \`diff\` are wrong, what is the widest thing that reads or runs them? Count only what a changed line shows reads or runs it: a call, an import, a config key, a job step, or an instruction that an agent follows. ${EVIDENCE}`,
    criteria: [
      "Nothing reads or runs the changed lines: comments, prose for human readers, or tests that only add cases",
      "Only the changed code and its direct callers in this repo, in code that does not ship to users: tests, scripts, examples, or internal tooling",
      "Code, config, CI steps, scheduled jobs, or agent instructions (AGENTS.md, CLAUDE.md, skills, prompts) that other parts of this repo read or run",
      "Something outside this repo reads or runs the changed lines: other repos, deployed services, other machines, credentials, stored data, or users, including runtime code that the project ships in a release, package, app, or service",
    ],
  },
  likelihood: {
    type: "score",
    instructions: `How likely is it that the changed lines in \`diff\` do not do what \`title\` and \`body\` say? Size alone is not evidence, and lockfiles and generated files do not count. ${EVIDENCE}`,
    criteria: [
      "The changed lines keep behavior the same (a rename, move, format, dead code removal, docs, a test that only adds cases, or a patch version bump), or add small new logic in one place with a test in `diff` that covers it",
      "The changed lines add or change logic across several files or areas, change what the code does at run time (not only its shape) with no test in `diff` that checks the new behavior, fix tricky logic, bump a minor or major dependency version, or include parts that cannot be read (generated, binary, or cut off)",
      "A changed line shows a concrete defect: a wrong condition, a removed check, a type escape, a weakened or deleted test, or code that does not do what `title` or `body` says",
    ],
  },
  control: {
    type: "choice",
    instructions: `Do the changed lines in \`diff\` change how a control works? Controls are auth, permissions, secrets handling, a merge or review gate, CI trust settings (\`pull_request_target\`, tokens, \`permissions:\` blocks), a deploy or release pipeline, branch protection, and safety hooks. ${EVIDENCE}`,
    criteria: {
      weakens: "Yes, and a changed line lets through something that was blocked before, widens a permission, adds an entry to an allowlist, approved list, or exemption list, skips or bypasses a check, or exposes a secret",
      neutral: "Yes, and the control keeps the same behavior or gets stricter: a refactor, a move, or an added check",
      no: "No changed line alters how any control works",
    },
  },
} as const;

export const MATRIX: Record<Axes["reach"], Record<Axes["likelihood"], Radius>> = {
  none: { low: "none", elevated: "none", high: "low" },
  local: { low: "low", elevated: "low", high: "medium" },
  repo: { low: "low", elevated: "medium", high: "high" },
  external: { low: "medium", elevated: "high", high: "high" },
};

export function combine(axes: Axes): Radius {
  if (axes.door === "one_way" || axes.control === "weakens") return "high";
  let level = RADII.indexOf(MATRIX[axes.reach][axes.likelihood]);
  if (axes.control === "neutral") level = Math.max(level, Math.min(level + 1, RADII.indexOf("medium")));
  if (axes.door === "unclear") level = Math.min(level + 1, RADII.length - 1);
  return RADII[level] ?? "high";
}

export const authorLine = (axes: Axes): string =>
  `Blast radius: ${combine(axes)}. door ${axes.door.replace("_", "-")}, reach ${axes.reach}, likelihood ${axes.likelihood}, control ${axes.control}.`;

const OPTIONS = { door: DOORS, reach: REACHES, likelihood: LIKELIHOODS, control: CONTROLS } as const;
const AUTHOR_OPTIONS = { ...OPTIONS, door: ["two_way", "one_way"] } as const;

export function parseAnswers(values: Partial<Record<keyof Axes, string>>): Axes | string {
  for (const axis of Object.keys(AUTHOR_OPTIONS) as (keyof Axes)[]) {
    const options: readonly string[] = AUTHOR_OPTIONS[axis];
    if (!options.includes(values[axis] ?? "")) return `--${axis} must be one of ${options.join(", ")}`;
  }
  return values as Axes;
}

export function questionsText(): string {
  return (Object.keys(QUESTIONS) as (keyof Axes)[])
    .map((axis) => {
      const q = QUESTIONS[axis];
      const keys: readonly string[] = OPTIONS[axis];
      const criteria: readonly string[] = Array.isArray(q.criteria) ? q.criteria : keys.map((k) => (q.criteria as Record<string, string>)[k] ?? "");
      const authorKeys: readonly string[] = AUTHOR_OPTIONS[axis];
      const note = (k: string) => (authorKeys.includes(k) ? "" : " (the scorer's answer only. The author never passes it.)");
      return [`--${axis}: ${q.instructions}`, ...keys.map((k, i) => `  ${k}: ${criteria[i] ?? ""}${note(k)}`)].join("\n");
    })
    .join("\n\n");
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { door: { type: "string" }, reach: { type: "string" }, likelihood: { type: "string" }, control: { type: "string" } } });
  if (Object.keys(values).length === 0) {
    console.log(questionsText());
  } else {
    const axes = parseAnswers(values);
    if (typeof axes === "string") {
      console.error(axes);
      process.exit(1);
    }
    console.log(authorLine(axes));
  }
}
