// Correlating a Slow Moment capture with recommendations.
//
// The discipline here is entirely about LANGUAGE, and it is enforced rather
// than requested. Atlas Care observes that two things happened in the same
// window. That is co-occurrence. It is not causation, and the report must never
// blur the two, because "Chrome caused your slowdown" is a claim a person will
// act on and a claim this evidence cannot support.
//
// Permitted phrasings: "occurred during", "correlated with", "consistent with".
// Forbidden: "caused", "because of", "due to", "responsible for the slowdown".

/** Vocabulary that co-occurrence evidence is allowed to use. */
export const CORRELATION_LANGUAGE = Object.freeze({
  DURING: "occurred during",
  CORRELATED: "correlated with",
  CONSISTENT: "consistent with",
});

/**
 * Words that assert causality. A correlation string containing any of these is
 * a bug, and the test suite fails on it.
 */
export const CAUSAL_CLAIMS = Object.freeze([
  "caused", "causes", "causing", "because of", "due to", "responsible for",
  "the reason for", "resulted in", "led to", "blame",
]);

export function assertNoCausalClaim(text) {
  const lowered = String(text).toLowerCase();
  const found = CAUSAL_CLAIMS.filter((claim) => lowered.includes(claim));
  if (found.length > 0) {
    throw new Error(
      `a correlation statement claimed causality (${found.join(", ")}): ${text}`,
    );
  }
  return text;
}

/** macOS pressure codes. 1 is NORMAL; only 2 and 4 are worth reporting. */
export const PRESSURE_WARNING = 2;
const PRESSURE_LABELS = Object.freeze({ 2: "warning-level", 4: "critical-level" });

/** A load rise below this share of the starting value is sampling noise. */
export const LOAD_RISE_SHARE = 0.2;

/** Growth below this is not worth a line in a report. */
export const MOVER_GROWTH_FLOOR_BYTES = 64 * 1024 * 1024;

const MAX_MOVERS = 3;

const ACTIVE = new Set(["consistently-high", "newly-elevated", "brief-spike"]);

/**
 * What did the capture window actually show?
 *
 * Returns co-occurrence statements only, each tied to the observation that
 * supports it. An undetermined or empty capture yields nothing -- absence of a
 * capture is not evidence that the window was quiet.
 */
export function correlateCapture(capture) {
  if (!capture || capture.determined !== true) {
    return {
      determined: false,
      reason: capture?.reason ?? "no slow-moment capture was supplied",
      statements: [],
      // Explicitly NOT "the machine was fine". Nothing was observed.
      observedQuiet: false,
    };
  }

  const statements = [];
  const behaviour = capture.behaviour ?? {};

  for (const [key, label] of [
    ["swapping", "swap activity"],
    ["compressing", "memory compression activity"],
    ["pagingOut", "page-out activity"],
  ]) {
    const state = behaviour[key];
    if (!ACTIVE.has(state)) continue;
    statements.push({
      id: `capture.${key}`,
      // "occurred during" -- co-occurrence, nothing more.
      text: assertNoCausalClaim(
        `${label} (${state}) ${CORRELATION_LANGUAGE.DURING} the ${capture.observedSeconds}s window you reported as slow`,
      ),
      observation: key,
      state,
    });
  }

  // macOS pressure codes: 1 = normal, 2 = warning, 4 = critical.
  //
  // CORRECTED after dogfooding. This tested `worst > 0`, which is true for
  // level 1 -- so a completely healthy Mac was told it had "non-normal memory
  // pressure". A false alarm of exactly the kind this project exists to avoid.
  if (capture.pressure?.determined && capture.pressure.worst >= PRESSURE_WARNING) {
    const label = PRESSURE_LABELS[capture.pressure.worst] ?? `level ${capture.pressure.worst}`;
    statements.push({
      id: "capture.pressure",
      text: assertNoCausalClaim(
        `macOS reported ${label} memory pressure ${CORRELATION_LANGUAGE.DURING} the window`,
      ),
      observation: "pressure",
      state: capture.pressure.changed ? "changed" : "steady",
    });
  }

  // A rise is only worth reporting if it is a rise. Dogfooding produced
  // "load rose from 2.72 to 2.76" -- 1.5% is sampling noise, not a signal.
  if (capture.load?.determined
      && Number.isFinite(capture.load.start) && Number.isFinite(capture.load.end)
      && capture.load.start > 0
      && capture.load.end >= capture.load.start * (1 + LOAD_RISE_SHARE)) {
    statements.push({
      id: "capture.load",
      text: assertNoCausalClaim(
        `system load rose from ${capture.load.start} to ${capture.load.end} ` +
        `${CORRELATION_LANGUAGE.DURING} the window`,
      ),
      observation: "load",
      state: "rose",
    });
  }

  // Movers: processes whose CPU or memory grew during the window. Named as
  // co-occurrence, and ONLY when the capture measured them.
  // Movers carry a redacted `name` (redactProcess), never `label`. Reading the
  // wrong field produced three identical, useless "a process grew in memory"
  // lines in dogfooding. An unnamed mover is now skipped rather than reported
  // as an anonymous nothing, and growth must clear a floor to count.
  for (const mover of (capture.movers?.memory ?? []).slice(0, MAX_MOVERS)) {
    if (!mover?.name) continue;
    if (!Number.isFinite(mover.grewByBytes) || mover.grewByBytes < MOVER_GROWTH_FLOOR_BYTES) continue;
    statements.push({
      id: `capture.mover:${mover.pid}`,
      text: assertNoCausalClaim(
        `${mover.name} grew by ${(mover.grewByBytes / 1024 ** 2).toFixed(0)} MB ` +
        `${CORRELATION_LANGUAGE.DURING} the window`,
      ),
      observation: "memory-growth",
      state: "grew",
    });
  }

  const quiet = statements.length === 0;
  return {
    determined: true,
    reason: null,
    statements,
    // Only a COMPLETE capture that saw nothing may say the window was quiet.
    observedQuiet: quiet && capture.complete === true,
    incompleteCapture: capture.complete !== true,
    windowSeconds: capture.observedSeconds ?? null,
    // Stated once, prominently, rather than hedged per line.
    interpretation:
      "These observations happened in the same window. Atlas Care does not claim any of them caused the " +
      "others, or caused what you noticed.",
  };
}
