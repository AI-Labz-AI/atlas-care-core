// Per-application memory footprint — what an app is actually charged for.
//
// This closes the accuracy gap carried since Sprint 1, and closing it corrected
// the claim that created it. Summed RSS was described as "an upper bound on
// real memory". Measured against `phys_footprint` on a real Mac, that is only
// half true, and the half that is false matters:
//
//   RSS OVERCOUNTS shared clean pages. A framework mapped into 26 Chrome
//   helpers is counted 26 times. Measured: 17 of 26 helpers had footprint
//   BELOW RSS for exactly this reason.
//
//   RSS UNDERCOUNTS compressed memory. Compressed pages are still charged to
//   the process but are not resident, so RSS cannot see them. Measured: one
//   renderer showed RSS 1454.7 MB against footprint 2306.4 MB -- +851.7 MB,
//   nearly the entire difference across the whole application.
//
// So summed RSS is not an upper bound. It is a DIFFERENT accounting that can
// err in either direction, and on a machine with a busy compressor it
// understates. `phys_footprint` is the figure Activity Monitor shows and the
// one that answers "how much memory is this application responsible for".
//
// Neither replaces the other, and the report says which question each answers.

import { createHash } from "node:crypto";

import { runPidProbe } from "./safe-exec.js";
import { processIdentity, executablePath } from "./privacy.js";

/**
 * SUPERSEDED as the application-memory boundary — see
 * `src/collect/app-memory.js` and
 * `decisions/2026-08-29-bounded-application-completion.md`.
 *
 * `maxProcesses: 12` bounds a MACHINE sweep by taking the largest processes by
 * RSS. That is a bound on cost, not a definition of an application: Chrome runs
 * 25 processes on the machine this was measured on, so a 12-process cap could
 * measure part of Chrome and present the sum as Chrome's memory — a partial sum
 * wearing the label of a total.
 *
 * `measureFootprints` is retained for the largest-processes view and its tests.
 * It must NOT be used to answer "how much memory is this application
 * responsible for?"; `measureApplications` answers that, and is honest when it
 * cannot.
 */
export const FOOTPRINT_BOUNDS = Object.freeze({
  // footprint costs ~46ms per process on an M4. A full 800-process sweep would
  // take ~36s, which is neither bounded nor polite, so only the largest
  // candidates by RSS are measured.
  maxProcesses: 12,
  totalBudgetMs: 8_000,
  perProbeMs: 3_000,
});

/** `phys_footprint: 867420104 B` */
export function parseFootprint(stdout) {
  const aux = String(stdout).match(/phys_footprint:\s*(\d+)\s*B/);
  if (aux) return Number.parseInt(aux[1], 10);
  // Fall back to the headline only if it is already in bytes (-f bytes).
  const headline = String(stdout).match(/Footprint:\s*(\d+)\s*B\b/);
  return headline ? Number.parseInt(headline[1], 10) : null;
}

/**
 * The application a process belongs to, from BUNDLE EVIDENCE ONLY.
 *
 * A process is grouped under an application when its executable lives inside
 * that application's `.app` bundle -- a fact recoverable from the path. The
 * OUTERMOST bundle is used, because Chrome's helpers live in nested
 * `Google Chrome Helper (Renderer).app` bundles inside `Google Chrome.app`,
 * and the outer one is the application a person recognises.
 *
 * A process with no bundle is NOT grouped. It is reported under its own
 * identity, because inferring that two unrelated binaries belong together --
 * by name similarity, by parent pid, by directory -- would be guessing, and a
 * wrong grouping silently misattributes memory to an innocent application.
 */
export function outermostBundlePath(command) {
  const executable = executablePath(command);
  // Everything up to and including the FIRST ".app" -- the outermost bundle.
  // Chrome's helpers live in nested bundles inside Google Chrome.app, and the
  // outer one is the application a person recognises.
  const match = executable.match(/^(.*?\.app)(?:\/|$)/);
  return match ? match[1] : null;
}

/**
 * A stable, opaque identifier for a bundle LOCATION.
 *
 * The full path is the only honest grouping evidence -- two `Foo.app` bundles
 * in different directories are different applications -- but the path routinely
 * contains a username (`<home>/Tools/Foo.app`), and this key is
 * serialized into JSON that people paste into tickets. So the path is used for
 * the comparison and discarded; only a digest of it is emitted.
 *
 * Honest about what this is: a truncated SHA-256 of a low-entropy string. It
 * carries no path and no username, and two runs agree on it. It is not a
 * secret, and it is not offered as one -- a determined reader with a guess at
 * the path could confirm that guess. It exists so the key can prove "same
 * bundle" without carrying "which bundle, on whose machine".
 */
export function bundleKey(bundlePath) {
  return `bundle:${createHash("sha256").update(bundlePath).digest("hex").slice(0, 12)}`;
}

