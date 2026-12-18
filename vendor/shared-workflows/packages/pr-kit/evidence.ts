/**
 * Unified visual and execution evidence rules for the PR kit.
 * Pure functions only, zero external runtime dependencies, shared across hosted CI and local hooks.
 *
 * Rules:
 * - Visible changes (any UI file outside tests/excludes/version-only tauri.conf.json) require real media
 *   (screenshot or screen recording). A generic link, non-media artifact, text table, or fenced code block does not pass.
 * - Visible fixes (conventional commit `fix` touching UI) require before/after visual evidence
 *   (a fresh after image paired with a labeled before image or second fresh image, a fresh side-by-side
 *   before/after composite image, or a fresh screen recording).
 * - Interactive UI behavior changes (diff touching handlers/state/forms/controls) require a fresh screen recording.
 * - Nonvisual changes allow real execution evidence (non-empty fenced output, data table, or media),
 *   never bare generic links or plain prose.
 * - Freshness is evaluated per media item on the media actually satisfying each requirement:
 *   an unrelated current caption never launders a stale or uncaptioned video or after screenshot.
 */

export interface UiTable {
  readonly include: readonly string[];
  readonly exclude: readonly string[];
}

export interface PrKitConfig {
  readonly uiInclude?: readonly string[] | undefined;
  readonly uiExclude?: readonly string[] | undefined;
  readonly requireCaption?: boolean | undefined;
  /** Globs the gate of record protects in this repo on top of its default list. */
  readonly gateProtected?: readonly string[] | undefined;
  /**
   * Set when `gateProtected` is malformed. The body contract only warns: the gate then protects every path, and a
   * failure here would also block the pull request that fixes the file, since this check reads the default branch.
   */
  readonly gateProtectedWarning?: string | undefined;
}

export interface EvidenceSettings {
  readonly uiTable: UiTable;
  readonly requireCaption: boolean;
}

export interface ChangedFile {
  readonly path: string;
  readonly patch?: string | undefined;
}

export interface CommitFiles {
  readonly files: readonly ChangedFile[];
  readonly parents: number;
  readonly truncated?: boolean | undefined;
}

export interface LocalAttachment {
  readonly path: string;
  readonly alt?: string | undefined;
  readonly exists?: boolean | undefined;
  readonly sizeBytes?: number | undefined;
}

export type MediaKind = "image" | "video";

export interface MediaItem {
  readonly kind: MediaKind;
  readonly source: "body" | "appended" | "comment" | "local-attach";
  readonly ref: string;
  readonly alt?: string | undefined;
  readonly sha?: string | undefined;
  readonly contextLine?: string | undefined;
  readonly lineText?: string | undefined;
}

export type ChangeClass = "nonvisual" | "visual" | "visual-fix" | "visual-interaction";

export type EvidenceReason =
  | "execution_evidence_required"
  | "no_media"
  | "recording_required"
  | "before_after_required"
  | "broken_artifacts_embed"
  | "missing_local_attachment"
  | "uncaptioned"
  | "stale_ui_after_caption"
  | "sha_not_in_pr"
  | "commits_truncated"
  | "commit_files_truncated";

export interface EvidenceViolation {
  readonly reason: EvidenceReason;
  readonly message: string;
}

export interface EvidenceInput {
  readonly title?: string | undefined;
  readonly proofText: string;
  readonly bodyText: string;
  readonly appendedAttachments?: readonly string[] | undefined;
  readonly comments?: readonly string[] | undefined;
  readonly localAttachments?: readonly LocalAttachment[] | undefined;
  readonly files?: readonly ChangedFile[] | undefined;
  readonly uiTable?: UiTable | undefined;
  readonly head?: string | undefined;
  readonly commits?: readonly string[] | undefined;
  readonly commitFilesOf?: ((sha: string) => CommitFiles) | undefined;
  readonly requireCaption?: boolean | undefined;
}

export interface EvidenceVerdict {
  readonly ok: boolean;
  readonly classification: ChangeClass;
  readonly uiFiles: readonly string[];
  readonly media: readonly MediaItem[];
  readonly violations: readonly EvidenceViolation[];
}

/** Tests and fixture files change no rendered pixels in any repo. */
export const TEST_GLOBS: readonly string[] = [
  "**/__tests__/**",
  "**/*.test.*",
  "**/*.spec.*",
  "**/fixtures/**",
  "**/test-fixtures/**",
];

/** Universal UI file globs used when a repository does not supply a repo-specific UI table. */
export const DEFAULT_UI_TABLE: UiTable = {
  include: [
    "**/*.tsx",
    "**/*.jsx",
    "**/*.vue",
    "**/*.svelte",
    "**/*.astro",
    "**/*.css",
    "**/*.scss",
    "**/*.sass",
    "**/*.less",
    "**/*.html",
    "**/*.storyboard",
    "**/*.xib",
    "**/tauri.conf.json",
  ],
  exclude: [],
};

