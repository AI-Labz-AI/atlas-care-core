// One command: watch the Mac while it feels slow, then explain what happened.
//
// THE TIMING MODEL, chosen from measured cost rather than convenience:
//
//   captureSnapshot()      ~30 ms   cheap  -> before and after the window
//   captureSlowMoment(N)   ~N s            -> IS the window
//   measureApplications()  ~2.9 s   costly -> AFTER the window, CONTEXTUAL
//   samplePressure()       ~3.0 s   costly -> NOT RUN. Redundant.
//
// Two consequences follow from those numbers, and both are load-bearing:
//
//   1. Application footprint cannot be measured inside a 5s window. At 2.9s it
//      would consume ~60% of it, and the ~100 probe processes it spawns would
//      contaminate the very slowdown being observed. It runs after the window
//      and is therefore CONTEXTUAL -- it may never be described as having been
//      observed during the slowdown.
//   2. `samplePressure()` is not run at all. It blocks for 3s to derive rates
//      the capture already measures across the whole window, from inside it.
//      Using the capture's own rates keeps the activity evidence CORRELATED
//      instead of adding a 3s reading from outside the window.
//
// Read-only throughout. Nothing here executes, and no approval is requested.

import { captureSnapshot } from "../collect/snapshot.js";
import { confirmedFootprintBytes, measureApplications, toPlanInput, COMPLETION_BOUNDS } from "../collect/app-memory.js";
import { captureSlowMoment, summarizeCapture, CAPTURE_BOUNDS, clampDuration } from "../capture/slow-moment.js";
import { deriveFindings } from "../assess/health.js";
import { buildRecommendations, eligibilityFor, STANCE } from "../advise/recommend.js";
import { correlateCapture } from "../advise/correlate.js";
import { buildPlan } from "../action/plan.js";
import { observe, windowFrom, assertObservationsDeclareTiming, COMPLETENESS, RELATION } from "./observation.js";
import { STATUS, statusFor, isCancellation, salvageCapture, sanitizeFailure } from "./outcome.js";

/**
 * End-to-end budget: the requested window plus the fixed work around it.
 *
 * Measured: snapshot 30ms x2, application memory ~2.9s, plus capture overhead.
 * 15s of headroom over the window covers that with room for a slower machine,
 * and is a CEILING -- the command reports what it has rather than running on.
 */
export const DIAGNOSE_BUDGET_MS = 15_000;

/**
 * Below this there is not enough left to measure anything useful.
 *
 * A single footprint probe measured ~28ms and an application-memory pass needs
 * a process table at each end, so a few hundred milliseconds buys nothing but a
 * guaranteed budget-exhausted result. Skipping and saying so is more honest
 * than starting work that cannot finish.
 */
export const MIN_APPLICATION_BUDGET_MS = 500;

/**
 * Turn the capture's in-window rates into the activity shape `deriveFindings`
 * expects.
 *
 * This is the substitute for `samplePressure()`. It is strictly better evidence
 * for this purpose: the rates come from inside the window rather than from a
 * separate 3s reading taken afterwards.
 *
 * An undetermined capture yields an undetermined activity -- NOT a quiet one.
 */
export function activityFromCapture(summary) {
  if (!summary?.determined) {
    return { determined: false, reason: summary?.reason ?? "the capture produced no usable intervals" };
  }
  const series = summary.series ?? [];
  if (series.length === 0) {
    return { determined: false, reason: "the capture produced no intervals to derive rates from" };
  }
  const peak = (pick) => series.reduce((worst, s) => {
    const value = pick(s);
    return typeof value === "number" && (worst === null || value > worst) ? value : worst;
  }, null);

  const swap = peak((s) => s.swapPagesPerSecond);
  const compressions = peak((s) => s.compressionPagesPerSecond);
  const pageOuts = peak((s) => s.pageOutPagesPerSecond);

  // A counter that never reported is unknown, not zero.
  if (swap === null && compressions === null) {
    return { determined: false, reason: "no usable activity counters were returned during the window" };
  }
  const active = summary.behaviour?.swapping !== "quiet" && summary.behaviour?.swapping !== "not-measured";
  const heavy = summary.behaviour?.compressing !== "quiet" && summary.behaviour?.compressing !== "not-measured";
  return {
    determined: true,
    activeSwapping: active,
    heavyCompression: heavy,
    quiet: !active && !heavy,
    rates: { swapIn: swap, swapOut: null, compressions, pageOuts },
    windowMs: (summary.observedSeconds ?? 0) * 1000,
    // Provenance, so nothing downstream mistakes this for a separate sample.
    derivedFrom: "slow-moment-capture",
  };
}

