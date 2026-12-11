// Bounded, deterministic application completion.
//
// Answers "how much memory is this application responsible for?" for a bounded
// set of applications, and is honest whenever it cannot.
//
// The rule this module exists to enforce:
//
//   A total is COMPLETE only when every process belonging to the application
//   was measured successfully AND was still the same process at the end of the
//   observation. Everything else is named -- partial, denied, vanished,
//   changed, timed-out, budget-exhausted -- and NONE of those ever becomes 0.
//
// See decisions/2026-08-29-bounded-application-completion.md for the discovery
// each bound rests on. Read-only: this module measures and never mutates.

import { runProbe, runPidProbe } from "./safe-exec.js";
import { parseProcessTable } from "./snapshot.js";
import { applicationOf, outermostBundlePath, parseFootprint } from "./footprint.js";

/**
 * Every bound is a LIMIT, not a target, and each is sized against a measurement
 * recorded in the decision record. On the machine they were derived from the
 * strategy finishes inside all of them; they exist so an unlike machine
 * degrades into named incompleteness rather than running unbounded.
 */
export const COMPLETION_BOUNDS = Object.freeze({
  // 14 applications have >1 process; the top 12 by RSS cover 95 of 145 bundled
  // processes, including every large one.
  maxCandidateApplications: 12,
  // A complete bundled pass is 145 processes; 160 leaves ~10% headroom.
  maxProcessesMeasured: 160,
  // The largest application observed is Chrome at 25 processes; 48 is ~2x.
  maxProcessesPerApplication: 48,
  // The measured full pass was 4060ms. 8s is ~2x the cost of more work than
  // the candidate set requires.
  totalBudgetMs: 8_000,
  // Measured p99 and max are both 124ms; 2s catches a hung probe without
  // truncating a slow-but-healthy one.
  perProbeMs: 2_000,
});

/** Why an application total is not complete. Never collapsed into a number. */
export const INCOMPLETE = Object.freeze({
  DENIED: "denied",
  VANISHED: "vanished",
  CHANGED: "changed",
  BUDGET: "budget-exhausted",
  TIMED_OUT: "timed-out",
});

export const COMPLETENESS = Object.freeze({
  COMPLETE: "complete",
  PARTIAL: "partial",
});

/**
 * The identity evidence available for a process, beyond its PID.
 *
 * `elapsedSeconds` is the load-bearing field. A reused PID belongs to a process
 * that started later, so its elapsed time DROPS. Elapsed time going backwards
 * is positive evidence of reuse rather than merely absent evidence against it.
 */
export function identityOf(process) {
  return {
    pid: process.pid,
    command: process.command,
    ppid: process.ppid,
    bundleKey: applicationOf(process.command, process.pid).key,
    elapsedSeconds: process.elapsedSeconds,
  };
}

/**
 * Did this PID still name the same process at the end of the observation?
 *
 * Returns null when identity held, or a human reason when it did not. A PID
 * absent from the final table is NOT judged here -- absence is disappearance,
 * which the caller distinguishes, because "gone" and "replaced" are different
 * facts and only one of them means someone else's memory could be attributed
 * to this application.
 */
export function identityChanged(before, after) {
  if (before.command !== after.command) return "the command running under this pid changed";
  if (before.bundleKey !== after.bundleKey) return "this pid moved to a different application bundle";
  if (before.ppid !== after.ppid) return "this pid was reparented, so it may not be the process measured";
  // Strictly less: a process cannot get younger. Equal is fine -- ps reports
  // whole seconds, so a fast observation legitimately sees no change.
  if (Number.isFinite(before.elapsedSeconds) && Number.isFinite(after.elapsedSeconds)
      && after.elapsedSeconds < before.elapsedSeconds) {
    return "this pid's elapsed running time went backwards, so the pid was reused by a newer process";
  }
  return null;
}

/** Group bundled processes by DURABLE BUNDLE IDENTITY. Never by display name. */
export function groupBundled(processes) {
  const groups = new Map();
  for (const process of processes) {
    if (!outermostBundlePath(process.command)) continue;
    const application = applicationOf(process.command, process.pid);
    // Defensive: applicationOf returns a pid-scoped key for anything unbundled.
    // A pid is not an application, so it can never open a group here.
    if (!application.grouped) continue;
    const group = groups.get(application.key) ?? {
      key: application.key,
      label: application.name,
      evidence: application.evidence,
      processes: [],
      rssBytes: 0,
    };
    group.processes.push(process);
    group.rssBytes += process.rssBytes;
    groups.set(application.key, group);
  }
  return groups;
}