const TAURI_CONF = /(?:^|\/)tauri\.conf\.json$/u;
const VERSION_LINE = /^\s*"version"\s*:\s*"[^"]*"\s*,?\s*$/u;
const SWIFT_FILE = /\.swift$/u;
const SWIFT_UI_PATCH = /\b(?:SwiftUI|UIKit|AppKit|NSView|UIView|ViewController|some\s+View|@State|@Binding|@Observable|NavigationStack|VStack|HStack|ZStack)\b/u;
const STATIC_STYLE_ONLY = /\.(?:css|scss|sass|less|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|storyboard|xib)$|(?:^|\/)tauri\.conf\.json$/iu;

const INTERACTION_PATTERN =
  /\b(?:onClick|onChange|onSubmit|onInput|onKeyDown|onKeyUp|onKeyPress|onPointerDown|onPointerUp|onMouseDown|onMouseUp|onFocus|onBlur|onDrag|onDrop|onSelect|onOpenChange|onCheckedChange|onValueChange|onPress|addEventListener|handleClick|handleSubmit|handleChange|handleToggle|useState|useReducer|useForm|useNavigate|useRouter|router\.push|setOpen|setIsOpen|setActive|setSelected|onTapGesture|onLongPressGesture|onHover|Button\s*\(|Toggle\s*\(|Picker\s*\(|TextField\s*\()|\.(?:sheet|popover|alert|confirmationDialog)\s*\(|(?:@|on:)(?:click|submit|input|change|keydown)\b/u;

const FIX_TITLE = /^(?:\p{Extended_Pictographic}\uFE0F?\s+)?fix(?:\([A-Za-z0-9][A-Za-z0-9/._-]*\))?!?:\s/u;
const BEFORE_AFTER_HINT = /\bbefore\b[\s\S]{0,40}\bafter\b|\bafter\b[\s\S]{0,40}\bbefore\b/iu;
const BEFORE_WORD = /\bbefore\b/iu;
const AFTER_WORD = /\bafter\b/iu;

const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|avif|svg)$/iu;
const VIDEO_EXT = /\.(?:mp4|mov|webm|m4v)$/iu;

const GH_ASSET_HOST = "https://github.com/user-attachments/assets/";
const GH_FILES_HOST = "https://github.com/user-attachments/files/";
const GH_USER_IMAGES = "https://user-images.githubusercontent.com/";
const ARTIFACTS_HOST = "https://artifacts.aojdevstudio.me/";
const GH_ASSET_PATH_RE = /^\/user-attachments\/assets\/[\w-]+$/u;

const MEDIA_URL_RE =
  /https:\/\/(?:github\.com\/user-attachments\/(?:assets|files)\/|user-images\.githubusercontent\.com\/|artifacts\.aojdevstudio\.me\/)[^\s<>"'()[\]]+/gu;
const IMG_TAG_RE = /<img\b[^>]*\bsrc=["'](https:\/\/(?:github\.com\/user-attachments\/(?:assets|files)\/|user-images\.githubusercontent\.com\/)[^"']+)["'][^>]*>/giu;
const VIDEO_TAG_RE = /<video\b[^>]*\bsrc=["'](https:\/\/(?:github\.com\/user-attachments\/(?:assets|files)\/|user-images\.githubusercontent\.com\/)[^"']+)["'][^>]*>/giu;
const BROKEN_ARTIFACTS_EMBED_RE = /!\[[^\]]*\]\(https:\/\/artifacts\.aojdevstudio\.me\/[^)\s]+\)/gu;
const BROKEN_ARTIFACTS_IMG_TAG_RE = /<img\b[^>]*\bsrc=["']https:\/\/artifacts\.aojdevstudio\.me\/[^"']+["'][^>]*>/giu;
const CAPTION_RE = /pr-evidence head (?<sha>[0-9a-f]{40})(?![0-9A-Za-z])/u;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
const TABLE_SEP_RE = /^\|?[\s:|-]+\|?$/u;

/** Parses comma- or newline-separated globs from workflow inputs. */
export function parseGlobs(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  return raw
    .split(/[\r\n,]+/u)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/**
 * The one rule for a valid `gateProtected`: absent, or a list of non-empty glob strings; anything else throws. The gate
 * (`ownGlobs` in gate.ts) and `parsePrKitConfig` both use it, so the body contract warns on exactly the values the gate
 * counts as malformed (the gate then protects every path).
 */
export function gateProtectedGlobs(value: unknown, source: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((glob): glob is string => typeof glob === "string" && glob.trim().length > 0)) {
    throw new Error(`${source} field "gateProtected" must be an array of non-empty glob strings.`);
  }
  return value.map((glob) => glob.trim());
}

function gateProtectedOf(value: unknown, source: string): Pick<PrKitConfig, "gateProtected" | "gateProtectedWarning"> {
  try {
    return { gateProtected: gateProtectedGlobs(value, source) };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { gateProtectedWarning: `${reason} The gate of record treats every changed path as protected until it is fixed.` };
  }
}

/**
 * Strictly parses `.github/pr-kit.json`; throws on malformed JSON or wrong field types so broken config never erases UI
 * policy. A malformed `gateProtected` is the one exception: it sets `gateProtectedWarning` instead.
 */
export function parsePrKitConfig(raw: string, source = ".github/pr-kit.json"): PrKitConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${source} is not valid JSON (${err instanceof Error ? err.message : String(err)}). Fix it instead of falling back to defaults.`, { cause: err });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${source} must be a JSON object, not ${Array.isArray(parsed) ? "an array" : String(parsed)}.`);
  }
  const obj = parsed as Record<string, unknown>;
  const parseStringArray = (key: "uiInclude" | "uiExclude"): readonly string[] | undefined => {
    if (!Object.hasOwn(obj, key) || obj[key] === undefined) return undefined;
    const val = obj[key];
    if (!Array.isArray(val) || !val.every((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)) {
      throw new Error(`${source} field "${key}" must be an array of non-empty glob strings.`);
    }
    return val.map((entry) => entry.trim());
  };
  let requireCaption: boolean | undefined;
  if (Object.hasOwn(obj, "requireCaption") && obj.requireCaption !== undefined) {
    if (typeof obj.requireCaption !== "boolean") {
      throw new Error(`${source} field "requireCaption" must be a boolean.`);
    }
    requireCaption = obj.requireCaption;
  }
  return {
    uiInclude: parseStringArray("uiInclude"),
    uiExclude: parseStringArray("uiExclude"),
    requireCaption,
    ...gateProtectedOf(obj.gateProtected, source),
  };
}

/** Parses an optional string boolean flag (empty/undefined means unset, never false). */
export function parseRequireCaptionEnv(raw: string | undefined, name = "PR_KIT_REQUIRE_CAPTION"): boolean | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  throw new Error(`${name} must be "true", "false", or empty, got ${JSON.stringify(raw)}.`);
}