export function applicationOf(command, pid) {
  const bundlePath = outermostBundlePath(command);
  if (bundlePath) {
    const name = bundlePath.split("/").filter(Boolean).pop().replace(/\.app$/, "");
    return {
      // Keyed on the bundle's LOCATION, not its name. Two applications called
      // Foo in different directories are two applications, and keying on the
      // display name silently summed their memory into one record that does
      // not exist -- the same defect as the unbundled case, one level up.
      key: bundleKey(bundlePath),
      name,
      grouped: true,
      // Deliberately says WHAT was compared without quoting it. The path is
      // evidence, not something to publish.
      evidence: "processes share the same outermost application bundle location",
    };
  }
  return {
    // PID-SCOPED. Without a bundle there is no evidence that two processes
    // belong to one application, so each stays its own record.
    key: `pid:${pid}`,
    name: processIdentity(command),
    grouped: false,
    evidence: "no application bundle; this process is reported on its own",
  };
}

/**
 * Measure footprint for the largest candidates and group by application.
 *
 * Every result is one of: measured, denied, or unavailable. A process that
 * could not be read contributes NOTHING to a total and is counted separately,
 * so a denied measurement can never be mistaken for zero memory.
 */
export async function measureFootprints(processes, {
  run = runPidProbe,
  now = () => Date.now(),
  maxProcesses = FOOTPRINT_BOUNDS.maxProcesses,
  budgetMs = FOOTPRINT_BOUNDS.totalBudgetMs,
} = {}) {
  const startedAt = now();
  const remaining = () => budgetMs - (now() - startedAt);

  const candidates = [...(processes ?? [])]
    .filter((process) => typeof process.rssBytes === "number" && Number.isSafeInteger(process.pid))
    .sort((a, b) => b.rssBytes - a.rssBytes)
    .slice(0, maxProcesses);

  const measured = [];
  const denied = [];
  const unavailable = [];
  let budgetExhausted = false;

  for (const process of candidates) {
    if (remaining() <= 0) {
      budgetExhausted = true;
      unavailable.push({ pid: process.pid, reason: `the ${budgetMs}ms footprint budget was exhausted` });
      continue;
    }
    const result = await run("process_footprint", process.pid, {
      bounds: { timeoutMs: Math.min(FOOTPRINT_BOUNDS.perProbeMs, remaining()), maxBufferBytes: 1024 * 1024 },
    });
    if (!result.ok) {
      (result.denied ? denied : unavailable).push({ pid: process.pid, reason: result.reason });
      continue;
    }
    const bytes = parseFootprint(result.stdout);
    if (bytes === null) {
      unavailable.push({ pid: process.pid, reason: "footprint output could not be parsed" });
      continue;
    }
    measured.push({ pid: process.pid, command: process.command, rssBytes: process.rssBytes, footprintBytes: bytes });
  }

  // Group measured processes by application.
  const groups = new Map();
  for (const record of measured) {
    const app = applicationOf(record.command, record.pid);
    const group = groups.get(app.key) ?? {
      key: app.key,
      application: app.name,
      grouped: app.grouped,
      groupingEvidence: app.evidence,
      measuredProcessCount: 0,
      // How many processes this application ACTUALLY has, from the full table.
      // Only the largest candidates are measured, so an application with more
      // processes than were measured has a PARTIAL total -- and presenting a
      // partial sum as an application's memory would be precisely the kind of
      // confident wrong number this capability exists to replace.
      totalProcessCount: 0,
      footprintBytes: 0,
      summedRssBytes: 0,
    };
    group.measuredProcessCount += 1;
    group.footprintBytes += record.footprintBytes;
    group.summedRssBytes += record.rssBytes;
    groups.set(app.key, group);
  }

  // Count every process each application actually has, measured or not.
  //
  // Only BUNDLED applications can have unmeasured siblings, because only a
  // bundle establishes that other processes belong to the same application. An
  // ungrouped record is one process, so its total is 1 -- reporting "1 of 3"
  // for it would imply an application that was never shown to exist.
  const bundleTotals = new Map();
  for (const process of processes ?? []) {
    const app = applicationOf(process.command, process.pid);
    if (!app.grouped) continue;
    bundleTotals.set(app.key, (bundleTotals.get(app.key) ?? 0) + 1);
  }
  for (const group of groups.values()) {
    group.totalProcessCount = group.grouped
      ? (bundleTotals.get(group.key) ?? group.measuredProcessCount)
      : group.measuredProcessCount;
    group.allProcessesMeasured = group.measuredProcessCount === group.totalProcessCount;
  }

  const applications = [...groups.values()].sort((a, b) => b.footprintBytes - a.footprintBytes);

  return {
    // Complete only when every candidate was measured within budget.
    complete: denied.length === 0 && unavailable.length === 0 && !budgetExhausted,
    candidatesConsidered: candidates.length,
    totalProcessCount: (processes ?? []).length,
    measuredCount: measured.length,
    applications,
    denied,
    unavailable,
    elapsedMs: now() - startedAt,
    // Named so a consumer cannot mistake one for the other.
    metric: "phys_footprint",
    metricMeaning:
      "Memory this application is charged for: its own dirty and compressed pages. " +
      "Excludes clean pages shared with other processes. This is the figure Activity Monitor shows.",
  };
}
