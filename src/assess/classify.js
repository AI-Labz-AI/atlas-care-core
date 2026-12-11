// Deterministic process classification.
//
// Classification is pattern matching over the executable path, nothing more. No
// model decides what a process is. A process that matches no rule is `other` --
// never a guess, and never quietly folded into a neighbouring category to make
// a total look tidier.
//
// The categories exist because they map to advice a person can act on. Knowing
// that 23 processes are Chrome is what turns an unreadable process table into
// "your browser is the largest consumer"; knowing which are dev servers is what
// separates "something you're using" from "something you forgot".

/**
 * Ordered rules -- FIRST MATCH WINS, so the specific precede the general.
 * Node is the reason order matters: a Next.js dev server and a language server
 * are both `node`, and the distinguishing evidence is the rest of the path.
 */
const RULES = [
  // Local AI / model runtimes, before dev-tooling: `ollama` is a binary that
  // would otherwise fall through to `other`, and its memory is the single most
  // useful thing to surface on a developer machine.
  { category: "ai-model", pattern: /\b(?:ollama|llama[._-]?(?:cpp|server)?|mlx|lmstudio|LM Studio|koboldcpp|vllm|text-generation)\b/i },

  // Browsers. Helper processes are matched too -- they are the memory.
  { category: "browser", pattern: /\b(?:Google Chrome|Chromium|Firefox|Safari|Microsoft Edge|Brave Browser|Arc)\b/i },

  // Long-lived local servers and bundlers started by a developer.
  { category: "dev-server", pattern: /\b(?:next-server|next dev|vite|webpack|wrangler|workerd|nodemon|rails|puma|unicorn|gunicorn|uvicorn|flask|django|php-fpm|http-server|live-server)\b/i },

  // Editors, language servers, build tools, agents, container runtimes.
  { category: "dev-tooling", pattern: /\b(?:Visual Studio Code|Code Helper|Electron|esbuild|rollup|tsserver|typescript|eslint|jest|vitest|docker|com\.docker|containerd|qemu|git|gh|claude|codex|Codex|cursor|Xcode|clangd|rust-analyzer|gopls|pyright)\b/i },

  // Apple system daemons and frameworks. Deliberately last of the specific
  // rules: this is the category Atlas Care must never recommend touching, so
  // it is better to under-claim membership than to over-claim it.
  { category: "system", pattern: /^\/(?:System|usr\/libexec|usr\/sbin|sbin|usr\/bin)\//i },
  { category: "system", pattern: /\b(?:kernel_task|launchd|WindowServer|mds|mds_stores|corespotlightd|spotlightknowledged|backupd|cloudd|bird|nsurlsessiond|syspolicyd|coreaudiod|logd|distnoted|opendirectoryd)\b/i },
];

/** Bare `node`/`python` with no distinguishing path -- honest fallback. */
const RUNTIME_PATTERN = /(?:^|\/)(?:node|python[\d.]*|ruby|deno|bun)$/i;

export const CATEGORIES = Object.freeze([
  "browser",
  "ai-model",
  "dev-server",
  "dev-tooling",
  "runtime",
  "system",
  "other",
]);

/** Human labels, used by the presentation layer. */
export const CATEGORY_LABELS = Object.freeze({
  "browser": "Browser",
  "ai-model": "Local AI model",
  "dev-server": "Development server",
  "dev-tooling": "Development tooling",
  "runtime": "Script runtime",
  "system": "macOS system",
  "other": "Other",
});

export function classifyProcess(command) {
  if (typeof command !== "string" || !command.trim()) return "other";
  for (const rule of RULES) {
    if (rule.pattern.test(command)) return rule.category;
  }
  // A bare interpreter really is unidentified. Saying "script runtime" is
  // truthful; calling it a dev server would not be.
  if (RUNTIME_PATTERN.test(command.trim().split(/\s+/)[0] ?? "")) return "runtime";
  return "other";
}

/** A short, human-recognisable name for a long executable path. */
export function displayName(command) {
  if (typeof command !== "string") return "unknown";
  const appMatch = command.match(/\/([^/]+)\.app\//);
  if (appMatch) {
    const helper = command.match(/\(([^)]+)\)/);
    return helper ? `${appMatch[1]} (${helper[1]})` : appMatch[1];
  }
  const base = command.trim().split(/\s+/)[0].split("/").filter(Boolean).pop();
  return base || command.slice(0, 40);
}

/**
 * Group classified processes by category.
 *
 * IMPORTANT, and surfaced in the output rather than buried here: `rssBytes` is
 * summed across processes, and SUMMED RSS IS NOT AN UPPER BOUND. It is a
 * different accounting from per-application footprint, and it errs in BOTH
 * directions:
 *
 *   - it OVERCOUNTS clean pages shared between processes, because RSS counts
 *     them once per process that maps them;
 *   - it UNDERCOUNTS compressed memory, because compressed pages are charged
 *     to the process but are not resident, so RSS cannot see them at all.
 *
 * Measured on a real Mac (see decisions/2026-08-30-...): across Chrome's 26
 * processes, summed footprint EXCEEDED summed RSS by 17%, while 17 of those 26
 * individual processes had footprint BELOW their RSS. Both effects were present
 * at once.
 *
 * So this total answers "how many resident pages are mapped right now", and
 * `--apps` answers "how much is this application charged for". Neither bounds
 * the other. */
export function groupByCategory(processes) {
  const groups = new Map();
  for (const process of processes) {
    const category = classifyProcess(process.command);
    const group = groups.get(category) ?? {
      category,
      label: CATEGORY_LABELS[category],
      processCount: 0,
      summedRssBytes: 0,
      summedCpuPercent: 0,
      processes: [],
    };
    group.processCount += 1;
    group.summedRssBytes += process.rssBytes ?? 0;
    group.summedCpuPercent += process.cpuPercent ?? 0;
    group.processes.push({ ...process, category });
    groups.set(category, group);
  }
  for (const group of groups.values()) {
    group.summedCpuPercent = Number(group.summedCpuPercent.toFixed(1));
    group.processes.sort((a, b) => (b.rssBytes ?? 0) - (a.rssBytes ?? 0));
    // Replaces the former `rssIsUpperBound`, which asserted something now
    // disproven. These two say what is actually true, and are independent:
    // sharing inflates a multi-process total, and compression is invisible to
    // RSS regardless of process count.
    group.sharedPagesMayBeDoubleCounted = group.processCount > 1;
    group.compressedMemoryNotIncluded = true;
  }
  return [...groups.values()].sort((a, b) => b.summedRssBytes - a.summedRssBytes);
}

/** The N largest individual processes by resident memory. */
export function topConsumers(processes, limit = 8) {
  return [...processes]
    .filter((process) => typeof process.rssBytes === "number")
    .sort((a, b) => b.rssBytes - a.rssBytes)
    .slice(0, limit)
    .map((process) => ({
      ...process,
      category: classifyProcess(process.command),
      name: displayName(process.command),
    }));
}