/** Builds a repo UI table from optional include/exclude overrides. */
export function resolveUiTable(include?: readonly string[], exclude?: readonly string[]): UiTable {
  const inc = include !== undefined && include.length > 0 ? include : DEFAULT_UI_TABLE.include;
  const exc = exclude !== undefined ? exclude : DEFAULT_UI_TABLE.exclude;
  return { include: inc, exclude: exc };
}

/** Resolves effective UI table and caption policy consistently across local, merge, and hosted checks. */
export function resolveEvidenceSettings(opts: {
  readonly config?: PrKitConfig | undefined;
  readonly uiInclude?: readonly string[] | undefined;
  readonly uiExclude?: readonly string[] | undefined;
  readonly requireCaption?: boolean | undefined;
  readonly defaultRequireCaption?: boolean | undefined;
}): EvidenceSettings {
  const include = opts.uiInclude !== undefined && opts.uiInclude.length > 0 ? opts.uiInclude : opts.config?.uiInclude;
  const exclude = opts.uiExclude !== undefined && opts.uiExclude.length > 0 ? opts.uiExclude : opts.config?.uiExclude;
  return {
    uiTable: resolveUiTable(include, exclude),
    requireCaption: opts.requireCaption ?? opts.config?.requireCaption ?? opts.defaultRequireCaption ?? true,
  };
}

function globRegex(glob: string): RegExp {
  const parts = glob.split(/(?<part>\*\*\/|\/\*\*$|\*\*|\*|\?)/u).map((part) => {
    if (part === "**/") return "(?:.*/)?";
    if (part === "/**") return "(?:/.*)?";
    if (part === "**") return ".*";
    if (part === "*") return "[^/]*";
    if (part === "?") return "[^/]";
    return part.replaceAll(/[.+^${}()|[\]\\]/gu, String.raw`\$&`);
  });
  return new RegExp(`^${parts.join("")}$`, "u");
}

function matchesAny(globs: readonly string[], path: string): boolean {
  return globs.some((glob) => globRegex(glob).test(path));
}

/** True when a tauri.conf.json patch changes only `"version"` lines (release bumps change no pixels). */
export function isVersionOnlyTauriPatch(patch: string): boolean {
  const changed = patch.split("\n").filter((line) => line.startsWith("+") || line.startsWith("-"));
  return changed.length > 0 && changed.every((line) => VERSION_LINE.test(line.slice(1)));
}

/** Returns the matched UI glob if `file` is a UI path under `table`, or undefined when nonvisual. */
export function fileUiGlobOf(file: ChangedFile, table: UiTable = DEFAULT_UI_TABLE): string | undefined {
  if (matchesAny(TEST_GLOBS, file.path) || matchesAny(table.exclude, file.path)) return undefined;
  const explicit = table.include.find((glob) => globRegex(glob).test(file.path));
  if (explicit !== undefined) {
    if (TAURI_CONF.test(file.path) && file.patch !== undefined && isVersionOnlyTauriPatch(file.patch)) return undefined;
    return explicit;
  }
  if (SWIFT_FILE.test(file.path) && file.patch !== undefined && SWIFT_UI_PATCH.test(file.patch)) {
    return "**/*.swift(UI)";
  }
  return undefined;
}