/**
 * Run the whole diagnosis.
 *
 * Every collaborator is injectable so the contract can be tested with fixed
 * clocks and synthetic machines rather than by hoping the real Mac misbehaves.
 */
export async function diagnoseSlow({
  durationSeconds = CAPTURE_BOUNDS.defaultDurationSeconds,
  intervalSeconds = CAPTURE_BOUNDS.intervalSeconds,
  signal,
  now = () => Date.now(),
  snapshotImpl = captureSnapshot,
  captureImpl = captureSlowMoment,
  applicationsImpl = measureApplications,
  budgetMs = DIAGNOSE_BUDGET_MS,
} = {}) {
  const startedAtMs = now();
  const observations = [];
  const unavailable = [];

  // ONE clamping rule, shared with captureSlowMoment.
  //
  // CORRECTED after review. `requestedSeconds` echoed the caller's raw value,
  // so `--diagnose-slow 9999` reported "you asked for 9999s" beside a 300s
  // window and `1` reported "1s" beside a 5s one. The report now states the
  // duration that was actually used, and says when it differs from the request.
  const clampedSeconds = clampDuration(durationSeconds);

  // ---- 1. BEFORE THE WINDOW -- cheap context ----------------------------
  async function takeSnapshot() {
    if (signal?.aborted) return null;
    try {
      return await snapshotImpl({ signal });
    } catch (error) {
      if (signal?.aborted && error === signal.reason) return null;
      throw error;
    }
  }
  const beforeStart = now();
  const before = await takeSnapshot();
  const beforeEnd = now();

  // ---- 2. THE WINDOW ------------------------------------------------------
  let capture = null;
  let cancelled = false;
  let failureReason = null;
  try {
    capture = await captureImpl({ durationSeconds: clampedSeconds, intervalSeconds, signal });
  } catch (error) {
    // CORRECTED after review. This set `cancelled = true` for ANY thrown error,
    // so a TypeError from a parser defect, a missing binary and a real Ctrl-C
    // all rendered as "You cancelled after 3.02s".
    //
    // `captureSlowMoment` catches abort internally and RETURNS a capture marked
    // cancelled -- it does not throw -- so in practice this path was reached
    // only by genuinely unexpected failures.
    //
    // Cancellation is now recognised from evidence: the signal actually fired,
    // a dedicated cancellation code, or a STRUCTURALLY VALID capture that marks
    // itself cancelled. `error.capture` is untrusted input here; a malformed one
    // did not merely mislead, it crashed summarizeCapture with a TypeError.
    if (isCancellation(error, signal)) {
      cancelled = true;
      capture = salvageCapture(error);
    } else {
      failureReason = sanitizeFailure(error);
      capture = salvageCapture(error);
    }
  }

  // Nothing recoverable. Do NOT fabricate an empty capture -- "nothing was
  // recovered" and "a capture that observed nothing" are different facts.
  if (capture === null) {
    capture = { samples: [], cancelled, complete: false, missed: [] };
    if (failureReason) unavailable.push(`the capture could not be completed — ${failureReason}`);
  }
  cancelled = cancelled || capture.cancelled === true;
  const summary = summarizeCapture(capture);
  const window = windowFrom(capture);

  // Observations are registered only now, because "overlaps the window"
  // cannot be decided before the window exists.
  function recordSnapshot(id, snapshot, start, end, describes) {
    let completeness = COMPLETENESS.UNAVAILABLE;
    if (snapshot) {
      const missing = (snapshot.unavailable ?? []).map((entry) => entry.probe);
      const partial = missing.length > 0 || snapshot.captureWithinBudget === false;
      completeness = partial ? COMPLETENESS.PARTIAL : COMPLETENESS.COMPLETE;
      if (partial) unavailable.push(`${id} was incomplete: ${missing.join(", ") || "capture budget exceeded"}`);
    } else {
      unavailable.push(`${id} was not measured`);
    }
    observations.push(observe({ id, source: "captureSnapshot",
      startedAt: new Date(start).toISOString(), endedAt: new Date(end).toISOString(),
      completeness, describes,
    }, window));
  }
  recordSnapshot("snapshot.before", before, beforeStart, beforeEnd,
    "device, memory levels and process table immediately before the window");

  if (window) {
    observations.push(observe({
      id: "capture.window",
      source: "captureSlowMoment",
      startedAt: window.startedAt,
      endedAt: window.endedAt,
      completeness: summary.complete === true ? COMPLETENESS.COMPLETE : COMPLETENESS.PARTIAL,
      describes: "swap, compression, page-out, load and memory-pressure across the window itself",
    }, window));
  } else {
    unavailable.push("the capture produced too few samples to define a window");
  }

  // ---- 3. AFTER THE WINDOW ------------------------------------------------
  const afterStart = now();
  const after = await takeSnapshot();
  const afterEnd = now();
  recordSnapshot("snapshot.after", after, afterStart, afterEnd,
    "the same levels immediately after the window closed");

  // ---- 4. APPLICATION MEMORY -- deliberately outside the window -----------
  //
  // THE BUDGET, DEFINED PRECISELY. The requested sleeping window is excluded;
  // everything else counts -- both snapshots, any capture overhead beyond the
  // sleeping window, and this measurement itself.
  //
  // CORRECTED after review. This computed `budgetMs - (now() - afterEnd)` where
  // `afterEnd` had been assigned on the previous line, so the subtrahend was
  // always ~0 and the full 15s appeared to remain no matter how much had
  // already been spent. Reproduced: 21s of overhead consumed, application
  // memory still started, with no bounds passed. Overhead is now measured from
  // the diagnosis start, which does not move.
  //
  // The exclusion is the time ACTUALLY spent sleeping, capped at the clamped
  // request. Excluding the full request when a capture was cancelled early
  // would credit time that was never spent; capping fails closed, so the
  // command can only ever stop sooner, never run longer.
  const beforeApplicationsMs = now();
  const excludedWindowMs = window
    ? Math.min(clampedSeconds * 1000, window.endMs - window.startMs)
    : 0;
  const overheadBeforeApplicationsMs = (beforeApplicationsMs - startedAtMs) - excludedWindowMs;
  const remainingOverheadMs = budgetMs - overheadBeforeApplicationsMs;

  let applicationMemory = null;
  let applicationBudgetMs = null;
  if (signal?.aborted) {
    unavailable.push("application memory was not measured because the diagnosis was cancelled");
  } else if (remainingOverheadMs < MIN_APPLICATION_BUDGET_MS) {
    unavailable.push(
      `application memory was not measured — ${overheadBeforeApplicationsMs}ms of the ` +
      `${budgetMs}ms overhead budget was already spent before it could start ` +
      "(the capture window itself is not counted against that budget)",
    );
  } else {
    // A NEW frozen object. The shared COMPLETION_BOUNDS is never mutated.
    applicationBudgetMs = Math.min(COMPLETION_BOUNDS.totalBudgetMs, remainingOverheadMs);
    const appBounds = Object.freeze({ ...COMPLETION_BOUNDS, totalBudgetMs: applicationBudgetMs });
    const appStart = now();
    try {
      applicationMemory = await applicationsImpl({ bounds: appBounds, signal });
    } catch (error) {
      if (!signal?.aborted || error !== signal.reason) throw error;
      unavailable.push("application memory was not measured because the diagnosis was cancelled");
    }
    const tableUnavailable = applicationMemory?.initialProcessCount === null;
    const noneConfirmed = applicationMemory?.applications?.length > 0 &&
      applicationMemory.applications.every(app => confirmedFootprintBytes(app) === null);
    if (noneConfirmed) unavailable.push("no application memory footprint could be confirmed");
    if (tableUnavailable) unavailable.push("application memory was not measured because the process table was unavailable");
    observations.push(observe({
      id: "application.memory",
      source: "measureApplications",
      startedAt: applicationMemory?.startedAt ?? new Date(appStart).toISOString(),
      endedAt: applicationMemory?.endedAt ?? new Date(now()).toISOString(),
      completeness: !applicationMemory || tableUnavailable || noneConfirmed ? COMPLETENESS.UNAVAILABLE
        : (applicationMemory.applications ?? []).every((a) => a.completeness === "complete")
          ? COMPLETENESS.COMPLETE : COMPLETENESS.PARTIAL,
      describes: "per-application memory footprint",
    }, window));
  }

  // ---- 5. ASSESS ----------------------------------------------------------
  // Activity comes from INSIDE the window. See activityFromCapture.
  const assessed = { ...(after ?? before ?? {}), activity: activityFromCapture(summary) };
  const findings = (after ?? before) ? deriveFindings(assessed) : [];
  const advice = buildRecommendations({ applicationMemory, findings, snapshot: assessed });
  const correlation = correlateCapture(summary);

  // ---- 6. PREVIEW -- one authoritative eligibility decision ---------------
  const eligibility = eligibilityFor(advice);
  const plan = applicationMemory && eligibility.length > 0
    ? buildPlan(toPlanInput(applicationMemory), { findings, eligibility, now })
    : null;

  const endedAtMs = now();
  const timingProblems = assertObservationsDeclareTiming(observations);
  if (timingProblems.length > 0) {
    // A programming mistake, not a machine condition. Fail loudly.
    throw new Error(`observation timing contract violated: ${timingProblems.join("; ")}`);
  }

  cancelled = cancelled || signal?.aborted === true;
  const status = statusFor({ failureReason, window, captureComplete: summary.complete === true && !cancelled,
                             cancelled, unavailable });

  return {
    schemaVersion: "atlas-care.diagnosis/1",
    // success | partial | failed -- derived from EVIDENCE, not machine health.
    status,
    failureReason,
    startedAt: new Date(startedAtMs).toISOString(),
    endedAt: new Date(endedAtMs).toISOString(),
    elapsedMs: endedAtMs - startedAtMs,
    budgetMs,
    // So the report can say when the application collector ran on less than
    // its normal allowance, without importing collector internals.
    applicationDefaultBudgetMs: COMPLETION_BOUNDS.totalBudgetMs,
    // DERIVED FROM ACTUAL TIMING, not from the requested input. A raw CLI value
    // outside min/max can no longer corrupt this comparison, because the
    // exclusion is the observed sleeping time capped at the clamped request.
    overheadMs: (endedAtMs - startedAtMs) - excludedWindowMs,
    withinBudget: ((endedAtMs - startedAtMs) - excludedWindowMs) <= budgetMs,
    timing: {
      startedAt: new Date(startedAtMs).toISOString(),
      windowStartedAt: window?.startedAt ?? null,
      windowEndedAt: window?.endedAt ?? null,
      excludedWindowMs,
      beforeApplicationsAt: new Date(beforeApplicationsMs).toISOString(),
      overheadBeforeApplicationsMs,
      remainingOverheadMs,
      applicationBudgetMs,
      totalOverheadMs: (endedAtMs - startedAtMs) - excludedWindowMs,
      budgetMs,
      note: "the requested sleeping window is excluded from the overhead budget; everything else counts",
    },

    requestedSeconds: clampedSeconds,
    // Kept only when the caller asked for something outside the bounds, so the
    // report can explain the difference rather than silently substituting.
    requestedSecondsRaw: clampedSeconds === durationSeconds ? null : durationSeconds,
    durationWasClamped: clampedSeconds !== durationSeconds,
    observedSeconds: window?.observedSeconds ?? 0,
    window,
    cancelled,
    captureComplete: summary.complete === true && !cancelled,

    observations,
    // Convenience for readers and for the guard: which evidence may use
    // during-the-window language, and which may not.
    correlatedObservationIds: observations.filter((o) => o.relation === RELATION.CORRELATED).map((o) => o.id),
    contextualObservationIds: observations.filter((o) => o.relation === RELATION.CONTEXTUAL).map((o) => o.id),

    capture: summary,
    correlation,
    advice,
    proposals: plan?.proposals ?? [],
    proposalProvenance: plan?.provenance ?? [],
    eligibility,

    unavailable,
    // Said plainly, because a quiet window is the most likely outcome and the
    // most easily misread.
    nothingObservedNote: (correlation.determined && correlation.statements.length === 0)
      ? "Nothing measurable appeared during this window. That does not mean the slowdown was not real — " +
        "it means it did not happen while Atlas Care was watching, or it is not something these counters show."
      : null,
  };
}

export { STANCE, CAPTURE_BOUNDS, STATUS };