/**
 * Rank candidates DETERMINISTICALLY.
 *
 * RSS orders the queue and nothing more. It is not the answer, it is not
 * reported as the application's footprint, and it is never evidence of
 * pressure. The `key` tiebreak makes the order total, so identical input always
 * produces identical output.
 */
export function rankCandidates(groups) {
  return [...groups.values()].sort(
    (a, b) => b.rssBytes - a.rssBytes || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );
}

/**
 * Measure applications completely, within hard budgets.
 *
 * Shape: snapshot, group, rank, measure bounded candidates, snapshot again,
 * then confirm every measured PID still named the same process before any of
 * its bytes are allowed into a total.
 */
export async function measureApplications({
  run = runProbe,
  runPid = runPidProbe,
  now = () => Date.now(),
  bounds = COMPLETION_BOUNDS,
  signal,
} = {}) {
  const startedAtMs = now();
  const startedAt = new Date(startedAtMs).toISOString();

  // 1. INITIAL SNAPSHOT -- generation 0.
  signal?.throwIfAborted();
  const initialResult = await run("process_table", { signal });
  signal?.throwIfAborted();
  if (!initialResult.ok) {
    return emptyResult({ startedAt, endedAt: new Date(now()).toISOString(),
      reason: "the process table could not be read, so no application could be measured" });
  }
  const initial = parseProcessTable(initialResult.stdout);
  const initialGroups = groupBundled(initial);
  const ranked = rankCandidates(initialGroups);

  // 2. BOUNDED CANDIDATE SET.
  const candidates = ranked.slice(0, bounds.maxCandidateApplications);
  const notAttempted = ranked.slice(bounds.maxCandidateApplications);

  // 3. MEASURE, stopping at explicit process, per-application and time budgets.
  const perApplication = new Map();
  let callsAttempted = 0;
  let globalBudgetHit = null;

  for (const group of candidates) {
    const record = { measured: [], notMeasured: [], truncatedAt: null };
    perApplication.set(group.key, record);

    // Deterministic within an application too.
    const ordered = [...group.processes].sort((a, b) => b.rssBytes - a.rssBytes || a.pid - b.pid);

    for (const [index, process] of ordered.entries()) {
      if (index >= bounds.maxProcessesPerApplication) {
        record.truncatedAt = INCOMPLETE.BUDGET;
        record.notMeasured.push(...ordered.slice(index).map((p) => ({ pid: p.pid, why: INCOMPLETE.BUDGET })));
        break;
      }
      if (callsAttempted >= bounds.maxProcessesMeasured) {
        globalBudgetHit = globalBudgetHit ?? INCOMPLETE.BUDGET;
        record.truncatedAt = INCOMPLETE.BUDGET;
        record.notMeasured.push(...ordered.slice(index).map((p) => ({ pid: p.pid, why: INCOMPLETE.BUDGET })));
        break;
      }
      // The time budget INCLUDES elapsed probe time -- it is checked against
      // the wall clock, not against a count of calls.
      if (now() - startedAtMs >= bounds.totalBudgetMs) {
        globalBudgetHit = INCOMPLETE.TIMED_OUT;
        record.truncatedAt = INCOMPLETE.TIMED_OUT;
        record.notMeasured.push(...ordered.slice(index).map((p) => ({ pid: p.pid, why: INCOMPLETE.TIMED_OUT })));
        break;
      }

      callsAttempted += 1;
      const result = await runPid("process_footprint", process.pid, {
        signal, bounds: { timeoutMs: bounds.perProbeMs, maxBufferBytes: 8 * 1024 * 1024 },
      });
      signal?.throwIfAborted();
      const bytes = result.ok ? parseFootprint(result.stdout) : null;

      if (bytes === null || bytes === undefined) {
        // DELIBERATELY UNCLASSIFIED HERE. /usr/bin/footprint reports the same
        // failure for a denied process and for a pid that does not exist --
        // verified against pid 4194303, which cannot name a live process and
        // still reported "denied". The probe is only entitled to say NOT
        // MEASURED; whether that was denial or disappearance is decided from
        // the final process table, which actually knows.
        record.notMeasured.push({ pid: process.pid, why: null, timedOut: result.reason?.includes("budget") === true });
        continue;
      }
      const measurement = { pid: process.pid, bytes, identity: identityOf(process), generation: 0 };
      record.measured.push(measurement);
    }

    if (globalBudgetHit) break;
  }

  // Applications never reached at all.
  const skippedForBudget = [];
  for (const group of candidates) {
    if (!perApplication.has(group.key)) skippedForBudget.push(group);
  }

  // 4. FINAL SNAPSHOT -- generation 1.
  const finalResult = await run("process_table", { signal });
  signal?.throwIfAborted();
  const final = finalResult.ok ? parseProcessTable(finalResult.stdout) : null;
  const finalByPid = new Map((final ?? []).map((p) => [p.pid, p]));
  const finalGroups = final ? groupBundled(final) : new Map();
  const endedAtMs = now();

  // 5. CONFIRM IDENTITY, then build the report.
  const applications = [];
  for (const group of candidates) {
    const record = perApplication.get(group.key);
    if (!record) continue;

    let footprintBytes = 0;
    let measuredProcessCount = 0;
    let deniedCount = 0;
    let vanishedCount = 0;
    let changedIdentityCount = 0;
    let unmeasuredBudgetCount = 0;
    let timedOutCount = 0;
    let unclassifiedCount = 0;
    let unconfirmedIdentityCount = 0;
    const reasons = [];

    for (const measurement of record.measured) {
      if (!final) { unconfirmedIdentityCount += 1; continue; }
      const after = finalByPid.get(measurement.pid);
      if (!after) {
        // Measured, then gone. The bytes were real when read, but the process
        // did not survive the observation, so the total cannot be called
        // complete. The measurement is NOT counted -- and NOT zeroed either.
        vanishedCount += 1;
        continue;
      }
      const changed = identityChanged(measurement.identity, identityOf(after));
      if (changed) {
        // Discard: attributing these bytes would credit this application with
        // another process's memory. Atlas Care does not guess whose it was.
        changedIdentityCount += 1;
        if (!reasons.includes(changed)) reasons.push(changed);
        continue;
      }
      footprintBytes += measurement.bytes;
      measuredProcessCount += 1;
    }

    for (const miss of record.notMeasured) {
      if (miss.why === INCOMPLETE.BUDGET) { unmeasuredBudgetCount += 1; continue; }
      if (miss.why === INCOMPLETE.TIMED_OUT) { timedOutCount += 1; continue; }
      if (miss.timedOut) { timedOutCount += 1; continue; }
      // Now the process table decides what the probe could not.
      //
      // With NO final table there is no evidence either way, and calling it
      // "denied" would be exactly the over-claim this module refuses to make
      // elsewhere. It stays unclassified: not measured, reason unknown.
      if (!final) { unclassifiedCount += 1; continue; }
      if (finalByPid.has(miss.pid)) deniedCount += 1;
      else vanishedCount += 1;
    }

    const finalGroup = finalGroups.get(group.key);
    const finalProcessCount = final ? (finalGroup?.processes.length ?? 0) : null;
    const initialProcessCount = group.processes.length;

    // Appearing processes make a total incomplete too: a helper that launched
    // after the initial snapshot belongs to the application and was never
    // measured. Counting only what we set out to measure would let the number
    // look complete while the application had grown underneath it.
    const initialPids = new Set(group.processes.map(p => p.pid));
    const appeared = finalGroup
      ? finalGroup.processes.filter((p) => !initialPids.has(p.pid)).length
      : 0;

    const complete =
      deniedCount === 0 && vanishedCount === 0 && changedIdentityCount === 0 &&
      unmeasuredBudgetCount === 0 && timedOutCount === 0 && appeared === 0 &&
      unclassifiedCount === 0 &&
      measuredProcessCount === initialProcessCount && initialProcessCount > 0 &&
      final !== null;

    if (deniedCount > 0) reasons.push(`${deniedCount} process(es) could not be read — macOS denied access`);
    if (vanishedCount > 0) reasons.push(`${vanishedCount} process(es) exited during the measurement`);
    if (unmeasuredBudgetCount > 0) reasons.push(`${unmeasuredBudgetCount} process(es) were not measured — the process budget ran out`);
    if (timedOutCount > 0) reasons.push(`${timedOutCount} process(es) were not measured — the time budget ran out`);
    if (appeared > 0) reasons.push(`${appeared} process(es) started after the measurement began and were never measured`);
    if (unclassifiedCount > 0) reasons.push(`${unclassifiedCount} process(es) could not be measured, and without a final process table there is no evidence whether they were denied or had exited`);
    if (changedIdentityCount > 0) reasons.push(`${changedIdentityCount} measurement(s) were discarded because the pid no longer named the same process`);
    if (!final) reasons.push("the final process table could not be read, so nothing could be confirmed");

    applications.push({
      key: group.key,
      label: group.label,
      groupingEvidence: group.evidence,
      footprintBytes: measuredProcessCount > 0 ? footprintBytes : null,
      footprintMetric: "phys_footprint",
      measuredProcessCount,
      initialProcessCount,
      finalProcessCount,
      completeness: complete ? COMPLETENESS.COMPLETE : COMPLETENESS.PARTIAL,
      lowerBound: measuredProcessCount > 0 && !complete,
      deniedCount,
      vanishedCount,
      changedIdentityCount,
      unmeasuredBudgetCount,
      timedOutCount,
      unclassifiedCount,
      unconfirmedIdentityCount,
      appearedCount: appeared,
      // Kept BESIDE footprint, never instead of it. See `metricNote`.
      summedRssBytes: group.rssBytes,
      reasoning: complete
        ? `every one of the ${initialProcessCount} process(es) in this application was measured and still had the same identity afterwards, so this total is complete`
        : reasons.join("; "),
    });
  }

  return {
    schemaVersion: "atlas-care.application-memory/1",
    startedAt,
    endedAt: new Date(endedAtMs).toISOString(),
    elapsedMs: endedAtMs - startedAtMs,
    bounds: { ...bounds },
    budgetExhausted: globalBudgetHit,
    callsAttempted,
    initialProcessCount: initial.length,
    finalProcessCount: final ? final.length : null,
    bundledApplicationsObserved: initialGroups.size,
    candidatesConsidered: candidates.length,
    applicationsNotAttempted: notAttempted.length + skippedForBudget.length,
    applications,
    // NO machine total, deliberately.
    machineTotalBytes: null,
    machineTotalOmittedBecause:
      "shared dirty pages can be charged to more than one related process, so adding application footprints together would produce a number larger than the memory actually in use",
    metricNote:
      "phys_footprint and summed RSS answer different questions and either may be the larger: footprint excludes clean shared pages but includes compressed memory, while RSS is the reverse. Neither bounds the other.",
  };
}