/** True when any UI file's diff adds or changes interactive behavior (handlers, state, navigation, controls). */
export function hasInteractionChange(uiFiles: readonly ChangedFile[]): boolean {
  for (const file of uiFiles) {
    if (STATIC_STYLE_ONLY.test(file.path)) continue;
    if (file.patch === undefined) continue;
    const changedLines = file.patch
      .split("\n")
      .filter((line) => (line.startsWith("+") && !line.startsWith("+++")) || (line.startsWith("-") && !line.startsWith("---")))
      .map((line) => line.slice(1));
    if (changedLines.some((line) => INTERACTION_PATTERN.test(line))) return true;
  }
  return false;
}

export function isVisibleFix(title: string | undefined): boolean {
  return title !== undefined && FIX_TITLE.test(title.trim());
}

/** Marks lines inside CommonMark fenced code blocks (backticks or tildes). */
export function fencedMask(lines: readonly string[]): boolean[] {
  let open: string | null = null;
  return lines.map((line) => {
    const match = FENCE_RE.exec(line);
    if (open === null) {
      if (!match) return false;
      const fence = match[1] ?? "";
      const info = match[2] ?? "";
      if (fence.startsWith("`") && info.includes("`")) return false;
      open = fence;
      return true;
    }
    const fence = match?.[1] ?? "";
    const rest = match?.[2] ?? "";
    if (match && fence[0] === open[0] && fence.length >= open.length && !rest.trim()) open = null;
    return true;
  });
}

function urlPathname(url: string): string | undefined {
  try {
    return new URL(url).pathname;
  } catch {
    return undefined;
  }
}

function altTextOf(line: string, url: string): { isImage: boolean; alt: string } | undefined {
  const at = line.indexOf(`](${url}`);
  if (at === -1) return undefined;
  const open = line.lastIndexOf("[", at);
  if (open === -1) return undefined;
  const isImage = open > 0 && line[open - 1] === "!";
  return { isImage, alt: line.slice(open + 1, at) };
}

function stripInlineMediaMarkup(line: string): string {
  return line
    .replaceAll(/!?\[[^\]]*\]\([^)\s]+\)/gu, " ")
    .replaceAll(/<(?:img|video)\b[^>]*>/giu, " ");
}

function nearestContextLineAbove(lines: readonly string[], mask: readonly boolean[], index: number): string | undefined {
  for (let i = index - 1; i >= 0; i--) {
    if (mask[i]) continue;
    const candidate = lines[i];
    if (candidate === undefined) continue;
    const trimmed = candidate.trim();
    if (trimmed === "" || TABLE_SEP_RE.test(trimmed)) continue;
    // Stop at another media line so an adjacent Before image never leaks its label into the next image.
    if (hasAnyMediaOnLine(candidate)) return undefined;
    return candidate;
  }
  return undefined;
}

function hasAnyMediaOnLine(line: string): boolean {
  MEDIA_URL_RE.lastIndex = 0;
  IMG_TAG_RE.lastIndex = 0;
  VIDEO_TAG_RE.lastIndex = 0;
  const found = MEDIA_URL_RE.test(line) || IMG_TAG_RE.test(line) || VIDEO_TAG_RE.test(line);
  MEDIA_URL_RE.lastIndex = 0;
  IMG_TAG_RE.lastIndex = 0;
  VIDEO_TAG_RE.lastIndex = 0;
  return found;
}

function captionShaIn(...texts: readonly (string | undefined)[]): string | undefined {
  for (const text of texts) {
    if (text === undefined) continue;
    const sha = CAPTION_RE.exec(text)?.groups?.sha;
    if (sha !== undefined) return sha;
  }
  return undefined;
}

function isValidTagMediaUrl(url: string, expectedKind: MediaKind): boolean {
  const pathname = urlPathname(url);
  if (pathname === undefined) return false;
  if (url.startsWith(GH_ASSET_HOST)) return GH_ASSET_PATH_RE.test(pathname);
  if (url.startsWith(GH_FILES_HOST) || url.startsWith(GH_USER_IMAGES)) {
    return expectedKind === "video" ? VIDEO_EXT.test(pathname) : IMAGE_EXT.test(pathname);
  }
  return false;
}

function classifyHostedUrl(url: string, line: string, mdLink: { isImage: boolean; alt: string } | undefined): MediaKind | undefined {
  const pathname = urlPathname(url);
  if (pathname === undefined) return undefined;
  if (url.startsWith(GH_ASSET_HOST)) {
    if (!GH_ASSET_PATH_RE.test(pathname)) return undefined;
    // GitHub renders asset UUIDs inline only as `![alt](url)` (image) or a standalone bare URL line (video player).
    // Plain hyperlinks `[demo.mp4](url)` or mid-line prose URLs do not render inline and must not spoof recordings.
    if (mdLink?.isImage) return "image";
    if (mdLink === undefined && line.trim() === url) return "video";
    return undefined;
  }
  if (url.startsWith(GH_USER_IMAGES) || url.startsWith(GH_FILES_HOST) || url.startsWith(ARTIFACTS_HOST)) {
    // Only URLs whose actual pathname carries a known video or image extension count as media.
    // Non-media artifacts (.html, .json, .pdf, .txt, extensionless) and mislabeled link text never count.
    if (VIDEO_EXT.test(pathname)) return "video";
    if (IMAGE_EXT.test(pathname)) return "image";
    return undefined;
  }
  return undefined;
}

