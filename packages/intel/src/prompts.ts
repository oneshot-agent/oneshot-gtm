import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

const candidates = [
  join(here, "..", "..", "prompts"),
  join(here, "..", "..", "..", "prompts"),
  join(process.cwd(), "packages", "prompts"),
];

// Matches the bracketed reference line prompt files use to point at the
// humanizer doc: `[See _humanizer.md — every rule binding...]`. The `[^\]]*`
// (non-greedy through the close-bracket) avoids any chance of consuming a
// downstream `]` if a prompt accidentally has another bracket on the line.
const HUMANIZER_REF_RE = /^\[See _humanizer\.md[^\]]*\]\s*$/gm;

// `[See _offer-first.md ...]`: inlines the offer-first rules (outreach prompts).
const OFFER_FIRST_REF_RE = /^\[See _offer-first\.md[^\]]*\]\s*$/gm;

let humanizerCache: string | null = null;

// Final (post-humanizer-inline) prompt text by name. Prompt files ship with
// the package and aren't founder-edited at runtime, so caching is safe; in a
// 50-target batch drain this saves 49 re-reads of the same file.
const promptCache = new Map<string, string>();

function readPromptFile(name: string): string | null {
  for (const dir of candidates) {
    const path = join(dir, `${name}.md`);
    if (existsSync(path)) return readFileSync(path, "utf8");
  }
  return null;
}

function loadHumanizer(): string {
  if (humanizerCache != null) return humanizerCache;
  const content = readPromptFile("_humanizer");
  if (content == null) {
    throw new Error(`_humanizer.md not found in any of: ${candidates.join(", ")}`);
  }
  humanizerCache = content.trimEnd();
  return humanizerCache;
}

export function loadPrompt(
  name: string,
  options: { humanizer?: "followup"; sections?: readonly string[] } = {},
): string {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) {
    throw new Error(`invalid prompt name: ${JSON.stringify(name)}`);
  }
  const sections = [...(options.sections ?? [])].toSorted();
  const cacheKey = `${name}:${options.humanizer ?? "default"}:${sections.join(",")}`;
  const cached = promptCache.get(cacheKey);
  if (cached != null) return cached;
  const raw = readPromptFile(name);
  if (raw == null) {
    throw new Error(`prompt not found: ${name}.md (searched: ${candidates.join(", ")})`);
  }
  // The textual `[See _humanizer.md ...]` reference in many prompts was a
  // false promise: the LLM read "see X" but the content was never attached.
  // Inline it here so every prompt that opts in (by including the reference)
  // actually receives the humanizer rules.
  const humanizer = options.humanizer === "followup" ? loadPrompt("_humanizer-followup") : null;
  // Outreach prompts opt into the offer-first rules the same way; the rules
  // apply only when the input carries an OFFER line.
  const final = keepSections(raw, sections)
    .replace(HUMANIZER_REF_RE, () => humanizer ?? loadHumanizer())
    .replace(OFFER_FIRST_REF_RE, () => loadPrompt("_offer-first").trimEnd());
  promptCache.set(cacheKey, final);
  return final;
}

const SECTION_START = /^<!-- when:([a-z0-9-]+) -->$/;
const SECTION_END = "<!-- end -->";

/**
 * A prompt's optional sections: the lines between `<!-- when:NAME -->` and
 * `<!-- end -->` are kept only when NAME is asked for, and the two marker
 * lines never are. A prompt read without `sections` is its text with every
 * such block taken out.
 */
function keepSections(text: string, sections: readonly string[]): string {
  if (!text.includes("<!-- when:")) return text;
  const out: string[] = [];
  let open: string | null = null;
  for (const line of text.split("\n")) {
    // A file saved with CRLF: the marker is read without its "\r"; kept lines stay as they are.
    const marker = line.endsWith("\r") ? line.slice(0, -1) : line;
    const start = SECTION_START.exec(marker);
    if (start) open = start[1]!;
    else if (marker === SECTION_END) open = null;
    else if (open === null || sections.includes(open)) out.push(line);
  }
  return out.join("\n");
}

/** Test-only: clears the memoized humanizer + prompt reads. Not used in production. */
export function _resetPromptCache(): void {
  humanizerCache = null;
  promptCache.clear();
}
