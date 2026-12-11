// The assessment-coverage contract.
//
// WHY THIS EXISTS
//
// Two defects in a row followed the same shape: a signal was measured
// correctly, classified correctly, rendered correctly -- and then silently
// dropped before it could produce a finding.
//
//   Sprint 2 review, defect 2: `behaviour.pagingOut` was computed by
//   summarizeCapture and never read by assessCapture. 10,000 pages/s of
//   page-out traffic produced zero findings and a clean report.
//
//   Sprint 2 review, defect 1: sustained kernel pressure produced no finding
//   because the rule was gated on change.
//
// Both were invisible because nothing anywhere asserted that a classified
// signal must be *decided about*. This module makes that omission loud.
//
// HOW IT AVOIDS BEING TWO ARRAYS THAT DRIFT TOGETHER
//
// The naive version of this guard is a hand-written list of signal names
// compared against another hand-written list. Both are edited by the same
// person in the same commit, so they drift together and the guard proves
// nothing.
//
// Instead the contract is checked against SIGNALS PRODUCED BY REAL CODE: the
// test derives the signal set by running summarizeCapture over a fixture and
// reading the keys of `behaviour` that the implementation actually emitted.
// A new behaviour key appears in that set the moment it is computed, and it
// has no policy here until someone writes one -- so the test fails on the
// commit that introduces the signal, not on a later one.
//
// LIMITATION, STATED PLAINLY
//
// This guarantees a signal has been CONSIDERED. It cannot guarantee the
// consideration was correct, that the thresholds are right, or that an
// `informational` classification is the honest call. It converts a silent
// omission into a deliberate, reviewable decision. That is all -- and it is
// exactly what was missing twice.

/** What may be declared about a signal. */
export const POLICY = Object.freeze({
  /** Produces findings under stated rules. */
  ASSESSED: "assessed",
  /** Reported to the reader but never raises severity. Reasoning required. */
  INFORMATIONAL: "informational",
  /** Deliberately produces nothing. Reasoning required. */
  NOT_ACTIONABLE: "not-actionable",
});

/**
 * Every behaviour signal, and what Atlas Care has decided to do about it.
 *
 * `findingId` is required for ASSESSED signals and is checked against the
 * findings the assessor can actually emit, so a policy cannot claim a signal is
 * assessed by a rule that does not exist.
 */
export const ASSESSMENT_POLICY = Object.freeze({
  swapping: {
    policy: POLICY.ASSESSED,
    findingId: "capture.swapping",
    reasoning:
      "Swap traffic is the strongest available evidence that the machine is short of memory right now. " +
      "Sustained traffic is DEGRADED; a spike is ATTENTION.",
  },
  compressing: {
    policy: POLICY.ASSESSED,
    findingId: "capture.compressing",
    reasoning:
      "Compression activity is real work the machine is doing to avoid swapping, and it costs CPU inside " +
      "every process that touches a compressed page.",
  },
  pagingOut: {
    policy: POLICY.ASSESSED,
    findingId: "capture.paging-out",
    reasoning:
      "Page-outs indicate the kernel reclaiming dirty pages to disk. Capped at ATTENTION because ordinary " +
      "file writeback also produces page-outs and the two are not separable with the probes available.",
  },
});

/** Signals that exist in a summary but are not part of `behaviour`. */
export const NON_BEHAVIOUR_POLICY = Object.freeze({
  pressure: {
    policy: POLICY.ASSESSED,
    findingId: "capture.pressure-sustained",
    reasoning: "macOS's own verdict. Sustained warning or critical raises severity regardless of change.",
  },
  load: {
    policy: POLICY.ASSESSED,
    findingId: "capture.load-rose",
    reasoning: "A rise in run-queue length during the window is measured change, not a level.",
  },
  movers: {
    policy: POLICY.ASSESSED,
    findingId: "capture.busy-processes",
    reasoning: "Per-process CPU consumed during the window, measured as a delta rather than a lifetime average.",
  },
  series: {
    policy: POLICY.INFORMATIONAL,
    reasoning:
      "The raw per-interval scalars. They are the evidence attached to other findings rather than a signal " +
      "of their own; assessing them separately would double-count the same measurement.",
  },
  diskAvailable: {
    policy: POLICY.NOT_ACTIONABLE,
    reasoning:
      "Collected per sample but deliberately produces no finding. A defensible threshold for 'disk is low ENOUGH " +
      "to be causing this slowdown' has not been established, and inventing one would be exactly the guesswork " +
      "this project refuses. Revisit when there is evidence for a number.",
  },
});

/** Signal names that carry a declared policy. */
export function declaredSignals() {
  return [...Object.keys(ASSESSMENT_POLICY), ...Object.keys(NON_BEHAVIOUR_POLICY)];
}

/**
 * Check a set of observed signal names against the declared policy.
 *
 * Returns the undeclared ones, plus any policy that is malformed. Callers
 * (the test) supply signals derived from running the real implementation.
 */
export function checkCoverage(observedSignals) {
  const declared = new Set(declaredSignals());
  const undeclared = [...observedSignals].filter((signal) => !declared.has(signal));

  const malformed = [];
  for (const [signal, entry] of [...Object.entries(ASSESSMENT_POLICY), ...Object.entries(NON_BEHAVIOUR_POLICY)]) {
    if (!Object.values(POLICY).includes(entry.policy)) {
      malformed.push(`${signal}: "${entry.policy}" is not a recognised policy`);
    }
    if (!entry.reasoning || entry.reasoning.trim().length < 40) {
      malformed.push(`${signal}: reasoning is missing or too thin to review`);
    }
    if (entry.policy === POLICY.ASSESSED && !entry.findingId) {
      malformed.push(`${signal}: declared assessed but names no findingId`);
    }
    if (entry.policy !== POLICY.ASSESSED && entry.findingId) {
      malformed.push(`${signal}: names a findingId but is not declared assessed`);
    }
  }

  return { undeclared, malformed, covered: undeclared.length === 0 && malformed.length === 0 };
}