function hasBrokenArtifactsEmbed(text: string): boolean {
  const lines = text.split(/\r?\n/u);
  const mask = fencedMask(lines);
  for (let i = 0; i < lines.length; i++) {
    if (mask[i]) continue;
    const line = lines[i] ?? "";
    BROKEN_ARTIFACTS_EMBED_RE.lastIndex = 0;
    BROKEN_ARTIFACTS_IMG_TAG_RE.lastIndex = 0;
    if (BROKEN_ARTIFACTS_EMBED_RE.test(line) || BROKEN_ARTIFACTS_IMG_TAG_RE.test(line)) {
      BROKEN_ARTIFACTS_EMBED_RE.lastIndex = 0;
      BROKEN_ARTIFACTS_IMG_TAG_RE.lastIndex = 0;
      return true;
    }
  }
  return false;
}

interface ExtractedMarkdown {
  readonly items: MediaItem[];
  readonly brokenArtifactsEmbed: boolean;
  readonly lastStandaloneCaptionSha: string | undefined;
}

function extractFromMarkdown(
  text: string,
  source: "body" | "appended" | "comment",
  initialCaptionSha?: string,
): ExtractedMarkdown {
  const lines = text.split(/\r?\n/u);
  const mask = fencedMask(lines);
  const items: MediaItem[] = [];
  let brokenArtifactsEmbed = false;
  let activeCaptionSha = initialCaptionSha;
  let lastStandaloneCaptionSha: string | undefined;

  for (let i = 0; i < lines.length; i++) {
    if (mask[i]) continue;
    const line = lines[i] ?? "";
    BROKEN_ARTIFACTS_EMBED_RE.lastIndex = 0;
    BROKEN_ARTIFACTS_IMG_TAG_RE.lastIndex = 0;
    if (BROKEN_ARTIFACTS_EMBED_RE.test(line) || BROKEN_ARTIFACTS_IMG_TAG_RE.test(line)) {
      brokenArtifactsEmbed = true;
    }
    BROKEN_ARTIFACTS_EMBED_RE.lastIndex = 0;
    BROKEN_ARTIFACTS_IMG_TAG_RE.lastIndex = 0;

    const lineStartCount = items.length;
    const above = nearestContextLineAbove(lines, mask, i);
    const lineOutsideMedia = stripInlineMediaMarkup(line);
    const seenInLine = new Set<string>();

    for (const match of line.matchAll(VIDEO_TAG_RE)) {
      const url = match[1];
      if (url === undefined || !isValidTagMediaUrl(url, "video")) continue;
      seenInLine.add(url);
      items.push({
        kind: "video",
        source,
        ref: url,
        sha: captionShaIn(lineOutsideMedia) ?? activeCaptionSha,
        contextLine: above,
        lineText: line,
      });
    }

    for (const match of line.matchAll(IMG_TAG_RE)) {
      const url = match[1];
      if (url === undefined || seenInLine.has(url) || !isValidTagMediaUrl(url, "image")) continue;
      seenInLine.add(url);
      const altMatch = /\balt=["']([^"']*)["']/iu.exec(match[0]);
      items.push({
        kind: "image",
        source,
        ref: url,
        alt: altMatch?.[1],
        sha: captionShaIn(altMatch?.[1], lineOutsideMedia) ?? activeCaptionSha,
        contextLine: above,
        lineText: line,
      });
    }

    for (const match of line.matchAll(MEDIA_URL_RE)) {
      const url = match[0];
      if (seenInLine.has(url)) continue;
      const mdLink = altTextOf(line, url);
      if (url.startsWith(ARTIFACTS_HOST) && mdLink?.isImage) continue;
      const kind = classifyHostedUrl(url, line, mdLink);
      if (kind === undefined) continue;
      seenInLine.add(url);
      items.push({
        kind,
        source,
        ref: url,
        alt: mdLink?.alt,
        sha: captionShaIn(mdLink?.alt, lineOutsideMedia) ?? activeCaptionSha,
        contextLine: above,
        lineText: line,
      });
    }

    // Standalone caption lines (not inline inside a media item) set the active caption for subsequent media in this block.
    if (items.length === lineStartCount) {
      const lineSha = captionShaIn(line);
      if (lineSha !== undefined) {
        activeCaptionSha = lineSha;
        lastStandaloneCaptionSha = lineSha;
      }
    }
  }
  return { items, brokenArtifactsEmbed, lastStandaloneCaptionSha };
}

function classifyLocalPath(path: string): MediaKind | undefined {
  if (VIDEO_EXT.test(path)) return "video";
  if (IMAGE_EXT.test(path)) return "image";
  return undefined;
}

