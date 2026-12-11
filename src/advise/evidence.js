// Evidence states, and the rule that they never improve on their own.
//
// The single most dangerous thing a system like this can do is let a weaker
// claim quietly become a stronger one -- a lower bound printed as a total, an
// unmeasured value printed as zero, an absence of evidence read as evidence of
// absence. Every state below is therefore ordered, and the only permitted
// movement is DOWNWARD when evidence is combined.

/**
 * What Atlas Care actually knows about a quantity.
 *
 * MEASURED     the value was read, completely, and confirmed stable
 * PARTIAL      some of it was read; the true value is HIGHER (a lower bound)
 * ESTIMATED    derived from other measurements, not read directly
 * NOT_MEASURED Atlas Care chose not to measure it, or ran out of budget
 * UNAVAILABLE  the measurement was attempted and refused (permissions, etc.)
 * UNKNOWN      no basis for any claim
 */
export const EVIDENCE = Object.freeze({
  MEASURED: "MEASURED",
  PARTIAL: "PARTIAL",
  ESTIMATED: "ESTIMATED",
  NOT_MEASURED: "NOT_MEASURED",
  UNAVAILABLE: "UNAVAILABLE",
  UNKNOWN: "UNKNOWN",
});

/**
 * Strength ordering. Higher is stronger. Used for ranking and for combining --
 * never for deciding that something is "close enough" to a stronger state.
 */
export const EVIDENCE_STRENGTH = Object.freeze({
  [EVIDENCE.MEASURED]: 5,
  [EVIDENCE.PARTIAL]: 4,
  [EVIDENCE.ESTIMATED]: 3,
  [EVIDENCE.NOT_MEASURED]: 2,
  [EVIDENCE.UNAVAILABLE]: 1,
  [EVIDENCE.UNKNOWN]: 0,
});

/**
 * Combine evidence states: the result is the WEAKEST input, always.
 *
 * A conclusion drawn from a measured fact and an unmeasured one is not
 * measured. This is the function that makes "PARTIAL never becomes MEASURED"
 * a property of the system rather than a promise in a comment.
 */
export function weakest(...states) {
  const known = states.filter((s) => s in EVIDENCE_STRENGTH);
  if (known.length === 0) return EVIDENCE.UNKNOWN;
  return known.reduce((a, b) => (EVIDENCE_STRENGTH[a] <= EVIDENCE_STRENGTH[b] ? a : b));
}

/** Is this state strong enough to justify acting, rather than investigating? */
export function supportsAction(state) {
  return state === EVIDENCE.MEASURED;
}

/**
 * Is a numeric total from this state safe to present as a precise figure?
 *
 * Only MEASURED is. PARTIAL is a lower bound and must be rendered as such
 * wherever it appears.
 */
export function isPreciseTotal(state) {
  return state === EVIDENCE.MEASURED;
}