function emptyResult({ startedAt, endedAt, reason }) {
  return {
    schemaVersion: "atlas-care.application-memory/1",
    startedAt, endedAt, elapsedMs: 0,
    bounds: { ...COMPLETION_BOUNDS },
    budgetExhausted: null, callsAttempted: 0,
    initialProcessCount: null, finalProcessCount: null,
    bundledApplicationsObserved: 0, candidatesConsidered: 0, applicationsNotAttempted: 0,
    applications: [], machineTotalBytes: null,
    machineTotalOmittedBecause: reason, metricNote: reason,
  };
}

// Earlier reports used a zero accumulator even when no PID was confirmed.
export function confirmedFootprintBytes(app) {
  return app.measuredProcessCount > 0 && Number.isFinite(app.footprintBytes) && app.footprintBytes >= 0
    ? app.footprintBytes : null;
}

/**
 * Adapt a bounded completion result into the shape `buildPlan` consumes.
 *
 * THE LOAD-BEARING RULE: `allProcessesMeasured` is true only for an application
 * whose total is genuinely COMPLETE, and the envelope's `complete` is true only
 * when every application in it is. Partial evidence cannot become complete
 * authority by passing through an adapter -- that is precisely the kind of
 * quiet upgrade this sprint exists to prevent.
 */
export function toPlanInput(result) {
  return {
    complete: result.applications.length > 0
      && result.applications.every((a) => a.completeness === COMPLETENESS.COMPLETE)
      && result.budgetExhausted === null,
    metric: "phys_footprint",
    measuredAt: result.endedAt,
    applications: result.applications.map((a) => ({
      key: a.key,
      application: a.label,
      footprintBytes: confirmedFootprintBytes(a),
      allProcessesMeasured: a.completeness === COMPLETENESS.COMPLETE,
    })),
  };
}