/** True when `proofText` holds real execution evidence (non-empty fenced block or data table with rows). */
export function hasExecutionEvidence(proofText: string): boolean {
  const lines = proofText.split(/\r?\n/u);
  const mask = fencedMask(lines);
  for (let i = 0; i < lines.length; i++) {
    if (!mask[i]) continue;
    const line = lines[i] ?? "";
    if (!FENCE_RE.test(line) && line.trim() !== "") return true;
  }
  const unfenced = lines.filter((_, i) => !mask[i]);
  const tableRows = unfenced.filter((line) => /^\s*\|.*\|/u.test(line));
  if (tableRows.length >= 3) {
    const sepIndex = tableRows.findIndex((row) => TABLE_SEP_RE.test(row.trim()));
    if (sepIndex >= 1) {
      const dataRows = tableRows.slice(sepIndex + 1).filter((row) => {
        const cells = row
          .trim()
          .replace(/^\||\|$/gu, "")
          .split("|")
          .map((cell) => cell.trim());
        return cells.some((cell) => cell !== "" && !/^[-:]+$/u.test(cell));
      });
      if (dataRows.length > 0) return true;
    }
  }
  return false;
}

type BeforeAfterRole = "before" | "after" | "composite" | "unknown";

function classifyRoleFromText(text: string): BeforeAfterRole {
  if (BEFORE_AFTER_HINT.test(text)) return "composite";
  const hasBefore = BEFORE_WORD.test(text);
  const hasAfter = AFTER_WORD.test(text);
  if (hasBefore && hasAfter) return "composite";
  if (hasAfter) return "after";
  if (hasBefore) return "before";
  return "unknown";
}

function mediaRole(item: MediaItem, multiMediaLines: ReadonlySet<string>): BeforeAfterRole {
  if (item.alt !== undefined && item.alt.trim() !== "") {
    const altRole = classifyRoleFromText(item.alt);
    if (altRole !== "unknown") return altRole;
  }
  if (item.contextLine !== undefined && item.contextLine.trim() !== "") {
    const ctxRole = classifyRoleFromText(item.contextLine);
    if (ctxRole !== "unknown") return ctxRole;
  }
  if (item.lineText !== undefined && !multiMediaLines.has(item.lineText)) {
    const stripped = stripInlineMediaMarkup(item.lineText);
    const lineRole = classifyRoleFromText(stripped);
    if (lineRole !== "unknown") return lineRole;
  }
  return "unknown";
}

interface FreshnessContext {
  readonly head: string;
  readonly commits: readonly string[] | undefined;
  readonly commitFilesOf: ((sha: string) => CommitFiles) | undefined;
  readonly uiFilePaths: ReadonlySet<string>;
  readonly table: UiTable;
  readonly requireCaption: boolean;
}

interface EvaluatedMedia {
  readonly item: MediaItem;
  readonly freshness: EvidenceViolation | undefined;
  readonly commitIndex: number;
}

function itemFreshness(item: MediaItem, ctx: FreshnessContext): { violation: EvidenceViolation | undefined; commitIndex: number } {
  const { head, commits, commitFilesOf, uiFilePaths, table, requireCaption } = ctx;
  if (item.sha === undefined) {
    if (!requireCaption) return { violation: undefined, commitIndex: -1 };
    const label = item.kind === "video" ? "Screen recording" : "Visual media";
    return {
      violation: {
        reason: "uncaptioned",
        message: `${label} has no "pr-evidence head ${head}" caption. Add "pr-evidence head ${head}" in Proof or share with pr-media.`,
      },
      commitIndex: -1,
    };
  }
  if (item.sha === head) return { violation: undefined, commitIndex: commits ? commits.length - 1 : 0 };
  if (commits === undefined) {
    return {
      violation: {
        reason: "stale_ui_after_caption",
        message: `Visual media is captioned for ${item.sha.slice(0, 12)}, not the current head ${head.slice(0, 12)}. Re-capture proof for ${head.slice(0, 12)}.`,
      },
      commitIndex: -1,
    };
  }
  if (commits.length >= 250 || (commits.length > 0 && commits.at(-1) !== head)) {
    return {
      violation: {
        reason: "commits_truncated",
        message: `PR commit history is truncated (250+ commits), so only media captioned "pr-evidence head ${head}" counts.`,
      },
      commitIndex: -1,
    };
  }
  const idx = commits.indexOf(item.sha);
  if (idx < 0) {
    return {
      violation: {
        reason: "sha_not_in_pr",
        message: `Captioned sha (${item.sha.slice(0, 12)}) is not a commit of this PR. Caption media with "pr-evidence head ${head}".`,
      },
      commitIndex: -1,
    };
  }
  if (commitFilesOf === undefined) {
    return {
      violation: {
        reason: "stale_ui_after_caption",
        message: `Captioned commit ${item.sha.slice(0, 12)} is behind head ${head.slice(0, 12)} and later commits could not be verified. Re-capture proof for ${head.slice(0, 12)}.`,
      },
      commitIndex: idx,
    };
  }
  for (const laterSha of commits.slice(idx + 1)) {
    const { files, parents, truncated } = commitFilesOf(laterSha);
    const relevant = parents > 1 ? files.filter((file) => uiFilePaths.has(file.path)) : files;
    if (relevant.some((file) => fileUiGlobOf(file, table) !== undefined)) {
      const label = item.kind === "video" ? "the captioned screen recording" : "the captioned visual proof";
      return {
        violation: {
          reason: "stale_ui_after_caption",
          message: `UI changed in commit ${laterSha.slice(0, 12)} after ${label}. Record fresh proof for head ${head.slice(0, 12)}.`,
        },
        commitIndex: idx,
      };
    }
    if (truncated === true) {
      return {
        violation: {
          reason: "commit_files_truncated",
          message: `Commit ${laterSha.slice(0, 12)} exceeded GitHub's commit file list limit, so UI changes after the captioned proof cannot be ruled out. Record fresh proof for head ${head.slice(0, 12)}.`,
        },
        commitIndex: idx,
      };
    }
  }
  return { violation: undefined, commitIndex: idx };
}

const REASON_PRIORITY: Readonly<Record<EvidenceReason, number>> = {
  stale_ui_after_caption: 5,
  commit_files_truncated: 4,
  commits_truncated: 3,
  sha_not_in_pr: 2,
  uncaptioned: 1,
  no_media: 0,
  recording_required: 0,
  before_after_required: 0,
  broken_artifacts_embed: 0,
  missing_local_attachment: 0,
  execution_evidence_required: 0,
};

function bestFreshnessViolation(candidates: readonly EvaluatedMedia[]): EvidenceViolation | undefined {
  let best: EvaluatedMedia | undefined;
  for (const entry of candidates) {
    if (entry.freshness === undefined) continue;
    if (best === undefined) {
      best = entry;
      continue;
    }
    const curP = REASON_PRIORITY[entry.freshness.reason];
    const bestP = REASON_PRIORITY[best.freshness!.reason];
    if (curP > bestP || (curP === bestP && entry.commitIndex > best.commitIndex)) {
      best = entry;
    }
  }
  return best?.freshness;
}

function hasFreshBeforeAfter(
  evaluated: readonly EvaluatedMedia[],
  multiMediaLines: ReadonlySet<string>,
): boolean {
  const fresh = evaluated.filter((e) => e.freshness === undefined);
  if (fresh.some((e) => e.item.kind === "video")) return true;
  const freshImages = fresh.filter((e) => e.item.kind === "image");
  const freshAfterOrNeutral = freshImages.filter((e) => mediaRole(e.item, multiMediaLines) !== "before");
  if (freshAfterOrNeutral.length >= 2) return true;
  if (freshAfterOrNeutral.length > 0) {
    const anyBeforeImage = evaluated.some(
      (e) => e.item.kind === "image" && mediaRole(e.item, multiMediaLines) === "before",
    );
    if (anyBeforeImage) return true;
    if (freshAfterOrNeutral.some((e) => mediaRole(e.item, multiMediaLines) === "composite")) return true;
  }
  return false;
}

function hasStructuralBeforeAfter(
  evaluated: readonly EvaluatedMedia[],
  multiMediaLines: ReadonlySet<string>,
): boolean {
  if (evaluated.some((e) => e.item.kind === "video")) return true;
  const images = evaluated.filter((e) => e.item.kind === "image");
  const afterOrNeutral = images.filter((e) => mediaRole(e.item, multiMediaLines) !== "before");
  if (afterOrNeutral.length >= 2) return true;
  if (afterOrNeutral.length > 0) {
    if (images.some((e) => mediaRole(e.item, multiMediaLines) === "before")) return true;
    if (afterOrNeutral.some((e) => mediaRole(e.item, multiMediaLines) === "composite")) return true;
  }
  return false;
}

/** Evaluates visual and execution evidence for a PR across Proof, appended attachments, comments, and local attaches. */
export function evaluateEvidence(input: EvidenceInput): EvidenceVerdict {
  const table = input.uiTable ?? DEFAULT_UI_TABLE;
  const uiChangedFiles = (input.files ?? []).filter((file) => fileUiGlobOf(file, table) !== undefined);
  const uiFilePaths = uiChangedFiles.map((file) => file.path);

  const proofExtracted = extractFromMarkdown(input.proofText, "body");
  const appendedExtracted = extractFromMarkdown(
    (input.appendedAttachments ?? []).join("\n\n"),
    "appended",
    proofExtracted.lastStandaloneCaptionSha,
  );
  const commentExtracts = (input.comments ?? []).map((comment) => extractFromMarkdown(comment, "comment"));

  const violations: EvidenceViolation[] = [];
  if (
    hasBrokenArtifactsEmbed(input.bodyText) ||
    proofExtracted.brokenArtifactsEmbed ||
    appendedExtracted.brokenArtifactsEmbed ||
    commentExtracts.some((c) => c.brokenArtifactsEmbed)
  ) {
    violations.push({
      reason: "broken_artifacts_embed",
      message: "Do not embed artifacts.aojdevstudio.me with ![...](url) or <img>; it is Access-gated and breaks inline. Use a plain [label](url) link or attach with `gh --attach`.",
    });
  }

  const localMedia: MediaItem[] = [];
  for (const att of input.localAttachments ?? []) {
    const kind = classifyLocalPath(att.path);
    if (kind === undefined) continue;
    if (att.exists === false || att.sizeBytes === 0) {
      violations.push({
        reason: "missing_local_attachment",
        message: `Attached media ${JSON.stringify(att.path)} is missing or empty. Record a real screenshot or video first.`,
      });
      continue;
    }
    localMedia.push({
      kind,
      source: "local-attach",
      ref: att.path,
      alt: att.alt,
      sha: captionShaIn(att.alt) ?? proofExtracted.lastStandaloneCaptionSha,
    });
  }

  const media: MediaItem[] = [
    ...proofExtracted.items,
    ...appendedExtracted.items,
    ...commentExtracts.flatMap((c) => c.items),
    ...localMedia,
  ];

  if (uiChangedFiles.length === 0) {
    if (media.length === 0 && !hasExecutionEvidence(input.proofText)) {
      violations.push({
        reason: "execution_evidence_required",
        message: "Proof needs real execution evidence (command/test output or API request/response in a non-empty code block, a check table with rows, or media). A bare generic link or prose alone does not pass.",
      });
    }
    return { ok: violations.length === 0, classification: "nonvisual", uiFiles: [], media, violations };
  }

  const interactive = hasInteractionChange(uiChangedFiles);
  const fix = isVisibleFix(input.title);
  const classification: ChangeClass = interactive ? "visual-interaction" : fix ? "visual-fix" : "visual";
  const sample = uiFilePaths.slice(0, 3).join(", ");

  if (media.length === 0) {
    violations.push({
      reason: "no_media",
      message: `UI change (${sample}) requires visual proof (screenshot or screen recording). A generic link, text table, or fenced text alone does not pass. Attach media with \`gh pr create|edit --attach\` or \`pr-media\`.`,
    });
    return { ok: false, classification, uiFiles: uiFilePaths, media, violations };
  }

  const freshnessCtx: FreshnessContext | undefined =
    input.head === undefined
      ? undefined
      : {
          head: input.head,
          commits: input.commits,
          commitFilesOf: input.commitFilesOf,
          uiFilePaths: new Set(uiFilePaths),
          table,
          requireCaption: input.requireCaption === true,
        };

  const evaluated: EvaluatedMedia[] = media.map((item) => {
    if (freshnessCtx === undefined) return { item, freshness: undefined, commitIndex: 0 };
    const { violation, commitIndex } = itemFreshness(item, freshnessCtx);
    return { item, freshness: violation, commitIndex };
  });

  const lineCounts = new Map<string, number>();
  for (const item of media) {
    if (item.lineText !== undefined) {
      lineCounts.set(item.lineText, (lineCounts.get(item.lineText) ?? 0) + 1);
    }
  }
  const multiMediaLines = new Set([...lineCounts.entries()].filter(([, n]) => n > 1).map(([l]) => l));

  let reportedFreshness = false;

  if (interactive) {
    const allVideos = evaluated.filter((e) => e.item.kind === "video");
    const freshVideos = allVideos.filter((e) => e.freshness === undefined);
    if (allVideos.length === 0) {
      violations.push({
        reason: "recording_required",
        message: `UI interaction/behavior change (${sample}) requires a screen recording (video), not only static screenshots. Record the interaction with \`pr-media record\` or attach an .mp4/.mov/.webm via \`gh --attach\`.`,
      });
    } else if (freshVideos.length === 0) {
      const videoFreshness = bestFreshnessViolation(allVideos);
      if (videoFreshness !== undefined) {
        violations.push(videoFreshness);
        reportedFreshness = true;
      }
    }
  }

  if (fix && !hasFreshBeforeAfter(evaluated, multiMediaLines)) {
    const hasStructure = hasStructuralBeforeAfter(evaluated, multiMediaLines);
    if (hasStructure) {
      // A before/after pair or recording exists, but the after image or recording failed freshness.
      if (!reportedFreshness) {
        const afterCandidates = evaluated.filter(
          (e) => e.item.kind === "video" || mediaRole(e.item, multiMediaLines) !== "before",
        );
        const fixFreshness = bestFreshnessViolation(afterCandidates) ?? bestFreshnessViolation(evaluated);
        if (fixFreshness !== undefined) {
          violations.push(fixFreshness);
          reportedFreshness = true;
        }
      }
    } else if (!interactive || evaluated.every((e) => e.item.kind !== "video")) {
      violations.push({
        reason: "before_after_required",
        message: `Visible fix (${sample}) requires before/after visual evidence (before and after screenshots, a before/after composite image, or a screen recording).`,
      });
    }
  }

  const freshMedia = evaluated.filter((e) => e.freshness === undefined);
  if (freshMedia.length === 0 && !reportedFreshness) {
    const overallFreshness = bestFreshnessViolation(evaluated);
    if (overallFreshness !== undefined) violations.push(overallFreshness);
  }

  return { ok: violations.length === 0, classification, uiFiles: uiFilePaths, media, violations };
}
